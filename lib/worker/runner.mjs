import { CAPABILITY, ERROR_CODES, MobileError } from '../drivers/device-driver.mjs';
import { DEFAULT_HEARTBEAT_MS } from '../lease-manager.mjs';
import { JOB_STATES } from '../job-store.mjs';
import { assertDeviceSafeForControl } from '../security/device-guard.mjs';
import { executeUiBatch } from './ui-batch.mjs';

export function createWorkerRunner({
  leaseManager,
  jobStore,
  perception,
  clipboardVault,
  policy,
  audit,
  fingerprintPolicy
}) {
  const activeAborts = new Map(); // jobId -> AbortController

  return {
    abortJob(jobId) {
      const ac = activeAborts.get(jobId);
      if (ac) {
        ac.abort();
        return true;
      }
      return false;
    },

    async runJob({ jobId, ownerId, driver, capabilities, canonicalPlan, approvedGate = null }) {
      const ac = new AbortController();
      activeAborts.set(jobId, ac);
      let lease = null;
      let hbTimer = null;
      let disposeTouch = null;

      try {
        lease = leaseManager.acquireLease(driver.id, ownerId, jobId);
        jobStore.recordLeaseAcquired(jobId, lease.leaseId, lease.fencingToken);
        jobStore.transition(jobId, JOB_STATES.RUNNING);

        const ctx = {
          deviceId: driver.id,
          ownerId,
          jobId,
          leaseId: lease.leaseId,
          fencingToken: lease.fencingToken,
          deadlineMs: Date.now() + (canonicalPlan.maxDurationMs || 30_000),
          signal: ac.signal
        };

        hbTimer = setInterval(() => {
          try {
            leaseManager.renewLease(lease.leaseId, lease.fencingToken);
          } catch {
            ac.abort();
          }
        }, DEFAULT_HEARTBEAT_MS);
        hbTimer.unref?.();

        if (capabilities?.guardHumanInput === CAPABILITY.AVAILABLE) {
          try {
            disposeTouch = await driver.subscribeHumanInput(() => {
              leaseManager.markHumanOverride(driver.id, 'Physical touchscreen input detected');
              ac.abort();
              void driver.stop(ctx);
              audit?.record('HUMAN_OVERRIDE', { deviceId: driver.id, jobId });
            }, ctx);
          } catch { /* non-fatal if supervised; AUTONOMOUS checked earlier */ }
        }

        const allowNonWhitelistedApproved = Boolean(approvedGate);
        let completedSteps = 0;

        if (canonicalPlan.kind === 'launch') {
          const st = await driver.getState(ctx);
          if (!st.connected) throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'Device offline');
          if (st.locked === true) throw new MobileError(ERROR_CODES.DEVICE_LOCKED, 'Device locked');
          if (st.locked !== false && policy.denyUnknownLockState !== false) {
            throw new MobileError(ERROR_CODES.GUARD_UNAVAILABLE, 'Lock state unverified');
          }
          leaseManager.assertLease(ctx);
          jobStore.recordStepStarted(jobId, 0, 'launch', true);
          await driver.launch(canonicalPlan.appId, ctx);
          completedSteps = 1;
          jobStore.recordStepCommitted(jobId, 0, 1);
        } else if (canonicalPlan.kind === 'clipboard_from_file') {
          const st = await driver.getState(ctx);
          assertDeviceSafeForControl(st, driver.platform, policy, { allowNonWhitelistedApproved: true });
          leaseManager.assertLease(ctx);
          jobStore.recordStepStarted(jobId, 0, 'clipboard_from_file', true);
          await clipboardVault.consumeAndWrite({
            fileRef: canonicalPlan.fileRef,
            deviceId: driver.id,
            ownerId,
            driver,
            ctx
          });
          completedSteps = 1;
          jobStore.recordStepCommitted(jobId, 0, 1);
        } else if (canonicalPlan.kind === 'ui_batch') {
          const res = await executeUiBatch({
            driver,
            capabilities,
            plan: canonicalPlan,
            policy,
            leaseManager,
            jobStore,
            perception,
            ctx,
            allowNonWhitelistedApproved,
            fingerprintPolicy
          });
          completedSteps = res.completedSteps;
        } else {
          throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Unsupported job kind: ${canonicalPlan.kind}`);
        }

        const finished = jobStore.finishJob(jobId, JOB_STATES.SUCCEEDED, { completedSteps });
        audit?.record('JOB_SUCCEEDED', { deviceId: driver.id, jobId, kind: canonicalPlan.kind, completedSteps });
        return finished;
      } catch (err) {
        const code = err?.code || ERROR_CODES.CAPABILITY_UNAVAILABLE;
        let finalState = JOB_STATES.FAILED;
        if (code === ERROR_CODES.STOP_REQUESTED || code === ERROR_CODES.HUMAN_OVERRIDE) {
          finalState = JOB_STATES.CANCELLED;
        }
        if (code === ERROR_CODES.DRIVER_TIMEOUT) {
          try {
            await driver.stop({});
          } catch {
            leaseManager.quarantine(driver.id, 'Driver timeout with unconfirmed stop');
          }
        }
        const finished = jobStore.finishJob(jobId, finalState, { reason: code });
        audit?.record('JOB_FAILED', { deviceId: driver.id, jobId, code, state: finalState });
        return finished;
      } finally {
        activeAborts.delete(jobId);
        if (hbTimer) clearInterval(hbTimer);
        if (disposeTouch) {
          try { disposeTouch(); } catch { /* ignore */ }
        }
        if (lease) {
          leaseManager.releaseLease(lease);
          jobStore.recordLeaseReleased(jobId, lease.leaseId);
        }
      }
    }
  };
}
