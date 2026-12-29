import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITY, CONTROL_MODE, ERROR_CODES, MobileError } from '../drivers/device-driver.mjs';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function loadPolicy(rootDir = ROOT_DIR) {
  const path = join(rootDir, 'config', 'policy.json');
  if (!existsSync(path)) {
    return {
      version: '0.0.0',
      defaultControl: 'deny',
      denyAppIds: { android: [], ios: [] },
      denyActivityPatterns: ['wallet', 'payui', 'password', 'biometric', 'keyguard', 'grantpermissions', 'otp'],
      allowedControlApps: { android: [], ios: [] },
      supervisedMaxSteps: 6,
      autonomousMaxSteps: 12,
      denyUnknownForeground: true,
      denyUnknownLockState: true,
      requireHumanInputGuardForAutonomous: true,
      allowSupervisedWithoutHumanInput: true,
      approvalTtlMs: 120000
    };
  }
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function evaluateControlMode(capabilities, policy = loadPolicy()) {
  if (!capabilities || capabilities.l0Online !== CAPABILITY.AVAILABLE) {
    return CONTROL_MODE.OBSERVE_ONLY;
  }
  const hasLock = capabilities.guardLockState === CAPABILITY.AVAILABLE;
  const hasFg = capabilities.guardForegroundApp === CAPABILITY.AVAILABLE;
  const hasHuman = capabilities.guardHumanInput === CAPABILITY.AVAILABLE;

  if (policy.denyUnknownLockState !== false && !hasLock) {
    return CONTROL_MODE.OBSERVE_ONLY;
  }
  if (policy.denyUnknownForeground !== false && !hasFg) {
    return CONTROL_MODE.OBSERVE_ONLY;
  }
  if (hasHuman) {
    return CONTROL_MODE.AUTONOMOUS;
  }
  if (policy.allowSupervisedWithoutHumanInput !== false) {
    return CONTROL_MODE.SUPERVISED;
  }
  return CONTROL_MODE.OBSERVE_ONLY;
}

export function isHardDeniedApp(appId, activity, platform, policy = loadPolicy()) {
  if (!appId) return false;
  const denyList = policy?.denyAppIds?.[platform] || [];
  if (denyList.includes(appId)) return true;

  const combined = `${appId} ${activity || ''}`.toLowerCase();
  const patterns = policy?.denyActivityPatterns || [];
  for (const pat of patterns) {
    if (pat && combined.includes(String(pat).toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function isAllowedControlApp(appId, platform, policy = loadPolicy()) {
  if (!appId) return false;
  const allowList = policy?.allowedControlApps?.[platform] || [];
  return allowList.includes(appId);
}

/**
 * Enforces strict check precedence:
 * 1. Hard deny blacklist / sensitive activity (never overridable)
 * 2. Lock state (fail-closed)
 * 3. Human override
 * 4. Unknown foreground / whitelist
 */
export function assertDeviceSafeForControl(state, platform, policy = loadPolicy(), { allowNonWhitelistedApproved = false } = {}) {
  if (!state || !state.connected) {
    throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'Device is offline');
  }
  if (state.foregroundApp && isHardDeniedApp(state.foregroundApp, state.foregroundActivity, platform, policy)) {
    throw new MobileError(ERROR_CODES.APP_DENIED, 'Protected/financial/credential surface blocked by hard policy');
  }
  if (state.locked === true) {
    throw new MobileError(ERROR_CODES.DEVICE_LOCKED, 'Device is locked; automatic unlock is prohibited');
  }
  if (state.locked !== false && policy.denyUnknownLockState !== false) {
    throw new MobileError(ERROR_CODES.GUARD_UNAVAILABLE, 'Lock state could not be verified');
  }
  if (state.humanTouch === true) {
    throw new MobileError(ERROR_CODES.HUMAN_OVERRIDE, 'Human touch detected; control aborted');
  }
  if (!state.foregroundApp) {
    if (policy.denyUnknownForeground !== false) {
      throw new MobileError(ERROR_CODES.GUARD_UNAVAILABLE, 'Foreground app could not be verified');
    }
  } else if (!isAllowedControlApp(state.foregroundApp, platform, policy) && !allowNonWhitelistedApproved) {
    throw new MobileError(ERROR_CODES.GATE_REQUIRED, `Foreground app requires explicit approval: ${state.foregroundApp}`);
  }
  return true;
}

export function assertTargetAppAllowed(appId, platform, policy = loadPolicy()) {
  if (isHardDeniedApp(appId, null, platform, policy)) {
    throw new MobileError(ERROR_CODES.APP_DENIED, `Target app is hard-denied by policy: ${appId}`);
  }
  return isAllowedControlApp(appId, platform, policy);
}
