import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CAPABILITY, CONTROL_MODE, ERROR_CODES, MobileError, summarizeLevels } from './drivers/device-driver.mjs';
import { createDeviceRegistry } from './registry.mjs';
import { createLeaseManager } from './lease-manager.mjs';
import { createDeviceScheduler } from './scheduler.mjs';
import { JOB_STATES, createJobStore } from './job-store.mjs';
import { assertDeviceSafeForControl, evaluateControlMode, isHardDeniedApp, loadPolicy } from './security/device-guard.mjs';
import { POLICY_DECISION, canonicalizePlan, computePlanDigest, evaluateActionPolicy } from './security/policy.mjs';
import { createClipboardVault } from './security/clipboard-vault.mjs';
import { createApprovalManager } from './security/approval-client.mjs';
import { createAuditLogger } from './security/audit.mjs';
import { createPerceptionEngine } from './worker/perception.mjs';
import { createPageFingerprint } from './worker/fingerprint.mjs';
import { createWorkerRunner } from './worker/runner.mjs';

function routeKey(driver) {
  return (driver.activeTransport || driver.transport) + ':' + (driver.routeEpoch ?? 0);
}

function assertRoute(driver, key) {
  if (key !== routeKey(driver)) {
    throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'Transport changed; a new policy check is required');
  }
}

// Pin a worker to the route it was authorized on. Workers consume arrays,
// whereas bridge drivers also expose node counts and XML byte lengths.
function workerDriver(driver, key, { policy, approvedGate } = {}) {
  const view = { id: driver.id, platform: driver.platform, stop: ctx => driver.stop(ctx) };
  let monitorFailed = false;
  let lastState;
  const checkBridgeState = state => {
    assertRoute(driver, key);
    assertDeviceSafeForControl(state, driver.platform, policy, { allowNonWhitelistedApproved: Boolean(approvedGate) });
    if (!lastState || ['foregroundApp', 'width', 'height', 'orientation'].some(k => state[k] !== lastState[k])) {
      throw new MobileError(ERROR_CODES.STALE_FRAME, 'Bridge foreground or display changed before gesture');
    }
  };
  for (const name of ['getState', 'capture', 'getUiTree', 'tap', 'drag', 'launch', 'setClipboard']) {
    view[name] = async (...args) => {
      assertRoute(driver, key);
      if (monitorFailed) throw new MobileError(ERROR_CODES.GUARD_UNAVAILABLE, 'Hardware input monitor failed');
      if (policy && driver.transport === 'tailscale-bridge' && (name === 'tap' || name === 'drag')) {
        args[args.length - 1] = { ...args.at(-1), checkBridgeState };
      }
      const result = await driver[name](...args);
      assertRoute(driver, key);
      if (policy && name === 'getState' && driver.transport === 'tailscale-bridge') {
        assertDeviceSafeForControl(result, driver.platform, policy, { allowNonWhitelistedApproved: Boolean(approvedGate) });
        lastState = result;
      }
      return name === 'getUiTree' ? result?.nodes ?? result : result;
    };
  }
  view.subscribeHumanInput = async (...args) => {
    assertRoute(driver, key);
    try { return await driver.subscribeHumanInput(...args); } catch (err) {
      monitorFailed = driver.routeEpoch != null;
      throw err;
    }
  };
  return view;
}

