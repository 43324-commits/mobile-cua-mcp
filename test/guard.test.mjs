import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseDeviceDriver, CAPABILITY, CONTROL_MODE, ERROR_CODES } from '../lib/drivers/device-driver.mjs';
import { evaluateControlMode } from '../lib/security/device-guard.mjs';
import { createMobileBroker } from '../lib/broker.mjs';
import { JOB_STATES } from '../lib/job-store.mjs';
import { makeTestPng } from './_helpers.mjs';

class GuardMockDriver extends BaseDeviceDriver {
  constructor(id, platform, opts = {}) {
    super({ id, platform, transport: 'mock' });
    this.locked = opts.locked ?? false;
    this.fg = opts.fg ?? (platform === 'android' ? 'com.android.settings' : 'com.apple.Preferences');
    this.activity = opts.activity ?? '.Main';
    this.hasHumanGuard = opts.hasHumanGuard ?? true;
    this.hasFgGuard = opts.hasFgGuard ?? true;
    this.png = makeTestPng(36, 64, 'left-bright');
    this.tapCount = 0;
    this.touchCb = null;
    this.triggerTouchOnTap = opts.triggerTouchOnTap ?? 0;
  }
  async connect() {}
  async probe() {
    return {
      l0Online: CAPABILITY.AVAILABLE,
      l0Launch: CAPABILITY.AVAILABLE,
      l0SystemInfo: CAPABILITY.AVAILABLE,
      l0ClipboardWrite: CAPABILITY.AVAILABLE,
      l1UiTree: CAPABILITY.UNVERIFIED,
      l2Capture: CAPABILITY.AVAILABLE,
      l2Touch: CAPABILITY.AVAILABLE,
      guardForegroundApp: this.hasFgGuard ? CAPABILITY.AVAILABLE : CAPABILITY.UNVERIFIED,
      guardLockState: CAPABILITY.AVAILABLE,
      guardHumanInput: this.hasHumanGuard ? CAPABILITY.AVAILABLE : CAPABILITY.UNVERIFIED
    };
  }
  async getState() {
    return {
      deviceId: this.id,
      platform: this.platform,
      connected: true,
      locked: this.locked,
      foregroundApp: this.fg,
      foregroundActivity: this.activity,
      orientation: 0,
      width: 1080,
      height: 2400,
      displayEpoch: 1,
      humanTouch: false
    };
  }
  async capture() { return this.png; }
  async launch() {}
  async tap() {
    this.tapCount += 1;
    if (this.triggerTouchOnTap && this.tapCount === this.triggerTouchOnTap && this.touchCb) {
      this.touchCb({ deviceId: this.id, source: 'hardware_touch' });
    }
  }
  async subscribeHumanInput(cb) {
    this.touchCb = cb;
    return () => { this.touchCb = null; };
  }
}

async function waitTerminal(broker, jobId, ownerId) {
  for (let i = 0; i < 150; i++) {
    const st = broker.getJobStatus({ jobId, ownerId });
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'NEEDS_REVIEW'].includes(st.state)) return st;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error(`Timeout waiting for ${jobId}`);
}

