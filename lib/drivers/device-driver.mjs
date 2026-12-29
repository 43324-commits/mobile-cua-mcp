/**
 * Unified DeviceDriver contract, capability tri-state, normalized coordinates,
 * zero-dependency PNG header inspector, and canonical error codes.
 */

export const CAPABILITY = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  UNAVAILABLE: 'UNAVAILABLE',
  UNVERIFIED: 'UNVERIFIED'
});

export const CONTROL_MODE = Object.freeze({
  OBSERVE_ONLY: 'OBSERVE_ONLY',
  SUPERVISED: 'SUPERVISED',
  AUTONOMOUS: 'AUTONOMOUS'
});

export const ERROR_CODES = Object.freeze({
  OK: 'OK',
  DEVICE_OFFLINE: 'DEVICE_OFFLINE',
  DEVICE_BUSY: 'DEVICE_BUSY',
  DEVICE_LOCKED: 'DEVICE_LOCKED',
  GUARD_UNAVAILABLE: 'GUARD_UNAVAILABLE',
  APP_DENIED: 'APP_DENIED',
  HUMAN_OVERRIDE: 'HUMAN_OVERRIDE',
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  STALE_FRAME: 'STALE_FRAME',
  TARGET_UNRESOLVED: 'TARGET_UNRESOLVED',
  UI_STALLED: 'UI_STALLED',
  GATE_REQUIRED: 'GATE_REQUIRED',
  GATE_EXPIRED: 'GATE_EXPIRED',
  CAPABILITY_UNAVAILABLE: 'CAPABILITY_UNAVAILABLE',
  DRIVER_TIMEOUT: 'DRIVER_TIMEOUT',
  RECOVERY_REQUIRED: 'RECOVERY_REQUIRED',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  STOP_REQUESTED: 'STOP_REQUESTED'
});

export class MobileError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'MobileError';
    this.code = code || ERROR_CODES.INVALID_ARGUMENT;
    this.details = details && typeof details === 'object' ? { ...details } : {};
  }
}

export function validatePoint(point, label = 'point') {
  if (!point || typeof point !== 'object') {
    throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `${label} must be an object {x, y}`);
  }
  const { x, y } = point;
  if (
    typeof x !== 'number' || typeof y !== 'number' ||
    !Number.isFinite(x) || !Number.isFinite(y) ||
    x < 0 || x > 1 || y < 0 || y > 1
  ) {
    throw new MobileError(
      ERROR_CODES.INVALID_ARGUMENT,
      `${label} coordinates must be finite numbers in [0, 1]`
    );
  }
  return { x, y };
}

export function normalizedToPixel(point, width, height) {
  const p = validatePoint(point);
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new MobileError(ERROR_CODES.GUARD_UNAVAILABLE, 'Invalid display dimensions');
  }
  return {
    px: Math.round(p.x * (width - 1)),
    py: Math.round(p.y * (height - 1))
  };
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function parsePngDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) {
    return null;
  }
  if (!buf.subarray(0, 8).equals(PNG_SIG)) {
    return null;
  }
  if (buf.subarray(12, 16).toString('ascii') !== 'IHDR') {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!width || !height || width > 16384 || height > 16384) {
    return null;
  }
  return { width, height, bytes: buf.length };
}

export function createDefaultCapabilities() {
  return {
    l0Online: CAPABILITY.UNVERIFIED,
    l0Launch: CAPABILITY.UNVERIFIED,
    l0SystemInfo: CAPABILITY.UNVERIFIED,
    l0ClipboardWrite: CAPABILITY.UNVERIFIED,
    l1UiTree: CAPABILITY.UNVERIFIED,
    l2Capture: CAPABILITY.UNVERIFIED,
    l2Touch: CAPABILITY.UNVERIFIED,
    guardForegroundApp: CAPABILITY.UNVERIFIED,
    guardLockState: CAPABILITY.UNVERIFIED,
    guardHumanInput: CAPABILITY.UNVERIFIED
  };
}

export function summarizeLevels(caps) {
  const levels = [];
  if (caps.l0Online === CAPABILITY.AVAILABLE) levels.push('L0');
  if (caps.l1UiTree === CAPABILITY.AVAILABLE) levels.push('L1');
  if (caps.l2Capture === CAPABILITY.AVAILABLE) levels.push('L2');
  return levels;
}

export class BaseDeviceDriver {
  constructor({ id, platform, transport }) {
    this.id = id;
    this.platform = platform;
    this.transport = transport;
    this.displayEpoch = 0;
    this._lastDisplayKey = '';
  }

  _updateDisplayEpoch(width, height, orientation) {
    const key = `${width}x${height}@${orientation}`;
    if (key !== this._lastDisplayKey) {
      this._lastDisplayKey = key;
      this.displayEpoch += 1;
    }
    return this.displayEpoch;
  }

  async connect(_ctx) { throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'connect not implemented'); }
  async disconnect(_ctx) {}
  async probe(_ctx) { return createDefaultCapabilities(); }
  async getState(_ctx) { throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'getState not implemented'); }
  async launch(_appId, _ctx) { throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'launch not implemented'); }
  async capture(_ctx) { throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'capture not implemented'); }
  async getUiTree(_ctx) { throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'getUiTree not implemented'); }
  async tap(_point, _holdMs, _ctx) { throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'tap not implemented'); }
  async drag(_from, _to, _durationMs, _ctx) { throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'drag not implemented'); }
  async setClipboard(_bytes, _ctx) { throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'setClipboard not implemented'); }
  async subscribeHumanInput(_callback, _ctx) {
    throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'subscribeHumanInput not implemented');
  }
  async stop(_ctx) {}
}
