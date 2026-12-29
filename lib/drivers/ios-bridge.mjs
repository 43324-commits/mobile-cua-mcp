import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BaseDeviceDriver,
  CAPABILITY,
  ERROR_CODES,
  MobileError,
  createDefaultCapabilities,
  parsePngDimensions,
  validatePoint
} from './device-driver.mjs';

const DEFAULT_TIMEOUT_MS = 6000;
const BUNDLE_ID_RE = /^[a-zA-Z0-9._-]+$/;
const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function loadSharedIosBridgeToken() {
  const envTok = String(process.env.MOBILE_CUA_IOS_BRIDGE_TOKEN || '').trim();
  if (envTok) return envTok;
  const tokenFile = join(ROOT_DIR, 'runtime', 'broker-tokens.json');
  if (existsSync(tokenFile)) {
    try {
      const parsed = JSON.parse(readFileSync(tokenFile, 'utf8'));
      if (typeof parsed?.iosBridge === 'string' && parsed.iosBridge.trim()) {
        return parsed.iosBridge.trim();
      }
    } catch { /* ignore */ }
  }
  return '';
}

function assertLoopbackUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Invalid ios-bridge URL');
  }
  const host = u.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'ios-bridge URL must be loopback only');
  }
  return u;
}

function mapTransportMode(mode) {
  if (mode === 'usb') return 'rsd-usb';
  if (mode === 'wifi') return 'rsd-wifi';
  return 'rsd';
}

export class IosBridgeDriver extends BaseDeviceDriver {
  constructor(config) {
    super({ id: config.id || 'iphone', platform: 'ios', transport: 'rsd' });
    this.bridgeUrl = assertLoopbackUrl(config.bridgeUrl || 'http://127.0.0.1:18899');
    this.token = String(config.bridgeToken || loadSharedIosBridgeToken());
    this._legacyMode = false;
    this.routeEpoch = 0;
    this.lastScaleFactor = 1.0;
    this.lastPixelDims = { width: 0, height: 0 };
  }

  get activeTransport() {
    return this.transport;
  }

  _syncTransportMode(transportMode) {
    if (!transportMode || typeof transportMode !== 'string') return;
    const mapped = mapTransportMode(transportMode.toLowerCase());
    if (mapped !== this.transport) {
      this.transport = mapped;
      this.routeEpoch += 1;
    }
  }

  _request(method, path, { body = null, ctx = {}, timeoutMs = DEFAULT_TIMEOUT_MS, expectBinary = false } = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(path, this.bridgeUrl);
      const payload = body !== null && body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null;
      const headers = {
        Accept: expectBinary ? 'image/png' : 'application/json'
      };
      if (this.token) headers['X-Broker-Token'] = this.token;
      if (ctx?.leaseId) headers['X-Lease-Id'] = String(ctx.leaseId);
      if (Number.isInteger(ctx?.fencingToken)) headers['X-Fencing-Token'] = String(ctx.fencingToken);
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = String(payload.length);
      }

