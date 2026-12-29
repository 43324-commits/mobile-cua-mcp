import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseDeviceDriver, CAPABILITY, ERROR_CODES } from '../lib/drivers/device-driver.mjs';
import { createLeaseManager } from '../lib/lease-manager.mjs';
import { createMobileBroker } from '../lib/broker.mjs';
import { JOB_STATES } from '../lib/job-store.mjs';
import { makeTestPng } from './_helpers.mjs';

class TimedDriver extends BaseDeviceDriver {
  constructor(id, platform, delayMs = 40) {
    super({ id, platform, transport: 'mock' });
    this.delayMs = delayMs;
    this.inFlight = 0;
    this.maxOverlap = 0;
    this.timeline = [];
    this.png = makeTestPng(36, 64, 'left-bright');
    this.fg = platform === 'android' ? 'com.android.settings' : 'com.apple.Preferences';
  }
  async connect() {}
  async probe() {
    return {
      l0Online: CAPABILITY.AVAILABLE,
      l0Launch: CAPABILITY.AVAILABLE,
      l0SystemInfo: CAPABILITY.AVAILABLE,
      l0ClipboardWrite: CAPABILITY.AVAILABLE,
      l1UiTree: CAPABILITY.AVAILABLE,
      l2Capture: CAPABILITY.AVAILABLE,
      l2Touch: CAPABILITY.AVAILABLE,
      guardForegroundApp: CAPABILITY.AVAILABLE,
      guardLockState: CAPABILITY.AVAILABLE,
      guardHumanInput: CAPABILITY.AVAILABLE
    };
  }
  async getState() {
    return {
      deviceId: this.id,
      platform: this.platform,
      connected: true,
      locked: false,
      foregroundApp: this.fg,
      foregroundActivity: '.Main',
      orientation: 0,
      width: 1080,
      height: 2400,
      displayEpoch: 1,
      humanTouch: false
    };
  }
  async capture() { return this.png; }
  async launch(_app, ctx) {
    this.inFlight += 1;
    this.maxOverlap = Math.max(this.maxOverlap, this.inFlight);
    const start = Date.now();
    this.timeline.push({ jobId: ctx.jobId, fencingToken: ctx.fencingToken, event: 'start', ts: start });
    await new Promise(r => setTimeout(r, this.delayMs));
    this.timeline.push({ jobId: ctx.jobId, fencingToken: ctx.fencingToken, event: 'end', ts: Date.now() });
    this.inFlight -= 1;
  }
  async subscribeHumanInput() { return () => {}; }
}

