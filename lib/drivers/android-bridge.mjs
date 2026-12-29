import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns';
import { isIPv4 } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BaseDeviceDriver, CAPABILITY, ERROR_CODES, MobileError, createDefaultCapabilities,
  normalizedToPixel, parsePngDimensions, validatePoint
} from './device-driver.mjs';
import { parseUiAutomatorXml } from './android-adb.mjs';

const RUNTIME = fileURLToPath(new URL('../../runtime/', import.meta.url));
const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/;
const { AVAILABLE, UNAVAILABLE, UNVERIFIED } = CAPABILITY;
const { INVALID_ARGUMENT, GUARD_UNAVAILABLE, DEVICE_OFFLINE, CAPABILITY_UNAVAILABLE,
  DRIVER_TIMEOUT, STOP_REQUESTED } = ERROR_CODES;

function isTailnetIp(host) {
  if (!isIPv4(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 100 && second >= 64 && second <= 127;
}

export function isAllowedTailscaleOrLoopbackHost(hostname) {
  if (typeof hostname !== 'string' || hostname.length > 253) return false;
  const host = hostname.toLowerCase();
  if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(host) || isTailnetIp(host)) return true;
  return host.endsWith('.ts.net') && host.split('.').every(
    label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
  );
}

function checkedUrl(value) {
  let url;
  try { url = new URL(value); } catch { /* report without reflecting input */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || !isAllowedTailscaleOrLoopbackHost(url.hostname)) {
    throw new MobileError(INVALID_ARGUMENT, 'Android bridge requires a Tailscale or loopback HTTP(S) URL');
  }
  return url;
}

// Validate the actual socket destination in the same lookup used by connect.
function privateLookup(host, options, callback) {
  lookup(host, { all: true, family: host === 'localhost' ? 0 : 4 }, (err, addresses) => {
    if (err) return callback(err);
    const allowed = addresses.filter(({ address }) => host === 'localhost'
      ? address === '127.0.0.1' || address === '::1' : isTailnetIp(address));
    if (!allowed.length) return callback(new MobileError(INVALID_ARGUMENT, 'Bridge DNS address rejected'));
    if (options.all) return callback(null, allowed);
    callback(null, allowed[0].address, allowed[0].family);
  });
}

function decodeJson(bytes) {
  let data;
  try { data = JSON.parse(bytes.toString('utf8')); } catch {
    throw new MobileError(CAPABILITY_UNAVAILABLE, 'Malformed bridge JSON');
  }
  if (data?.ok === false || data?.success === false || data?.error) {
    throw new MobileError(CAPABILITY_UNAVAILABLE, 'Bridge rejected request');
  }
  return data?.data ?? data;
}

function advertised(value) {
  if (value === true || value === AVAILABLE) return AVAILABLE;
  if (value === false || value === UNAVAILABLE) return UNAVAILABLE;
  return UNVERIFIED;
}

function dimension(value) {
  return Number.isInteger(value) && value > 0 && value <= 16384 ? value : 0;
}

export class AndroidBridgeDriver extends BaseDeviceDriver {
  #token;
  #prefix;
  #requests = new Set();
  #orientation = 0;

  constructor(config = {}) {
    super({ id: config.id || 'android', platform: 'android', transport: 'tailscale-bridge' });
    this.bridgeUrl = checkedUrl(config.bridgeUrl ?? config.bridge?.url).href;
    this.protocol = config.protocol ?? config.bridge?.protocol ?? 'auto';
    this.timeoutMs = config.timeoutMs ?? config.bridge?.timeoutMs ?? 8000;
    if (!['auto', 'android-phone-bridge', 'mobilerun-portal'].includes(this.protocol) ||
        !Number.isSafeInteger(this.timeoutMs) || this.timeoutMs <= 0 || this.timeoutMs > 2147483647) {
      throw new MobileError(INVALID_ARGUMENT, 'Invalid Android bridge protocol or timeout');
    }
    this.runtimeDir = config.runtimeDir ?? RUNTIME;
    this.#token = config.bridgeToken ?? config.bridge?.bridgeToken ?? config.bridge?.token;
  }

  #bearer() {
    // Broker startup creates the token file after constructing the registry.
    let token = this.#token ?? process.env.MOBILE_CUA_ANDROID_BRIDGE_TOKEN;
    if (token == null) {
      try {
        token = JSON.parse(readFileSync(join(this.runtimeDir, 'broker-tokens.json'), 'utf8')).androidBridge;
      } catch { /* missing or unreadable token fails closed */ }
    }
    if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
      throw new MobileError(GUARD_UNAVAILABLE, 'Android bridge bearer credential unavailable');
    }
    return 'Bearer ' + token;
  }

  async #request(path, ctx, body) {
    const url = checkedUrl(this.bridgeUrl);
    url.pathname = url.pathname.replace(/\/+$/, '') + path;
    const headers = { Authorization: this.#bearer() };
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const remaining = Math.min(this.timeoutMs, (ctx.deadlineMs ?? Infinity) - Date.now());
    if (remaining <= 0) throw new MobileError(DRIVER_TIMEOUT, 'Android bridge deadline exceeded');
    const timeout = AbortSignal.timeout(remaining);
    const ac = new AbortController();
    const signal = AbortSignal.any([ac.signal, timeout, ...(ctx.signal ? [ctx.signal] : [])]);
    this.#requests.add(ac);
    try {
      const client = url.protocol === 'https:' ? https : http;
      const res = await new Promise((resolve, reject) => {
        const req = client.request(url, {
          method: payload ? 'POST' : 'GET', headers, signal, agent: false, lookup: privateLookup
        }, resolve);
        req.on('error', reject);
        req.end(payload);
      });
      const status = res.statusCode;
      if (status < 200 || status >= 300) {
        res.destroy();
        if (status === 401 || status === 403) throw new MobileError(GUARD_UNAVAILABLE, 'Bridge authentication failed');
        throw new MobileError(status >= 500 ? DEVICE_OFFLINE : CAPABILITY_UNAVAILABLE,
          'Android bridge HTTP request failed', { status });
      }
      const chunks = [];
      let size = 0;
      const limit = path.endsWith('/screenshot') ? 32 * 1024 * 1024 : 8 * 1024 * 1024;
      for await (const chunk of res) {
        size += chunk.length;
        if (size > limit) throw new MobileError(CAPABILITY_UNAVAILABLE, 'Bridge response too large');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, size);
    } catch (err) {
      if (timeout.aborted) throw new MobileError(DRIVER_TIMEOUT, 'Android bridge timed out');
      if (signal.aborted) throw new MobileError(STOP_REQUESTED, 'Android bridge request aborted');
      if (err instanceof MobileError) throw err;
      throw new MobileError(DEVICE_OFFLINE, 'Android bridge unreachable');
    } finally {
      this.#requests.delete(ac);
    }
  }

  async connect(ctx = {}) {
    const prefixes = this.protocol === 'auto' ? ['/v1', ''] :
      [this.protocol === 'android-phone-bridge' ? '/v1' : ''];
    this.#prefix = undefined;
    for (const prefix of prefixes) {
      try {
        const bytes = await this.#request(prefix + '/health', ctx);
        const health = bytes.length ? decodeJson(bytes) : {};
        if (!health || health.connected === false || health.online === false) {
          throw new MobileError(DEVICE_OFFLINE, 'Android bridge offline');
        }
        this.#prefix = prefix;
        return health;
      } catch (err) {
        if (prefix !== prefixes.at(-1) && [404, 405].includes(err.details?.status)) continue;
        throw err;
      }
    }
  }

  async disconnect() {
    for (const ac of this.#requests) ac.abort();
    this.#prefix = undefined;
  }

  async #call(name, ctx, body) {
    if (this.#prefix === undefined) await this.connect(ctx);
    const endpoint = name === 'drag' && this.#prefix === '' ? 'swipe' : name;
    const bytes = await this.#request(this.#prefix + '/' + endpoint, ctx, body);
    if (!body) return bytes;
    if (bytes.length) decodeJson(bytes);
  }

  async #state(ctx) {
    const raw = decodeJson(await this.#call('state', ctx));
    const data = raw?.state ?? raw;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new MobileError(CAPABILITY_UNAVAILABLE, 'Invalid Android bridge state');
    }
    const app = data.foregroundApp ?? data.packageName;
    const activity = data.foregroundActivity ?? data.activityName;
    const locked = data.locked ?? data.isLocked;
    const width = dimension(data.width ?? data.screenWidth ?? data.display?.width);
    const height = dimension(data.height ?? data.screenHeight ?? data.display?.height);
    const orientation = Number.isFinite(data.orientation) ? data.orientation : 0;
    this.#orientation = orientation;
    if (width && height) this._updateDisplayEpoch(width, height, orientation);
    const state = {
      deviceId: this.id, platform: this.platform, connected: (data.connected ?? raw.connected ?? true) === true,
      locked: typeof locked === 'boolean' ? locked : null,
      foregroundApp: typeof app === 'string' && PACKAGE.test(app) ? app : null,
      foregroundActivity: typeof activity === 'string' ? activity : null,
      orientation, width, height, displayEpoch: this.displayEpoch, humanTouch: null
    };
    return { state, features: data.capabilities ?? raw.capabilities ?? data };
  }

  async getState(ctx = {}) {
    return (await this.#state(ctx)).state;
  }

  async probe(ctx = {}) {
    const caps = createDefaultCapabilities();
    caps.guardHumanInput = UNAVAILABLE;
    caps.l0Online = UNAVAILABLE;
    const optional = async (fn) => {
      try { return await fn(); } catch (err) {
        if ([GUARD_UNAVAILABLE, INVALID_ARGUMENT, STOP_REQUESTED].includes(err.code)) throw err;
        return null;
      }
    };
    const health = await optional(() => this.connect(ctx));
    if (!health) return caps;
    const snapshot = await optional(() => this.#state(ctx));
    if (!snapshot?.state.connected) return caps;
    const { state, features } = snapshot;
    caps.l0Online = caps.l0SystemInfo = AVAILABLE;
    caps.guardForegroundApp = state.foregroundApp ? AVAILABLE : UNVERIFIED;
    caps.guardLockState = typeof state.locked === 'boolean' ? AVAILABLE : UNVERIFIED;
    // Never send a synthetic gesture, launch or clipboard write during discovery.
    const info = { ...(health.capabilities ?? health), ...features };
    caps.l2Touch = advertised(info.l2Touch ?? info.touch ?? info.canGesture ?? info.canPerformGestures);
    caps.l0Launch = advertised(info.l0Launch ?? info.launch ?? info.canLaunch);
    caps.l0ClipboardWrite = advertised(info.l0ClipboardWrite ?? info.clipboardWrite ?? info.canSetClipboard);
    caps.l2Capture = await optional(() => this.capture(ctx)) ? AVAILABLE : UNAVAILABLE;
    caps.l1UiTree = await optional(() => this.getUiTree(ctx)) ? AVAILABLE : UNAVAILABLE;
    return caps;
  }

  async capture(ctx = {}) {
    let png = await this.#call('screenshot', ctx);
    if (png[0] !== 0x89) {
      const data = decodeJson(png);
      const encoded = data?.pngBase64 ?? data?.imageBase64;
      png = typeof encoded === 'string' ? Buffer.from(encoded, 'base64') : null;
    }
    const dims = parsePngDimensions(png);
    if (!dims) throw new MobileError(CAPABILITY_UNAVAILABLE, 'Invalid Android bridge PNG');
    this._updateDisplayEpoch(dims.width, dims.height, this.#orientation);
    return png;
  }

  async getUiTree(ctx = {}) {
    const bytes = await this.#call('ui-tree', ctx);
    const text = bytes.toString('utf8');
    const data = text.trimStart().startsWith('<') ? text : decodeJson(bytes);
    const xml = typeof data === 'string' ? data : data?.xml;
    if (typeof xml === 'string' && /<(?:hierarchy|node)\b/.test(xml)) {
      const nodes = parseUiAutomatorXml(xml);
      return { nodes, nodeCount: nodes.length, xmlBytes: Buffer.byteLength(xml) };
    }
    const nodes = Array.isArray(data) ? data : data?.nodes;
    if (!Array.isArray(nodes)) throw new MobileError(CAPABILITY_UNAVAILABLE, 'Invalid bridge UI tree');
    return { nodes, nodeCount: nodes.length, xmlBytes: 0 };
  }

  async #display(ctx) {
    const state = await this.getState(ctx);
    if (!state.connected) throw new MobileError(DEVICE_OFFLINE, 'Android device offline');
    // The foreground may change between the worker's preflight and this
    // pixel conversion. Validate the newer state before dispatching a gesture.
    ctx.checkBridgeState?.(state);
    if (state.locked) throw new MobileError(ERROR_CODES.DEVICE_LOCKED, 'Android device locked');
    return state;
  }

  async tap(point, holdMs = 60, ctx = {}) {
    const normalized = validatePoint(point);
    const { width, height } = await this.#display(ctx);
    const { px: x, py: y } = normalizedToPixel(normalized, width, height);
    await this.#call('tap', ctx, { x, y, normalized, holdMs: Math.min(2000, Math.max(0, Math.round(holdMs) || 0)) });
  }

  async drag(from, to, durationMs = 350, ctx = {}) {
    const normalized = { from: validatePoint(from, 'from'), to: validatePoint(to, 'to') };
    const { width, height } = await this.#display(ctx);
    const { px: x1, py: y1 } = normalizedToPixel(normalized.from, width, height);
    const { px: x2, py: y2 } = normalizedToPixel(normalized.to, width, height);
    await this.#call('drag', ctx, { x1, y1, x2, y2, normalized,
      durationMs: Math.min(2000, Math.max(50, Math.round(durationMs) || 350)) });
  }

  async launch(appId, ctx = {}) {
    if (typeof appId !== 'string' || !PACKAGE.test(appId)) {
      throw new MobileError(INVALID_ARGUMENT, 'Invalid Android package name');
    }
    await this.#call('launch', ctx, { packageName: appId });
  }

  async setClipboard(bytes, ctx = {}) {
    if (!Buffer.isBuffer(bytes)) throw new MobileError(INVALID_ARGUMENT, 'Clipboard requires a Buffer');
    await this.#call('clipboard', ctx, { text: bytes.toString('utf8') });
  }

  async subscribeHumanInput() {
    throw new MobileError(CAPABILITY_UNAVAILABLE, 'Android bridge has no hardware input monitor');
  }

  async stop(ctx = {}) {
    for (const ac of this.#requests) ac.abort();
    try {
      await this.#request((this.#prefix ?? '/v1') + '/stop', { ...ctx, deadlineMs: Date.now() + 1000 }, {});
    } catch (err) {
      if ([INVALID_ARGUMENT, GUARD_UNAVAILABLE].includes(err.code)) throw err;
      // Remote notification is best effort after local cancellation.
    }
  }
}