      const req = http.request({
        hostname: url.hostname,
        port: url.port || 80,
        path: url.pathname + url.search,
        method,
        headers,
        timeout: timeoutMs
      }, (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > 24 * 1024 * 1024) {
            req.destroy();
            reject(new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'iOS bridge response exceeded 24MB limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (res.statusCode >= 400) {
            let errCode = ERROR_CODES.CAPABILITY_UNAVAILABLE;
            let errMsg = `iOS bridge HTTP ${res.statusCode}`;
            try {
              const parsed = JSON.parse(buf.toString('utf8'));
              if (parsed?.code && ERROR_CODES[parsed.code]) errCode = parsed.code;
              if (parsed?.detail) errMsg = String(parsed.detail).slice(0, 160);
              else if (parsed?.message) errMsg = String(parsed.message).slice(0, 160);
            } catch { /* ignore */ }
            if (res.statusCode === 409) errCode = ERROR_CODES.LEASE_EXPIRED;
            if (res.statusCode === 423) errCode = ERROR_CODES.DEVICE_LOCKED;
            if (res.statusCode === 503) errCode = ERROR_CODES.DEVICE_OFFLINE;
            reject(new MobileError(errCode, errMsg, { statusCode: res.statusCode }));
            return;
          }
          if (expectBinary) {
            const tm = res.headers?.['x-transport-mode'];
            if (typeof tm === 'string') this._syncTransportMode(tm);
            const sf = Number(res.headers?.['x-scale-factor']);
            if (Number.isFinite(sf) && sf >= 1) this.lastScaleFactor = sf;
            const pw = Number(res.headers?.['x-pixel-width']) || 0;
            const ph = Number(res.headers?.['x-pixel-height']) || 0;
            if (pw > 0 && ph > 0) this.lastPixelDims = { width: pw, height: ph };
            resolve(buf);
            return;
          }
          try {
            resolve(buf.length ? JSON.parse(buf.toString('utf8')) : {});
          } catch {
            reject(new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'iOS bridge returned invalid JSON'));
          }
        });
      });

      const onAbort = () => {
        req.destroy();
        reject(new MobileError(ERROR_CODES.STOP_REQUESTED, 'iOS bridge request aborted'));
      };
      ctx?.signal?.addEventListener?.('abort', onAbort, { once: true });

      req.on('timeout', () => {
        req.destroy();
        reject(new MobileError(ERROR_CODES.DRIVER_TIMEOUT, 'iOS bridge request timed out'));
      });
      req.on('error', (err) => {
        ctx?.signal?.removeEventListener?.('abort', onAbort);
        if (err?.code === 'ECONNREFUSED' || err?.code === 'ECONNRESET' || err?.code === 'EHOSTUNREACH') {
          reject(new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'iOS bridge daemon is offline on 127.0.0.1:18899'));
          return;
        }
        reject(new MobileError(ERROR_CODES.DEVICE_OFFLINE, `iOS bridge connection error: ${err?.code || 'unknown'}`));
      });
      req.on('close', () => {
        ctx?.signal?.removeEventListener?.('abort', onAbort);
      });

      if (payload) req.write(payload);
      req.end();
    });
  }

  async connect(ctx = {}) {
    try {
      const h = await this._request('GET', '/v1/health', { ctx, timeoutMs: 2500 });
      this._legacyMode = false;
      this._syncTransportMode(h?.transportMode);
      if (!h?.ok) throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'iOS tunnel not connected');
    } catch (err) {
      if (err instanceof MobileError && err.details?.statusCode === 404) {
        const h = await this._request('GET', '/health', { ctx, timeoutMs: 2500 });
        this._legacyMode = true;
        if (!h?.ok) throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'Legacy iOS bridge not connected');
        return;
      }
      throw err;
    }
  }

  async probe(ctx = {}) {
    const caps = createDefaultCapabilities();
    try {
      await this.connect(ctx);
      caps.l0Online = CAPABILITY.AVAILABLE;
    } catch {
      caps.l0Online = CAPABILITY.UNAVAILABLE;
      this._syncTransportMode('offline');
      return caps;
    }

    if (!this._legacyMode) {
      try {
        const remoteCaps = await this._request('GET', '/v1/capabilities', { ctx, timeoutMs: 3000 });
        if (remoteCaps && typeof remoteCaps === 'object') {
          this._syncTransportMode(remoteCaps.transportMode);
          for (const k of Object.keys(caps)) {
            if (remoteCaps[k] && CAPABILITY[remoteCaps[k]]) caps[k] = remoteCaps[k];
          }
        }
      } catch { /* fall through to active capture probe */ }
    } else {
      caps.l0Launch = CAPABILITY.AVAILABLE;
      caps.l0ClipboardWrite = CAPABILITY.AVAILABLE;
      caps.l2Touch = CAPABILITY.AVAILABLE;
      caps.l1UiTree = CAPABILITY.UNVERIFIED;
      caps.guardForegroundApp = CAPABILITY.UNVERIFIED;
      caps.guardLockState = CAPABILITY.UNVERIFIED;
      caps.guardHumanInput = CAPABILITY.UNVERIFIED;
    }

    try {
      const png = await this.capture(ctx);
      caps.l2Capture = parsePngDimensions(png) ? CAPABILITY.AVAILABLE : CAPABILITY.UNAVAILABLE;
    } catch (err) {
      if (err instanceof MobileError && err.code === ERROR_CODES.DEVICE_LOCKED) {
        caps.guardLockState = CAPABILITY.AVAILABLE;
      }
      caps.l2Capture = CAPABILITY.UNAVAILABLE;
    }
    return caps;
  }

  async getState(ctx = {}) {
    if (this._legacyMode) {
      try {
        const h = await this._request('GET', '/health', { ctx, timeoutMs: 2500 });
        return {
          deviceId: this.id,
          platform: 'ios',
          connected: Boolean(h?.ok),
          locked: null,
          foregroundApp: null,
          foregroundActivity: null,
          orientation: 0,
          width: 0,
          height: 0,
          pixelWidth: 0,
          pixelHeight: 0,
          scaleFactor: 1.0,
          transportMode: 'offline',
          displayEpoch: this.displayEpoch,
          humanTouch: null
        };
      } catch {
        return {
          deviceId: this.id,
          platform: 'ios',
          connected: false,
          locked: null,
          foregroundApp: null,
          foregroundActivity: null,
          orientation: 0,
          width: 0,
          height: 0,
          pixelWidth: 0,
          pixelHeight: 0,
          scaleFactor: 1.0,
          transportMode: 'offline',
          displayEpoch: this.displayEpoch,
          humanTouch: null
        };
      }
    }

    try {
      const st = await this._request('GET', '/v1/state', { ctx, timeoutMs: 3000 });
      this._syncTransportMode(st?.transportMode);
      const width = Number(st?.width) || 0;
      const height = Number(st?.height) || 0;
      const pixelWidth = Number(st?.pixelWidth) || width;
      const pixelHeight = Number(st?.pixelHeight) || height;
      const scaleFactor = Number(st?.scaleFactor) >= 1 ? Number(st.scaleFactor) : this.lastScaleFactor;
      const orientation = Number(st?.orientation) || 0;
      if (pixelWidth && pixelHeight) this.lastPixelDims = { width: pixelWidth, height: pixelHeight };
      this.lastScaleFactor = scaleFactor;
      const displayEpoch = width && height ? this._updateDisplayEpoch(width, height, orientation) : this.displayEpoch;
      return {
        deviceId: this.id,
        platform: 'ios',
        connected: Boolean(st?.connected),
        locked: typeof st?.locked === 'boolean' ? st.locked : null,
        foregroundApp: typeof st?.foregroundApp === 'string' ? st.foregroundApp : null,
        foregroundActivity: null,
        orientation,
        width,
        height,
        pixelWidth,
        pixelHeight,
        scaleFactor,
        transportMode: typeof st?.transportMode === 'string' ? st.transportMode : 'offline',
        displayEpoch,
        humanTouch: typeof st?.humanTouch === 'boolean' ? st.humanTouch : null
      };
    } catch (err) {
      if (err instanceof MobileError && err.code === ERROR_CODES.DEVICE_OFFLINE) {
        this._syncTransportMode('offline');
        return {
          deviceId: this.id,
          platform: 'ios',
          connected: false,
          locked: null,
          foregroundApp: null,
          foregroundActivity: null,
          orientation: 0,
          width: 0,
          height: 0,
          pixelWidth: 0,
          pixelHeight: 0,
          scaleFactor: 1.0,
          transportMode: 'offline',
          displayEpoch: this.displayEpoch,
          humanTouch: null
        };
      }
      throw err;
    }
  }

  async capture(ctx = {}) {
    if (this._legacyMode) {
      throw new MobileError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Legacy ios_bridge writes screenshots to disk; upgrade to python/ios_bridge.py for memory-only PNG'
      );
    }
    const logical = ctx?.logical === false ? 'false' : 'true';
    const buf = await this._request('POST', `/v1/screenshot?logical=${logical}`, {
      body: {},
      ctx,
      timeoutMs: 8000,
      expectBinary: true
    });
    const dims = parsePngDimensions(buf);
    if (!dims) {
      throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'iOS screenshot did not return valid PNG');
    }
    this._updateDisplayEpoch(dims.width, dims.height, 0);
    return buf;
  }

  async launch(appId, ctx = {}) {
    if (!appId || !BUNDLE_ID_RE.test(appId)) {
      throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Invalid iOS bundle ID');
    }
    await this._request('POST', '/v1/launch', {
      body: { appId, kill: false },
      ctx,
      timeoutMs: 8000
    });
  }

  async tap(point, holdMs = 80, ctx = {}) {
    const p = validatePoint(point);
    const hold = Math.max(0, Math.min(Number(holdMs) || 80, 2000));
    const waitStable = ctx?.waitStable !== false;
    const settleMs = Number.isFinite(ctx?.settleMs) ? Math.max(0, Math.min(ctx.settleMs, 1500)) : 180;
    await this._request('POST', '/v1/tap', {
      body: { x: p.x, y: p.y, holdMs: hold, waitStable, settleMs },
      ctx,
      timeoutMs: Math.max(7000, hold + settleMs + 3500)
    });
  }

  async drag(from, to, durationMs = 350, ctx = {}) {
    const p1 = validatePoint(from, 'from');
    const p2 = validatePoint(to, 'to');
    const dur = Math.max(50, Math.min(Number(durationMs) || 350, 2000));
    const waitStable = ctx?.waitStable !== false;
    const settleMs = Number.isFinite(ctx?.settleMs) ? Math.max(0, Math.min(ctx.settleMs, 1500)) : 180;
    await this._request('POST', '/v1/drag', {
      body: { from: p1, to: p2, durationMs: dur, steps: 20, waitStable, settleMs },
      ctx,
      timeoutMs: Math.max(8000, dur + settleMs + 3500)
    });
  }

  async setClipboard(bytes, ctx = {}) {
    if (!Buffer.isBuffer(bytes)) {
      throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Clipboard payload must be Buffer');
    }
    await this._request('POST', '/v1/clipboard/write', {
      body: { text: bytes.toString('utf8') },
      ctx,
      timeoutMs: 4000
    });
  }

  async setKeepalive(enabled = true, ttlSec = 120, ctx = {}) {
    if (this._legacyMode) return { ok: false, enabled: false };
    return this._request('POST', '/v1/keepalive', {
      body: { enabled: Boolean(enabled), ttlSec: Math.max(0, Math.min(Number(ttlSec) || 0, 600)) },
      ctx,
      timeoutMs: 3000
    });
  }

  async stop(ctx = {}) {
    try {
      await this._request('POST', '/v1/stop', { body: {}, ctx, timeoutMs: 2500 });
    } catch { /* best effort */ }
  }
}