export function createMobileBroker({
  rootDir,
  runtimeDir,
  devicesConfig = null,
  driverFactory = null,
  policyOverride = null,
  nowFn = () => Date.now(),
  fingerprintPolicy
} = {}) {
  const registry = createDeviceRegistry({ rootDir, runtimeDir, devicesConfig, driverFactory });
  const rDir = runtimeDir || join(registry.rootDir, 'runtime');
  const policy = policyOverride || loadPolicy(registry.rootDir);

  const leaseManager = createLeaseManager({ nowFn });
  const scheduler = createDeviceScheduler();
  const jobStore = createJobStore({ runtimeDir: rDir });
  const clipboardVault = createClipboardVault({ nowFn });
  const approvalManager = createApprovalManager({ defaultTtlMs: policy.approvalTtlMs || 120_000, nowFn });
  const audit = createAuditLogger({ runtimeDir: rDir });
  const perception = createPerceptionEngine({ policy, nowFn });
  const runner = createWorkerRunner({
    leaseManager,
    jobStore,
    perception,
    clipboardVault,
    policy,
    audit,
    fingerprintPolicy
  });

  const capabilitiesCache = new Map(); // deviceId -> { key, caps }
  const probing = new Map();
  const stopEpochs = new Map();
  const pendingJobPlans = new Map();   // jobId -> { deviceId, ownerId, canonicalPlan, planDigest }

  async function ensureProbed(deviceId, force = false) {
    const driver = registry.getDriver(deviceId);
    if (probing.has(deviceId)) return probing.get(deviceId);
    const cached = capabilitiesCache.get(deviceId);
    if (!force && cached?.key === routeKey(driver) && cached.caps.l0Online === CAPABILITY.AVAILABLE) return cached;
    capabilitiesCache.delete(deviceId);
    const pending = Promise.resolve(driver.probe({})).then(caps => {
      const entry = { key: routeKey(driver), caps };
      capabilitiesCache.set(deviceId, entry);
      return entry;
    }).finally(() => probing.delete(deviceId));
    probing.set(deviceId, pending);
    return pending;
  }

  async function deviceSnapshot(deviceId, { refresh = false, listing = false } = {}) {
    const driver = registry.getDriver(deviceId);
    // getState itself can switch transports. Re-read after discovery so that
    // the decision, canonical step limit and foreground all use one route.
    for (let attempt = 0; attempt < 3; attempt++) {
      const entry = await ensureProbed(deviceId, refresh && attempt === 0);
      if (entry.key !== routeKey(driver)) continue;
      if (listing && entry.caps.l0Online !== CAPABILITY.AVAILABLE) return { ...entry, state: null };
      let state;
      try {
        state = await driver.getState({});
      } catch (err) {
        if (entry.key !== routeKey(driver)) continue;
        if (!listing) throw err;
        capabilitiesCache.delete(deviceId);
        return { ...entry, caps: { ...entry.caps, l0Online: CAPABILITY.UNAVAILABLE }, state: null };
      }
      if (entry.key !== routeKey(driver)) continue;
      if (driver.transport === 'tailscale-bridge' &&
          (!state.connected || !state.foregroundApp || typeof state.locked !== 'boolean')) {
        capabilitiesCache.delete(deviceId);
        const caps = { ...entry.caps };
        if (!state.connected) caps.l0Online = CAPABILITY.UNAVAILABLE;
        if (!state.foregroundApp) caps.guardForegroundApp = CAPABILITY.UNVERIFIED;
        if (typeof state.locked !== 'boolean') caps.guardLockState = CAPABILITY.UNVERIFIED;
        return { key: entry.key, caps, state };
      }
      return { ...entry, state };
    }
    throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'Android route did not stabilize');
  }

  function computeDeviceStateLabel(deviceId, caps, state) {
    if (leaseManager.isQuarantined(deviceId)) return 'QUARANTINED';
    if (leaseManager.isHumanOverride(deviceId)) return 'HUMAN_OVERRIDE';
    if (!caps || caps.l0Online !== CAPABILITY.AVAILABLE || !state?.connected) return 'OFFLINE';
    if (state.locked === true) return 'LOCKED';
    const lease = leaseManager.getActiveLease(deviceId);
    if (lease) return 'RUNNING';
    const mode = evaluateControlMode(caps, policy);
    return mode === CONTROL_MODE.OBSERVE_ONLY ? 'OBSERVE_ONLY' : 'IDLE';
  }

  async function computeGateFrameFingerprint(driver, key, caps, state) {
    if (!state?.connected || state.locked === true) return null;
    const view = workerDriver(driver, key);
    let pngBuf = null;
    if (caps?.l2Capture === CAPABILITY.AVAILABLE) {
      try { pngBuf = await view.capture({}); } catch { pngBuf = null; }
    }
    let uiNodes = null;
    if (caps?.l1UiTree === CAPABILITY.AVAILABLE) {
      try { uiNodes = await view.getUiTree({}); } catch { uiNodes = null; }
    }
    assertRoute(driver, key);
    if (!pngBuf && !uiNodes) return null;
    return createPageFingerprint({
      foregroundApp: state.foregroundApp,
      orientation: state.orientation,
      pngBuf,
      uiNodes
    }).id;
  }

  function scheduleJobExecution({ jobId, ownerId, deviceId, canonicalPlan, approvedGate = null }) {
    const driver = registry.getDriver(deviceId);
    const authorizedKey = pendingJobPlans.get(jobId).key;
    const stopEpoch = stopEpochs.get(deviceId);
    const stopped = () => stopEpoch !== stopEpochs.get(deviceId) || jobStore.getJob(jobId)?.state === JOB_STATES.STOPPING;
    jobStore.transition(jobId, JOB_STATES.QUEUED);
    scheduler.enqueue(deviceId, jobId, async () => {
      if (stopped()) throw new MobileError(ERROR_CODES.STOP_REQUESTED);
      const { caps, state: freshState, key } = await deviceSnapshot(deviceId);
      if (stopped()) throw new MobileError(ERROR_CODES.STOP_REQUESTED);
      assertRoute(driver, authorizedKey);
      assertRoute(driver, key);
      const decision = evaluateActionPolicy({
        canonicalPlan, deviceState: freshState, platform: driver.platform,
        controlMode: evaluateControlMode(caps, policy), policy
      });
      if (decision.decision === POLICY_DECISION.DENY ||
          (decision.decision === POLICY_DECISION.REQUIRE_GATE && !approvedGate)) {
        throw new MobileError(decision.code, 'Queued action no longer authorized');
      }
      if (approvedGate) {
        const currentFrameFingerprint = approvedGate.frameFingerprint
          ? await computeGateFrameFingerprint(driver, key, caps, freshState)
          : null;
        approvalManager.consumeApproval(approvedGate.gateId, {
          ownerId,
          deviceId,
          jobId,
          planDigest: computePlanDigest(canonicalPlan),
          policyVersion: policy.version || '1.0.0',
          foregroundApp: freshState.foregroundApp,
          displayEpoch: freshState.displayEpoch,
          frameFingerprint: currentFrameFingerprint
        });
      }
      const worker = workerDriver(driver, key, { policy, approvedGate });
      return runner.runJob({ jobId, ownerId, driver: worker, capabilities: caps, canonicalPlan, approvedGate });
    }).catch((err) => {
      const code = err instanceof MobileError ? err.code : ERROR_CODES.CAPABILITY_UNAVAILABLE;
      if (jobStore.getJob(jobId)?.state === JOB_STATES.CANCELLED) return;
      if (stopped() || code === ERROR_CODES.STOP_REQUESTED) {
        jobStore.finishJob(jobId, JOB_STATES.CANCELLED, { reason: ERROR_CODES.STOP_REQUESTED });
        return;
      }
      jobStore.finishJob(jobId, JOB_STATES.FAILED, { reason: code });
      audit.record('JOB_FAILED', { deviceId, jobId, code });
    });
  }

  return {
    registry,
    policy,
    leaseManager,
    scheduler,
    jobStore,
    clipboardVault,
    approvalManager,
    perception,
    audit,

    getQuickHealth() {
      return registry.listMeta().map(m => ({
        id: m.id,
        platform: m.platform,
        transport: m.transport,
        leased: Boolean(leaseManager.getActiveLease(m.id)),
        quarantined: leaseManager.isQuarantined(m.id),
        humanOverride: leaseManager.isHumanOverride(m.id),
        queue: scheduler.getQueueStats(m.id)
      }));
    },

    async listDevices({ refresh = false } = {}) {
      const ids = registry.listIds();
      const results = await Promise.all(ids.map(async (id) => {
        const driver = registry.getDriver(id);
        const { caps, state: st, key } = await deviceSnapshot(id, { refresh, listing: true });
        assertRoute(driver, key);
        const controlMode = evaluateControlMode(caps, policy);
        return {
          id,
          platform: driver.platform,
          transport: driver.transport,
          state: computeDeviceStateLabel(id, caps, st),
          levels: summarizeLevels(caps),
          controlMode,
          controlReady: controlMode !== CONTROL_MODE.OBSERVE_ONLY
        };
      }));
      return { devices: results };
    },

    async observeDevice({ deviceId, ownerId, mode, target = null, timeoutMs = 5000 }) {
      const activeLease = leaseManager.getActiveLease(deviceId);
      if (activeLease && activeLease.ownerId !== ownerId) {
        throw new MobileError(ERROR_CODES.DEVICE_BUSY, 'Observation blocked while another owner holds control lease');
      }
      const driver = registry.getDriver(deviceId);
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), Math.min(Math.max(timeoutMs, 500), 10_000));
      try {
        const ctx = { signal: ac.signal, deadlineMs: Date.now() + timeoutMs };
        for (let attempt = 0; ; attempt++) {
          const { key, caps } = await ensureProbed(deviceId);
          try {
            const result = await perception.observe({
              driver: workerDriver(driver, key), capabilities: caps, ownerId, mode, target, ctx
            });
            assertRoute(driver, key);
            return result;
          } catch (err) {
            if (attempt || key === routeKey(driver) || ac.signal.aborted) throw err;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    },

    async submitAction({ deviceId, ownerId, idempotencyKey, gateId = null, plan }) {
      const driver = registry.getDriver(deviceId);
      const { caps, key, state: deviceState } = await deviceSnapshot(deviceId);
      assertRoute(driver, key);
      const controlMode = evaluateControlMode(caps, policy);

      const canonicalPlan = canonicalizePlan(plan, {
        platform: driver.platform,
        registry,
        controlMode: controlMode === CONTROL_MODE.OBSERVE_ONLY ? CONTROL_MODE.SUPERVISED : controlMode,
        policy
      });
      const planDigest = computePlanDigest(canonicalPlan);

      const existing = jobStore.findByIdempotency(ownerId, deviceId, idempotencyKey);
      if (existing) {
        if (existing.planDigest !== planDigest) {
          throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'idempotencyKey reused with different plan');
        }
        const denied = existing.state === JOB_STATES.FAILED && existing.reason === ERROR_CODES.APP_DENIED;
        return {
          ok: !denied,
          code: denied ? ERROR_CODES.APP_DENIED : existing.state === JOB_STATES.BLOCKED ? ERROR_CODES.GATE_REQUIRED : ERROR_CODES.OK,
          data: {
            jobId: existing.jobId,
            state: existing.state,
            gateId: existing.gateId,
            deduplicated: true
          }
        };
      }

      if (leaseManager.isQuarantined(deviceId)) {
        throw new MobileError(ERROR_CODES.RECOVERY_REQUIRED, 'Device is quarantined');
      }
      if (leaseManager.isHumanOverride(deviceId)) {
        throw new MobileError(ERROR_CODES.HUMAN_OVERRIDE, 'Device is in HUMAN_OVERRIDE state');
      }

      const evalRes = isHardDeniedApp(deviceState.foregroundApp, deviceState.foregroundActivity, driver.platform, policy)
        ? { decision: POLICY_DECISION.DENY, code: ERROR_CODES.APP_DENIED }
        : evaluateActionPolicy({ canonicalPlan, deviceState, platform: driver.platform, controlMode, policy });

      const jobId = `job_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      jobStore.createJob({
        jobId,
        ownerId,
        deviceId,
        kind: canonicalPlan.kind,
        planDigest,
        idempotencyKey,
        totalSteps: canonicalPlan.totalSteps
      });
      jobStore.recordPolicyChecked(jobId, evalRes.decision);
      pendingJobPlans.set(jobId, { deviceId, ownerId, canonicalPlan, planDigest, key });

      if (evalRes.decision === POLICY_DECISION.DENY) {
        jobStore.finishJob(jobId, JOB_STATES.FAILED, { reason: evalRes.code });
        audit.record('ACTION_DENIED', { deviceId, jobId, code: evalRes.code, kind: canonicalPlan.kind });
        return {
          ok: false,
          code: evalRes.code,
          data: { jobId, state: JOB_STATES.FAILED, reason: evalRes.code }
        };
      }

      if (evalRes.decision === POLICY_DECISION.REQUIRE_GATE) {
        if (gateId) {
          const gate = approvalManager.getGate(gateId);
          if (gate && gate.status === 'approved') {
            scheduleJobExecution({ jobId, ownerId, deviceId, canonicalPlan, approvedGate: gate });
            return { ok: true, code: ERROR_CODES.OK, data: { jobId, state: JOB_STATES.QUEUED, gateId } };
          }
        }
        const gateFrameFingerprint = await computeGateFrameFingerprint(driver, key, caps, deviceState);
        const gate = approvalManager.createGate({
          ownerId,
          deviceId,
          jobId,
          planDigest,
          // A supervised launch binds the source foreground here. The target
          // package is already bound by planDigest and checked by policy.
          expectedApp: driver.transport === 'tailscale-bridge' && canonicalPlan.kind === 'launch'
            ? deviceState.foregroundApp
            : canonicalPlan.appId || deviceState.foregroundApp || null,
          displayEpoch: deviceState.displayEpoch,
          frameFingerprint: gateFrameFingerprint,
          policyVersion: policy.version || '1.0.0',
          summary: `${deviceId}:${canonicalPlan.kind}${canonicalPlan.app ? `(${canonicalPlan.app})` : ''}`
        });
        jobStore.transition(jobId, JOB_STATES.BLOCKED, { gateId: gate.gateId, reason: ERROR_CODES.GATE_REQUIRED });
        audit.record('GATE_CREATED', { deviceId, jobId, gateId: gate.gateId, kind: canonicalPlan.kind });
        return {
          ok: true,
          code: ERROR_CODES.GATE_REQUIRED,
          data: { jobId, state: JOB_STATES.BLOCKED, gateId: gate.gateId }
        };
      }

      scheduleJobExecution({ jobId, ownerId, deviceId, canonicalPlan, approvedGate: null });
      return {
        ok: true,
        code: ERROR_CODES.OK,
        data: { jobId, state: JOB_STATES.QUEUED, gateId: null }
      };
    },

    async resolveGateAndResume({ gateId, decision, note = '' }) {
      const gate = approvalManager.resolveGate(gateId, { decision, note });
      const job = jobStore.getJob(gate.jobId);
      if (!job) {
        throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Job not found for gate ${gateId}`);
      }
      jobStore.recordGateResolved(gate.jobId, gateId, decision === 'approved', note || null);
      if (decision === 'rejected') {
        jobStore.finishJob(gate.jobId, JOB_STATES.CANCELLED, { reason: 'GATE_REJECTED' });
        return { gate, job: jobStore.getJob(gate.jobId) };
      }
      const planRec = pendingJobPlans.get(gate.jobId);
      if (!planRec) {
        jobStore.finishJob(gate.jobId, JOB_STATES.FAILED, { reason: ERROR_CODES.GATE_EXPIRED });
        throw new MobileError(ERROR_CODES.GATE_EXPIRED, 'Pending plan no longer in broker memory');
      }
      scheduleJobExecution({
        jobId: gate.jobId,
        ownerId: planRec.ownerId,
        deviceId: planRec.deviceId,
        canonicalPlan: planRec.canonicalPlan,
        approvedGate: gate
      });
      return { gate, job: jobStore.getJob(gate.jobId) };
    },

    getJobStatus({ jobId, ownerId }) {
      const job = jobStore.getJob(jobId);
      if (!job) {
        throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Unknown jobId: ${jobId}`);
      }
      if (ownerId && ownerId !== 'admin' && job.ownerId !== ownerId) {
        throw new MobileError(ERROR_CODES.APP_DENIED, 'Cannot inspect another owner job');
      }
      return {
        jobId: job.jobId,
        device: job.deviceId,
        state: job.state,
        completedSteps: job.completedSteps,
        totalSteps: job.totalSteps,
        gateId: job.gateId,
        reason: job.reason
      };
    },

    async stopJob({ jobId, ownerId }) {
      const job = jobStore.getJob(jobId);
      if (!job) {
        throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Unknown jobId: ${jobId}`);
      }
      if (ownerId && ownerId !== 'admin' && job.ownerId !== ownerId) {
        throw new MobileError(ERROR_CODES.APP_DENIED, 'Normal agents may only cancel their own jobs');
      }
      if (job.state === JOB_STATES.BLOCKED) {
        jobStore.finishJob(jobId, JOB_STATES.CANCELLED, { reason: ERROR_CODES.STOP_REQUESTED });
        return { jobId, state: JOB_STATES.CANCELLED };
      }
      const cancelledQueue = scheduler.cancelQueued(job.deviceId, jobId);
      if (cancelledQueue) {
        jobStore.finishJob(jobId, JOB_STATES.CANCELLED, { reason: ERROR_CODES.STOP_REQUESTED });
        return { jobId, state: JOB_STATES.CANCELLED };
      }
      jobStore.transition(jobId, JOB_STATES.STOPPING, { reason: ERROR_CODES.STOP_REQUESTED });
      runner.abortJob(jobId);
      try {
        await registry.getDriver(job.deviceId).stop({});
      } catch { /* best effort */ }
      return { jobId, state: JOB_STATES.STOPPING };
    },

    async emergencyStopDevice(deviceId, reason = 'Emergency stop') {
      stopEpochs.set(deviceId, (stopEpochs.get(deviceId) || 0) + 1);
      const rev = leaseManager.revokeLease(deviceId, reason);
      if (rev.previousJobId) {
        runner.abortJob(rev.previousJobId);
      }
      try {
        await registry.getDriver(deviceId).stop({});
      } catch {
        leaseManager.quarantine(deviceId, 'Driver stop unconfirmed during emergency stop');
      }
      audit.record('EMERGENCY_STOP', { deviceId, previousJobId: rev.previousJobId, reason });
      return rev;
    },

    clearDeviceOverride(deviceId) {
      leaseManager.clearHumanOverride(deviceId);
      leaseManager.clearQuarantine(deviceId);
      audit.record('OVERRIDE_CLEARED', { deviceId });
      return { deviceId, cleared: true };
    },

    async close() {
      await registry.closeAll();
    }
  };
}
