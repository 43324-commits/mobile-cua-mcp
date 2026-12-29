import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  BaseDeviceDriver,
  CAPABILITY,
  ERROR_CODES,
  MobileError,
  createDefaultCapabilities,
  normalizedToPixel,
  parsePngDimensions,
  validatePoint
} from './device-driver.mjs';

const execFileAsync = promisify(execFile);

const MAX_CAPTURE_BUFFER = 24 * 1024 * 1024;
const DEFAULT_ADB_TIMEOUT_MS = 8000;
const PACKAGE_NAME_RE = /^[a-zA-Z0-9._-]+$/;

function parseAdbDevices(stdout) {
  const devices = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('List of devices')) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2 && parts[1] === 'device') {
      devices.push({ serial: parts[0], raw: line });
    }
  }
  return devices;
}

export function parseAndroidStateOutput(text) {
  const out = String(text || '');
  let width = 0;
  let height = 0;
  let orientation = 0;

  const vpMatch = out.match(/Viewport INTERNAL:[^\n]*orientation=(\d+)[^\n]*logicalFrame=\[\d+,\s*\d+,\s*(\d+),\s*(\d+)\]/);
  if (vpMatch) {
    const rot = Number(vpMatch[1]);
    orientation = ([0, 1, 2, 3].includes(rot) ? rot * 90 : 0);
    width = Number(vpMatch[2]);
    height = Number(vpMatch[3]);
  }
  if (!width || !height) {
    const sizeMatch = out.match(/(?:Override|Physical) size:\s*(\d+)x(\d+)/i);
    if (sizeMatch) {
      width = Number(sizeMatch[1]);
      height = Number(sizeMatch[2]);
    }
  }

  let foregroundApp = null;
  let foregroundActivity = null;
  const focusPatterns = [
    /mCurrentFocus=Window\{[^}]*\s+([a-zA-Z0-9._]+)\/([^\s}]+)\}/,
    /topResumedActivity=ActivityRecord\{[^}]*\s+([a-zA-Z0-9._]+)\/([^\s}]+)/,
    /ResumedActivity:\s*ActivityRecord\{[^}]*\s+([a-zA-Z0-9._]+)\/([^\s}]+)/,
    /mFocusedApp=ActivityRecord\{[^}]*\s+([a-zA-Z0-9._]+)\/([^\s}]+)/
  ];
  for (const re of focusPatterns) {
    const m = out.match(re);
    if (m && m[1] && m[1] !== 'null') {
      foregroundApp = m[1];
      foregroundActivity = m[2] || null;
      break;
    }
  }

  let locked = null;
  const dreamingMatch = out.match(/mDreamingLockscreen=(true|false)/);
  const showingMatch = out.match(/mShowingLockscreen=(true|false)/);
  const keyguardMatch = out.match(/isStatusBarKeyguard=(true|false)/);
  const awakeMatch = out.match(/mAwake=(true|false)/);
  const screenOnMatch = out.match(/mScreenOnFully=(true|false)/);

  if (dreamingMatch || showingMatch || keyguardMatch || awakeMatch || screenOnMatch) {
    const isDreamingLock = dreamingMatch?.[1] === 'true';
    const isShowingLock = showingMatch?.[1] === 'true';
    const isKeyguard = keyguardMatch?.[1] === 'true';
    const isAsleep = awakeMatch?.[1] === 'false' || screenOnMatch?.[1] === 'false';
    locked = isDreamingLock || isShowingLock || isKeyguard || isAsleep;
  }
  if (foregroundApp === 'NotificationShade' || foregroundApp === 'StatusBar') {
    if (locked === null) locked = true;
  }

  return { width, height, orientation, foregroundApp, foregroundActivity, locked };
}

export function parseTouchInputDevice(geteventOutput) {
  const blocks = String(geteventOutput || '').split(/add device \d+:\s*/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const pathMatch = block.match(/^(\/dev\/input\/event\d+)/);
    if (!pathMatch) continue;
    const hasDirect = /INPUT_PROP_DIRECT/.test(block);
    const hasTouch = /BTN_TOUCH|ABS_MT_SLOT|ABS_MT_POSITION_X/.test(block);
    const isPenOnly = /pen/i.test(block) && !/BTN_TOOL_FINGER|ABS_MT_SLOT/.test(block);
    if ((hasDirect || /ABS_MT_SLOT/.test(block)) && hasTouch && !isPenOnly) {
      const nameMatch = block.match(/name:\s*"([^"]+)"/);
      return {
        eventPath: pathMatch[1],
        name: nameMatch ? nameMatch[1] : 'touchscreen'
      };
    }
  }
  return null;
}

