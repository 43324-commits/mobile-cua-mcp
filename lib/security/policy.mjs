import { createHash } from 'node:crypto';
import { CONTROL_MODE, ERROR_CODES, MobileError, validatePoint } from '../drivers/device-driver.mjs';
import { assertTargetAppAllowed, isAllowedControlApp, isHardDeniedApp, loadPolicy } from './device-guard.mjs';

export const POLICY_DECISION = Object.freeze({
  ALLOW: 'ALLOW',
  REQUIRE_GATE: 'REQUIRE_GATE',
  DENY: 'DENY'
});

const ALLOWED_BATCH_OPS = new Set([
  'tap', 'long_press', 'drag', 'wait', 'wait_for', 'assert_app', 'assert_anchor', 'tap_selector'
]);

const MAX_BATCH_DURATION_MS = 30_000;
const MAX_WAIT_MS = 3_000;
const MAX_DRAG_MS = 2_000;

function canonicalSort(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalSort);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (value[k] !== undefined) out[k] = canonicalSort(value[k]);
  }
  return out;
}

export function computePlanDigest(canonicalPlan) {
  const json = JSON.stringify(canonicalSort(canonicalPlan));
  return createHash('sha256').update(json).digest('hex').slice(0, 24);
}

export function canonicalizePlan(plan, { platform, registry, controlMode = CONTROL_MODE.SUPERVISED, policy = loadPolicy() }) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'plan must be a JSON object');
  }
  const kind = String(plan.kind || '');

  if (kind === 'launch') {
    const appId = registry.resolveAppId(plan.app, platform);
    return { kind: 'launch', app: String(plan.app), appId, totalSteps: 1 };
  }

  if (kind === 'clipboard_from_file') {
    const fileRef = String(plan.fileRef || '').trim();
    if (!/^[a-zA-Z0-9_-]{4,64}$/.test(fileRef)) {
      throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Invalid fileRef format');
    }
    const maxBytes = Math.min(Math.max(Number(plan.maxBytes) || 4096, 1), 4096);
    return { kind: 'clipboard_from_file', fileRef, encoding: 'utf8', maxBytes, totalSteps: 1 };
  }

  if (kind === 'ui_batch') {
    const steps = plan.steps;
    const maxSteps = controlMode === CONTROL_MODE.AUTONOMOUS
      ? (policy.autonomousMaxSteps || 12)
      : (policy.supervisedMaxSteps || 6);
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > maxSteps) {
      throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `ui_batch steps must be 1..${maxSteps} for mode ${controlMode}`);
    }
    const maxDurationMs = Math.min(Math.max(Number(plan.maxDurationMs) || MAX_BATCH_DURATION_MS, 1000), MAX_BATCH_DURATION_MS);
    const normSteps = steps.map((s, i) => {
      if (!s || typeof s !== 'object' || !ALLOWED_BATCH_OPS.has(s.op)) {
        throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Unsupported ui_batch op at step ${i}`);
      }
      const expect = s.expect === 'page_changed' ? 'page_changed' : 'none';
      if (s.op === 'tap') {
        return { op: 'tap', point: validatePoint(s.point, `steps[${i}].point`), holdMs: 60, expect };
      }
      if (s.op === 'long_press') {
        const holdMs = Math.min(Math.max(Number(s.holdMs) || 500, 250), 2000);
        return { op: 'long_press', point: validatePoint(s.point, `steps[${i}].point`), holdMs, expect };
      }
      if (s.op === 'drag') {
        const durationMs = Math.min(Math.max(Number(s.durationMs) || 350, 50), MAX_DRAG_MS);
        return {
          op: 'drag',
          from: validatePoint(s.from, `steps[${i}].from`),
          to: validatePoint(s.to, `steps[${i}].to`),
          durationMs,
          expect
        };
      }
      if (s.op === 'wait') {
        const ms = Math.min(Math.max(Number(s.ms) || 300, 50), MAX_WAIT_MS);
        return { op: 'wait', ms, expect: 'none' };
      }
      if (s.op === 'wait_for' || s.op === 'assert_anchor' || s.op === 'tap_selector') {
        const label = String(s.label || s.text || '').trim().slice(0, 80);
        const resourceId = String(s.resourceId || '').trim().slice(0, 120);
        if (!label && !resourceId) {
          throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `steps[${i}] requires label or resourceId`);
        }
        return { op: s.op, label, resourceId, timeoutMs: Math.min(Number(s.timeoutMs) || 3000, MAX_WAIT_MS), expect };
      }
      if (s.op === 'assert_app') {
        const appId = registry.resolveAppId(s.app, platform);
        return { op: 'assert_app', app: String(s.app), appId, expect: 'none' };
      }
      throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Invalid step ${i}`);
    });
    const appId = plan.app ? registry.resolveAppId(plan.app, platform) : null;
    return {
      kind: 'ui_batch',
      app: plan.app ? String(plan.app) : null,
      appId,
      frameRef: plan.frameRef ? String(plan.frameRef) : null,
      maxDurationMs,
      steps: normSteps,
      totalSteps: normSteps.length
    };
  }

  throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Unsupported plan kind: ${kind}`);
}

export function evaluateActionPolicy({ canonicalPlan, deviceState, platform, controlMode, policy = loadPolicy() }) {
  if (controlMode === CONTROL_MODE.OBSERVE_ONLY) {
    return { decision: POLICY_DECISION.DENY, code: ERROR_CODES.GUARD_UNAVAILABLE, reason: 'Device is OBSERVE_ONLY until guards verify' };
  }
  if (!deviceState?.connected) {
    return { decision: POLICY_DECISION.DENY, code: ERROR_CODES.DEVICE_OFFLINE, reason: 'Device offline' };
  }
  if (deviceState.locked === true) {
    return { decision: POLICY_DECISION.DENY, code: ERROR_CODES.DEVICE_LOCKED, reason: 'Device locked' };
  }
  if (deviceState.locked !== false && policy.denyUnknownLockState !== false) {
    return { decision: POLICY_DECISION.DENY, code: ERROR_CODES.GUARD_UNAVAILABLE, reason: 'Lock state unverified' };
  }
  if (deviceState.foregroundApp && isHardDeniedApp(deviceState.foregroundApp, deviceState.foregroundActivity, platform, policy)) {
    return { decision: POLICY_DECISION.DENY, code: ERROR_CODES.APP_DENIED, reason: 'Foreground app is hard-denied' };
  }

  if (canonicalPlan.kind === 'clipboard_from_file') {
    return { decision: POLICY_DECISION.REQUIRE_GATE, code: ERROR_CODES.GATE_REQUIRED, reason: 'Clipboard write always requires human gate' };
  }

  if (canonicalPlan.kind === 'launch') {
    if (isHardDeniedApp(canonicalPlan.appId, null, platform, policy)) {
      return { decision: POLICY_DECISION.DENY, code: ERROR_CODES.APP_DENIED, reason: `Target app hard-denied: ${canonicalPlan.appId}` };
    }
    const allowed = isAllowedControlApp(canonicalPlan.appId, platform, policy);
    if (allowed && controlMode === CONTROL_MODE.AUTONOMOUS) {
      return { decision: POLICY_DECISION.ALLOW, code: ERROR_CODES.OK, reason: 'Whitelisted app launch' };
    }
    return {
      decision: POLICY_DECISION.REQUIRE_GATE,
      code: ERROR_CODES.GATE_REQUIRED,
      reason: allowed ? 'Supervised mode requires gate' : 'App not in auto-allow whitelist'
    };
  }

  if (canonicalPlan.kind === 'ui_batch') {
    if (canonicalPlan.appId && isHardDeniedApp(canonicalPlan.appId, null, platform, policy)) {
      return { decision: POLICY_DECISION.DENY, code: ERROR_CODES.APP_DENIED, reason: 'Target app hard-denied' };
    }
    const fgAllowed = deviceState.foregroundApp ? isAllowedControlApp(deviceState.foregroundApp, platform, policy) : false;
    if (controlMode === CONTROL_MODE.SUPERVISED) {
      return { decision: POLICY_DECISION.REQUIRE_GATE, code: ERROR_CODES.GATE_REQUIRED, reason: 'Supervised mode requires explicit gate' };
    }
    if (!fgAllowed) {
      return { decision: POLICY_DECISION.REQUIRE_GATE, code: ERROR_CODES.GATE_REQUIRED, reason: 'Foreground app not in auto-allow whitelist' };
    }
    return { decision: POLICY_DECISION.ALLOW, code: ERROR_CODES.OK, reason: 'Whitelisted autonomous ui_batch' };
  }

  return { decision: POLICY_DECISION.DENY, code: ERROR_CODES.INVALID_ARGUMENT, reason: 'Unknown plan' };
}

export function verifyApprovalBinding(approval, currentContext) {
  if (!approval || approval.status !== 'approved') {
    throw new MobileError(ERROR_CODES.GATE_REQUIRED, 'Approval not granted');
  }
  if (approval.consumed) {
    throw new MobileError(ERROR_CODES.GATE_EXPIRED, 'Approval token already consumed');
  }
  if (Date.now() > approval.expiresAt) {
    throw new MobileError(ERROR_CODES.GATE_EXPIRED, 'Approval expired');
  }
  const fields = ['ownerId', 'deviceId', 'jobId', 'planDigest', 'policyVersion'];
  for (const f of fields) {
    if (approval[f] !== currentContext[f]) {
      throw new MobileError(ERROR_CODES.GATE_EXPIRED, `Approval binding mismatch on ${f}`);
    }
  }
  if (approval.expectedApp && currentContext.foregroundApp && approval.expectedApp !== currentContext.foregroundApp) {
    throw new MobileError(ERROR_CODES.STALE_FRAME, 'Foreground app changed since approval');
  }
  if (Number.isInteger(approval.displayEpoch) && Number.isInteger(currentContext.displayEpoch) && approval.displayEpoch !== currentContext.displayEpoch) {
    throw new MobileError(ERROR_CODES.STALE_FRAME, 'Display epoch changed since approval');
  }
  if (approval.frameFingerprint && approval.frameFingerprint !== currentContext.frameFingerprint) {
    throw new MobileError(ERROR_CODES.STALE_FRAME, 'Screen state changed since approval');
  }
  return true;
}