async function waitTerminal(broker, jobId, ownerId, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = broker.getJobStatus({ jobId, ownerId });
    if (['SUCCEEDED', 'FAILED', 'CANCELLED', 'NEEDS_REVIEW'].includes(st.state)) return st;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${jobId}`);
}

describe('lease & concurrency: mutex per device, dual-device parallelism, fencing & idempotency', () => {
  it('enforces monotonic fencingToken and rejects stale leases', () => {
    let now = 1000;
    const lm = createLeaseManager({ ttlMs: 5000, nowFn: () => now });
    const l1 = lm.acquireLease('redmi', 'agentA', 'job1');
    assert.equal(l1.fencingToken, 1);
    assert.throws(() => lm.acquireLease('redmi', 'agentB', 'job2'), (e) => e.code === ERROR_CODES.DEVICE_BUSY);

    lm.revokeLease('redmi', 'manual');
    assert.throws(() => lm.assertLease(l1), (e) => e.code === ERROR_CODES.LEASE_EXPIRED);

    const l2 = lm.acquireLease('redmi', 'agentB', 'job2');
    assert.ok(l2.fencingToken > l1.fencingToken);
    assert.throws(() => lm.assertLease(l1), (e) => e.code === ERROR_CODES.LEASE_EXPIRED);
    assert.doesNotThrow(() => lm.assertLease(l2));

    now += 6000;
    assert.throws(() => lm.assertLease(l2), (e) => e.code === ERROR_CODES.LEASE_EXPIRED);
  });

  it('serializes 4 concurrent clients targeting the same device with zero overlap and monotonic fencing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcua-lease-'));
    try {
      const drivers = new Map();
      const broker = createMobileBroker({
        runtimeDir: dir,
        devicesConfig: { devices: [{ id: 'redmi', platform: 'android' }] },
        driverFactory: (item) => {
          const d = new TimedDriver(item.id, item.platform, 35);
          drivers.set(item.id, d);
          return d;
        }
      });

      const submissions = await Promise.all([1, 2, 3, 4].map(i =>
        broker.submitAction({
          deviceId: 'redmi',
          ownerId: `agent_${i}`,
          idempotencyKey: `idem_same_${i}`,
          plan: { kind: 'launch', app: 'settings' }
        })
      ));

      const results = await Promise.all(submissions.map((s, idx) =>
        waitTerminal(broker, s.data.jobId, `agent_${idx + 1}`)
      ));
      for (const r of results) assert.equal(r.state, JOB_STATES.SUCCEEDED);

      const d = drivers.get('redmi');
      assert.equal(d.maxOverlap, 1, 'Same device must never have overlapping executions');
      const starts = d.timeline.filter(e => e.event === 'start').map(e => e.fencingToken);
      assert.deepEqual(starts, [1, 2, 3, 4]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs Android and iPhone in parallel across independent queues', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcua-dual-'));
    try {
      const drivers = new Map();
      const broker = createMobileBroker({
        runtimeDir: dir,
        devicesConfig: {
          devices: [
            { id: 'redmi', platform: 'android' },
            { id: 'iphone', platform: 'ios' }
          ]
        },
        driverFactory: (item) => {
          const d = new TimedDriver(item.id, item.platform, 80);
          drivers.set(item.id, d);
          return d;
        }
      });

      const [s1, s2] = await Promise.all([
        broker.submitAction({ deviceId: 'redmi', ownerId: 'a1', idempotencyKey: 'dual_1', plan: { kind: 'launch', app: 'settings' } }),
        broker.submitAction({ deviceId: 'iphone', ownerId: 'a2', idempotencyKey: 'dual_2', plan: { kind: 'launch', app: 'settings' } })
      ]);

      await Promise.all([
        waitTerminal(broker, s1.data.jobId, 'a1'),
        waitTerminal(broker, s2.data.jobId, 'a2')
      ]);

      const rStart = drivers.get('redmi').timeline.find(e => e.event === 'start').ts;
      const rEnd = drivers.get('redmi').timeline.find(e => e.event === 'end').ts;
      const iStart = drivers.get('iphone').timeline.find(e => e.event === 'start').ts;
      const iEnd = drivers.get('iphone').timeline.find(e => e.event === 'end').ts;
      assert.ok(rStart < iEnd && iStart < rEnd, 'Android and iPhone queues should overlap in time');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates identical idempotencyKey and rejects conflicting plan reuse', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcua-idem-'));
    try {
      const broker = createMobileBroker({
        runtimeDir: dir,
        devicesConfig: { devices: [{ id: 'redmi', platform: 'android' }] },
        driverFactory: (item) => new TimedDriver(item.id, item.platform, 20)
      });

      const first = await broker.submitAction({
        deviceId: 'redmi',
        ownerId: 'agent1',
        idempotencyKey: 'same_key',
        plan: { kind: 'launch', app: 'settings' }
      });
      const dup = await broker.submitAction({
        deviceId: 'redmi',
        ownerId: 'agent1',
        idempotencyKey: 'same_key',
        plan: { kind: 'launch', app: 'settings' }
      });
      assert.equal(dup.data.jobId, first.data.jobId);
      assert.equal(dup.data.deduplicated, true);

      await assert.rejects(
        () => broker.submitAction({
          deviceId: 'redmi',
          ownerId: 'agent1',
          idempotencyKey: 'same_key',
          plan: { kind: 'launch', app: 'notes' }
        }),
        (err) => err.code === ERROR_CODES.INVALID_ARGUMENT
      );
      await waitTerminal(broker, first.data.jobId, 'agent1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