export function parseUiAutomatorXml(xmlText) {
  const xml = String(xmlText || '');
  const nodes = [];
  const nodeRe = /<node\b([^>]+?)\/?>/g;
  let match;
  let idx = 0;
  while ((match = nodeRe.exec(xml)) !== null) {
    const attrs = match[1];
    const getAttr = (k) => {
      const m = attrs.match(new RegExp(`${k}="([^"]*)"`));
      return m ? m[1] : '';
    };
    const boundsStr = getAttr('bounds');
    const b = boundsStr.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!b) continue;
    const text = getAttr('text');
    const desc = getAttr('content-desc');
    const resId = getAttr('resource-id');
    const clickable = getAttr('clickable') === 'true';
    const enabled = getAttr('enabled') !== 'false';
    if (!text && !desc && !clickable && !resId) continue;
    nodes.push({
      ref: `n${++idx}`,
      text,
      contentDesc: desc,
      resourceId: resId,
      className: getAttr('class'),
      clickable,
      enabled,
      bounds: {
        left: Number(b[1]),
        top: Number(b[2]),
        right: Number(b[3]),
        bottom: Number(b[4])
      }
    });
  }
  return nodes;
}

export class AndroidAdbDriver extends BaseDeviceDriver {
  constructor(config) {
    super({ id: config.id || 'android', platform: 'android', transport: 'adb' });
    this.adbPath = config.adbPath || 'adb';
    this._configuredSerial = config.serial || 'auto';
    this._resolvedSerial = null;
    this._configuredTouchPath = config.touchEventPath || 'auto';
    this._resolvedTouchDevice = null;
    this._activeChildren = new Set();
    this._humanTouchFlag = false;
  }