describe('security guards: blacklist, lock, 3-tier mode, human override, and 3-step UI_STALLED', () => {
  it('classifies OBSERVE_ONLY, SUPERVISED, and AUTONOMOUS accurately', () => {
    const base = { l0Online: CAPABILITY.AVAILABLE, guardLockState: CAPABILITY.AVAILABLE, guardForegroundApp: CAPABILITY.AVAILABLE, guardHumanInput: CAPABILITY.AVAILABLE };
    assert.equal(evaluateControlMode(base), CONTROL_MODE.AUTONOMOUS);
    assert.equal(evaluateControlMode({ ...base, guardHumanInput: CAPABILITY.UNVERIFIED }), CONTROL_MODE.SUPERVISED);
    assert.equal(evaluateControlMode({ ...base, guardForegroundApp: CAPABILITY.UNVERIFIED }), CONTROL_MODE.OBSERVE_ONLY);
    assert.equal(evaluateControlMode({ ...base, guardLockState: CAPABILITY.UNVERIFIED }), CONTROL_MODE.OBSERVE_ONLY);
  });

  it('hard-denies financial/payment/password apps and rejects locked devices', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcua-guard-'));
    try {
      let drv;
      const broker = createMobileBroker({
        runtimeDir: dir,
        devicesConfig: { devices: [{ id: 'redmi', platform: 'android' }] },
        driverFactory: (item) => { drv = new GuardMockDriver(item.id, item.platform); return drv; }
      });

      // Hard-denied app launch
      const payRes = await broker.submitAction({
        deviceId: 'redmi',
        ownerId: 'a1',
        idempotencyKey: 'deny_alipay',
        plan: { kind: 'launch', app: 'com.eg.android.AlipayGphone' }
      });
      assert.equal(payRes.ok, false);
      assert.equal(payRes.code, ERROR_CODES.APP_DENIED);

      // Sensitive activity foreground
      drv.fg = 'com.tencent.mm';
      drv.activity = '.plugin.wallet.PayUI';
      const sensRes = await broker.submitAction({
        deviceId: 'redmi',
        ownerId: 'a1',
        idempotencyKey: 'deny_payui',
        plan: { kind: 'ui_batch', steps: [{ op: 'tap', point: { x: 0.5, y: 0.5 } }] }
      });
      assert.equal(sensRes.ok, false);
      assert.equal(sensRes.code, ERROR_CODES.APP_DENIED);

      // Locked device fast-fail
      drv.fg = 'com.android.settings';
      drv.activity = '.Main';
      drv.locked = true;
      const lockRes = await broker.submitAction({
        deviceId: 'redmi',
        ownerId: 'a1',
        idempotencyKey: 'deny_locked',
        plan: { kind: 'launch', app: 'settings' }
      });
      assert.equal(lockRes.ok, false);
      assert.equal(lockRes.code, ERROR_CODES.DEVICE_LOCKED);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gates SUPERVISED devices (e.g. iOS without touch guard) and blocks OBSERVE_ONLY devices', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcua-mode-'));
    try {
      const broker = createMobileBroker({
        runtimeDir: dir,
        devicesConfig: {
          devices: [
            { id: 'iphone_sup', platform: 'ios' },
            { id: 'iphone_obs', platform: 'ios' }
          ]
        },
        driverFactory: (item) => new GuardMockDriver(item.id, item.platform, {
          hasHumanGuard: false,
          hasFgGuard: item.id === 'iphone_sup'
        })
      });

      const supRes = await broker.submitAction({
        deviceId: 'iphone_sup',
        ownerId: 'a1',
        idempotencyKey: 'sup_1',
        plan: { kind: 'launch', app: 'settings' }
      });
      assert.equal(supRes.code, ERROR_CODES.GATE_REQUIRED);
      assert.equal(supRes.data.state, JOB_STATES.BLOCKED);

      const obsRes = await broker.submitAction({
        deviceId: 'iphone_obs',
        ownerId: 'a1',
        idempotencyKey: 'obs_1',
        plan: { kind: 'launch', app: 'settings' }
      });
      assert.equal(obsRes.ok, false);
      assert.equal(obsRes.code, ERROR_CODES.GUARD_UNAVAILABLE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('triggers UI_STALLED after 3 consecutive expected-change steps with unchanged screen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcua-stall-'));
    try {
      let drv;
      const broker = createMobileBroker({
        runtimeDir: dir,
        devicesConfig: { devices: [{ id: 'redmi', platform: 'android' }] },
        driverFactory: (item) => { drv = new GuardMockDriver(item.id, item.platform); return drv; },
        fingerprintPolicy: { settleMs: 0, hammingThreshold: 4, maxNoChange: 3 }
      });

      const res = await broker.submitAction({
        deviceId: 'redmi',
        ownerId: 'a1',
        idempotencyKey: 'stall_1',
        plan: {
          kind: 'ui_batch',
          steps: [
            { op: 'tap', point: { x: 0.5, y: 0.5 }, expect: 'page_changed' },
            { op: 'wait', ms: 50 },
            { op: 'tap', point: { x: 0.5, y: 0.5 }, expect: 'page_changed' },
            { op: 'tap', point: { x: 0.5, y: 0.5 }, expect: 'page_changed' },
            { op: 'tap', point: { x: 0.5, y: 0.5 }, expect: 'page_changed' }
          ]
        }
      });
      const st = await waitTerminal(broker, res.data.jobId, 'a1');
      assert.equal(st.state, JOB_STATES.FAILED);
      assert.equal(st.reason, ERROR_CODES.UI_STALLED);
      assert.equal(drv.tapCount, 3, '4th tap must never fire after 3rd no-change stall');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts remaining steps immediately on physical human touch override', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcua-touch-'));
    try {
      let drv;
      const broker = createMobileBroker({
        runtimeDir: dir,
        devicesConfig: { devices: [{ id: 'redmi', platform: 'android' }] },
        driverFactory: (item) => {
          drv = new GuardMockDriver(item.id, item.platform, { triggerTouchOnTap: 1 });
          return drv;
        },
        fingerprintPolicy: { settleMs: 10, hammingThreshold: 4, maxNoChange: 3 }
      });

      const res = await broker.submitAction({
        deviceId: 'redmi',
        ownerId: 'a1',
        idempotencyKey: 'touch_1',
        plan: {
          kind: 'ui_batch',
          steps: [
            { op: 'tap', point: { x: 0.5, y: 0.5 } },
            { op: 'tap', point: { x: 0.5, y: 0.6 } },
            { op: 'tap', point: { x: 0.5, y: 0.7 } }
          ]
        }
      });
      const st = await waitTerminal(broker, res.data.jobId, 'a1');
      assert.equal(st.state, JOB_STATES.CANCELLED);
      assert.equal(drv.tapCount, 1, 'Subsequent taps must abort immediately on human touch');
      assert.equal(broker.leaseManager.isHumanOverride('redmi'), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
