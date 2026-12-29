import { CAPABILITY, ERROR_CODES, MobileError } from '../drivers/device-driver.mjs';
import { assertDeviceSafeForControl } from '../security/device-guard.mjs';
import { FINGERPRINT_POLICY, createPageFingerprint, hasPageChanged } from './fingerprint.mjs';

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new MobileError(ERROR_CODES.STOP_REQUESTED, 'Aborted during wait'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new MobileError(ERROR_CODES.STOP_REQUESTED, 'Aborted during wait'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function captureFingerprint(driver, capabilities, ctx) {
  const st = await driver.getState(ctx);
  let png = null;
  if (capabilities?.l2Capture === CAPABILITY.AVAILABLE) {
    try { png = await driver.capture(ctx); } catch { png = null; }
  }
  const fp = createPageFingerprint({
    foregroundApp: st.foregroundApp,
    orientation: st.orientation,
    pngBuf: png,
    uiNodes: null
  });
  png = null;
  return { state: st, fingerprint: fp };
}

export async function executeUiBatch({
  driver,
  capabilities,
  plan,
  policy,
  leaseManager,
  jobStore,
  perception,
  ctx,
  allowNonWhitelistedApproved = false,
  fingerprintPolicy = FINGERPRINT_POLICY
}) {
  const deadline = Date.now() + (plan.maxDurationMs || 30_000);
  let completedSteps = 0;
  let noChangeCount = 0;

  if (plan.frameRef && perception) {
    const initialState = await driver.getState(ctx);
    perception.getFrame(plan.frameRef, {
      deviceId: driver.id,
      ownerId: ctx.ownerId,
      displayEpoch: initialState.displayEpoch
    });
  }

  for (let i = 0; i < plan.steps.length; i++) {
    if (ctx.signal?.aborted) {
      throw new MobileError(ERROR_CODES.STOP_REQUESTED, 'Batch aborted');
    }
    if (Date.now() > deadline) {
      throw new MobileError(ERROR_CODES.DRIVER_TIMEOUT, 'ui_batch maxDurationMs exceeded');
    }

    leaseManager.assertLease(ctx);
    const step = plan.steps[i];
    const isMutating = step.op === 'tap' || step.op === 'long_press' || step.op === 'drag' || step.op === 'tap_selector';

    const preState = await driver.getState(ctx);
    assertDeviceSafeForControl(preState, driver.platform, policy, { allowNonWhitelistedApproved });
    if (plan.appId && preState.foregroundApp && preState.foregroundApp !== plan.appId) {
      throw new MobileError(ERROR_CODES.STALE_FRAME, `Foreground app drifted from ${plan.appId} to ${preState.foregroundApp}`);
    }

    let beforeFp = null;
    if (isMutating && step.expect === 'page_changed') {
      const snap = await captureFingerprint(driver, capabilities, ctx);
      beforeFp = snap.fingerprint;
    }

    jobStore.recordStepStarted(ctx.jobId, i, step.op, isMutating);

    if (step.op === 'wait') {
      await delay(step.ms, ctx.signal);
    } else if (step.op === 'assert_app') {
      if (preState.foregroundApp !== step.appId) {
        throw new MobileError(ERROR_CODES.TARGET_UNRESOLVED, `Expected app ${step.appId}, got ${preState.foregroundApp}`);
      }
    } else if (step.op === 'assert_anchor' || step.op === 'wait_for') {
      const res = await perception.observe({
        driver,
        capabilities,
        ownerId: ctx.ownerId,
        mode: 'assert',
        target: { label: step.label, resourceId: step.resourceId },
        ctx
      });
      if (!res.found) {
        throw new MobileError(ERROR_CODES.TARGET_UNRESOLVED, `Anchor not found: ${step.label || step.resourceId}`);
      }
    } else if (step.op === 'tap_selector') {
      const res = await perception.observe({
        driver,
        capabilities,
        ownerId: ctx.ownerId,
        mode: 'locate',
        target: { label: step.label, resourceId: step.resourceId },
        ctx
      });
      if (!res.found || !res.point) {
        throw new MobileError(ERROR_CODES.TARGET_UNRESOLVED, `Selector not found: ${step.label || step.resourceId}`);
      }
      leaseManager.assertLease(ctx);
      await driver.tap(res.point, 60, ctx);
    } else if (step.op === 'tap') {
      leaseManager.assertLease(ctx);
      await driver.tap(step.point, step.holdMs || 60, ctx);
    } else if (step.op === 'long_press') {
      leaseManager.assertLease(ctx);
      await driver.tap(step.point, step.holdMs || 500, ctx);
    } else if (step.op === 'drag') {
      leaseManager.assertLease(ctx);
      await driver.drag(step.from, step.to, step.durationMs || 350, ctx);
    }

    completedSteps = i + 1;
    jobStore.recordStepCommitted(ctx.jobId, i, completedSteps);

    if (isMutating) {
      if (fingerprintPolicy.settleMs > 0) {
        await delay(Math.min(fingerprintPolicy.settleMs, Math.max(0, deadline - Date.now())), ctx.signal);
      }
      const post = await captureFingerprint(driver, capabilities, ctx);
      // Post-step hard blacklist/lock guard (catches redirects into payment/permission screens)
      assertDeviceSafeForControl(post.state, driver.platform, policy, { allowNonWhitelistedApproved });

      if (step.expect === 'page_changed' && beforeFp) {
        const changed = hasPageChanged(beforeFp, post.fingerprint, fingerprintPolicy.hammingThreshold);
        if (!changed) {
          noChangeCount += 1;
          if (noChangeCount >= (fingerprintPolicy.maxNoChange || 3)) {
            throw new MobileError(ERROR_CODES.UI_STALLED, '3 consecutive expected-change steps produced no UI change');
          }
        } else {
          noChangeCount = 0;
        }
      }
    }
  }

  return { completedSteps, totalSteps: plan.steps.length };
}