  async _execAdb(args, { timeoutMs = DEFAULT_ADB_TIMEOUT_MS, encoding = 'utf8', maxBuffer = 8 * 1024 * 1024, signal } = {}) {
    try {
      const res = await execFileAsync(this.adbPath, args, {
        encoding,
        timeout: timeoutMs,
        maxBuffer,
        windowsHide: true,
        signal
      });
      return res.stdout;
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw new MobileError(ERROR_CODES.STOP_REQUESTED, 'Android ADB command aborted');
      }
      if (err?.killed || err?.code === 'ETIMEDOUT') {
        throw new MobileError(ERROR_CODES.DRIVER_TIMEOUT, 'Android ADB command timed out');
      }
      const msg = String(err?.stderr || err?.message || '');
      if (/device.*not found|device offline|no devices|unauthorized/i.test(msg)) {
        this._resolvedSerial = null;
        throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'Android device offline or unauthorized');
      }
      throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, `ADB command failed: ${msg.slice(0, 160)}`);
    }
  }

  async _ensureSerial(ctx) {
    if (this._resolvedSerial) return this._resolvedSerial;
    const stdout = await this._execAdb(['devices', '-l'], { timeoutMs: 4000, signal: ctx?.signal });
    const online = parseAdbDevices(stdout);
    if (!online.length) {
      throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'No online Android ADB device detected');
    }
    if (this._configuredSerial && this._configuredSerial !== 'auto') {
      const found = online.find(d => d.serial === this._configuredSerial);
      if (!found) {
        throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'Configured Android device is offline');
      }
      this._resolvedSerial = found.serial;
    } else {
      this._resolvedSerial = online[0].serial;
    }
    return this._resolvedSerial;
  }

  async _adbDevice(args, options = {}) {
    const serial = await this._ensureSerial(options);
    return this._execAdb(['-s', serial, ...args], options);
  }

  async connect(ctx = {}) {
    await this._ensureSerial(ctx);
    const st = String(await this._adbDevice(['get-state'], { timeoutMs: 3000, signal: ctx.signal })).trim();
    if (st !== 'device') {
      this._resolvedSerial = null;
      throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, `Unexpected ADB state: ${st}`);
    }
  }

  async disconnect() {
    for (const child of this._activeChildren) {
      try { child.kill(); } catch { /* ignore */ }
    }
    this._activeChildren.clear();
  }

  async getState(ctx = {}) {
    const timeoutMs = Math.min(ctx.deadlineMs ? Math.max(500, ctx.deadlineMs - Date.now()) : 3000, 4000);
    const cmd = [
      'wm size',
      'dumpsys input | grep -E "Viewport INTERNAL:.*displayId=0" | head -n 1',
      'dumpsys window | grep -E "mCurrentFocus|mFocusedApp|isStatusBarKeyguard|mDreamingLockscreen|mShowingLockscreen|mAwake|mScreenOnFully" | head -n 10',
      'dumpsys activity activities | grep -E "topResumedActivity|ResumedActivity" | head -n 2'
    ].join('; ');
    try {
      const stdout = await this._adbDevice(['shell', cmd], { timeoutMs, signal: ctx.signal });
      const parsed = parseAndroidStateOutput(stdout);
      const displayEpoch = parsed.width && parsed.height
        ? this._updateDisplayEpoch(parsed.width, parsed.height, parsed.orientation)
        : this.displayEpoch;
      return {
        deviceId: this.id,
        platform: 'android',
        connected: true,
        locked: parsed.locked,
        foregroundApp: parsed.foregroundApp,
        foregroundActivity: parsed.foregroundActivity,
        orientation: parsed.orientation,
        width: parsed.width,
        height: parsed.height,
        displayEpoch,
        humanTouch: this._humanTouchFlag
      };
    } catch (err) {
      if (err instanceof MobileError && err.code === ERROR_CODES.DEVICE_OFFLINE) {
        return {
          deviceId: this.id,
          platform: 'android',
          connected: false,
          locked: null,
          foregroundApp: null,
          foregroundActivity: null,
          orientation: 0,
          width: 0,
          height: 0,
          displayEpoch: this.displayEpoch,
          humanTouch: null
        };
      }
      throw err;
    }
  }

  async probe(ctx = {}) {
    const caps = createDefaultCapabilities();
    try {
      await this.connect(ctx);
      caps.l0Online = CAPABILITY.AVAILABLE;
      caps.l0Launch = CAPABILITY.AVAILABLE;
      caps.l0SystemInfo = CAPABILITY.AVAILABLE;
      caps.l2Touch = CAPABILITY.AVAILABLE;
    } catch {
      caps.l0Online = CAPABILITY.UNAVAILABLE;
      return caps;
    }

    try {
      const st = await this.getState(ctx);
      caps.guardForegroundApp = st.foregroundApp ? CAPABILITY.AVAILABLE : CAPABILITY.UNVERIFIED;
      caps.guardLockState = typeof st.locked === 'boolean' ? CAPABILITY.AVAILABLE : CAPABILITY.UNVERIFIED;
    } catch {
      caps.guardForegroundApp = CAPABILITY.UNAVAILABLE;
      caps.guardLockState = CAPABILITY.UNAVAILABLE;
    }

    try {
      const buf = await this.capture(ctx);
      caps.l2Capture = parsePngDimensions(buf) ? CAPABILITY.AVAILABLE : CAPABILITY.UNAVAILABLE;
    } catch {
      caps.l2Capture = CAPABILITY.UNAVAILABLE;
    }

    try {
      if (this._configuredTouchPath && this._configuredTouchPath !== 'auto') {
        this._resolvedTouchDevice = { eventPath: this._configuredTouchPath, name: 'configured' };
      } else {
        const ge = await this._adbDevice(['shell', 'getevent -pl'], { timeoutMs: 3000, signal: ctx.signal });
        this._resolvedTouchDevice = parseTouchInputDevice(ge);
      }
      caps.guardHumanInput = this._resolvedTouchDevice ? CAPABILITY.AVAILABLE : CAPABILITY.UNVERIFIED;
    } catch {
      caps.guardHumanInput = CAPABILITY.UNVERIFIED;
    }

    caps.l1UiTree = CAPABILITY.AVAILABLE;
    caps.l0ClipboardWrite = CAPABILITY.UNVERIFIED;
    return caps;
  }

  async capture(ctx = {}) {
    const buf = await this._adbDevice(['exec-out', 'screencap', '-p'], {
      encoding: 'buffer',
      maxBuffer: MAX_CAPTURE_BUFFER,
      timeoutMs: 6000,
      signal: ctx.signal
    });
    const dims = parsePngDimensions(buf);
    if (!dims) {
      throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'Android screencap did not return valid PNG');
    }
    this._updateDisplayEpoch(dims.width, dims.height, 0);
    return buf;
  }

  async getUiTree(ctx = {}) {
    const out = await this._adbDevice(
      ['shell', 'uiautomator dump /dev/tty 2>/dev/null || (uiautomator dump /data/local/tmp/_mcua_ui.xml >/dev/null && cat /data/local/tmp/_mcua_ui.xml && rm -f /data/local/tmp/_mcua_ui.xml)'],
      { timeoutMs: 8000, signal: ctx.signal }
    );
    return parseUiAutomatorXml(out);
  }

  async launch(appId, ctx = {}) {
    if (!appId || !PACKAGE_NAME_RE.test(appId)) {
      throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Invalid Android package name');
    }
    await this._adbDevice(
      ['shell', 'monkey', '-p', appId, '-c', 'android.intent.category.LAUNCHER', '1'],
      { timeoutMs: 6000, signal: ctx.signal }
    );
  }

  async tap(point, holdMs = 60, ctx = {}) {
    const st = await this.getState(ctx);
    const { px, py } = normalizedToPixel(point, st.width, st.height);
    const hold = Math.max(0, Math.min(Number(holdMs) || 0, 2000));
    if (hold >= 250) {
      await this._adbDevice(
        ['shell', 'input', 'swipe', String(px), String(py), String(px), String(py), String(Math.round(hold))],
        { timeoutMs: Math.max(4000, hold + 2000), signal: ctx.signal }
      );
    } else {
      await this._adbDevice(
        ['shell', 'input', 'tap', String(px), String(py)],
        { timeoutMs: 4000, signal: ctx.signal }
      );
    }
  }

  async drag(from, to, durationMs = 350, ctx = {}) {
    validatePoint(from, 'from');
    validatePoint(to, 'to');
    const st = await this.getState(ctx);
    const p1 = normalizedToPixel(from, st.width, st.height);
    const p2 = normalizedToPixel(to, st.width, st.height);
    const dur = Math.max(50, Math.min(Number(durationMs) || 350, 2000));
    await this._adbDevice(
      ['shell', 'input', 'swipe', String(p1.px), String(p1.py), String(p2.px), String(p2.py), String(Math.round(dur))],
      { timeoutMs: Math.max(5000, dur + 2500), signal: ctx.signal }
    );
  }

  async setClipboard() {
    throw new MobileError(
      ERROR_CODES.CAPABILITY_UNAVAILABLE,
      'Android clipboard_from_file requires dedicated secure helper (adb input text is forbidden)'
    );
  }

  async subscribeHumanInput(callback, ctx = {}) {
    if (!this._resolvedTouchDevice) {
      await this.probe(ctx);
    }
    if (!this._resolvedTouchDevice?.eventPath) {
      throw new MobileError(ERROR_CODES.GUARD_UNAVAILABLE, 'Android hardware touchscreen event node not verified');
    }
    const serial = await this._ensureSerial(ctx);
    const child = spawn(this.adbPath, ['-s', serial, 'shell', 'getevent', '-l', this._resolvedTouchDevice.eventPath], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    this._activeChildren.add(child);
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (/BTN_TOUCH\s+DOWN|ABS_MT_TRACKING_ID\s+[0-9a-f]{1,8}$/i.test(line) && !/ffffffff/i.test(line)) {
          this._humanTouchFlag = true;
          try { callback({ deviceId: this.id, source: 'hardware_touch', ts: Date.now() }); } catch { /* ignore */ }
        }
      }
    });
    const dispose = () => {
      this._activeChildren.delete(child);
      try { child.kill(); } catch { /* ignore */ }
    };
    ctx?.signal?.addEventListener?.('abort', dispose, { once: true });
    return dispose;
  }

  async stop() {
    this._humanTouchFlag = false;
  }
}
