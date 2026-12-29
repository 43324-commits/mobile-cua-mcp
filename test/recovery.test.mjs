import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BaseDeviceDriver, CAPABILITY } from '../lib/drivers/device-driver.mjs';
import { JOB_STATES, createJobStore } from '../lib/job-store.mjs';
import { createMobileBroker } from '../lib/broker.mjs';
import { loadOrCreateBrokerTokens } from '../lib/transport/auth.mjs';
import { createBrokerHttpServer } from '../lib/transport/http.mjs';
import { makeTestPng } from './_helpers.mjs';

class RecoveryMockDriver extends BaseDeviceDriver {
  constructor(id, platform) {
    super({ id, platform, transport: 'mock' });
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
  async launch() {}
  async subscribeHumanInput() { return () => {}; }
}

function httpJson(port, method, path, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        ...headers,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {})
      }
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('WAL crash recovery & singleton HTTP broker integration', () => {
  it('marks uncommitted mutating steps as NEEDS_REVIEW after crash without auto-replaying', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcua-wal-'));
    try {
      const store1 = createJobStore({ runtimeDir: dir });
      store1.createJob({
        jobId: 'job_crash_mut',
        ownerId: 'a1',
        deviceId: 'redmi',
        kind: 'ui_batch',
        planDigest: 'dig1',
        idempotencyKey: 'k_mut',
        totalSteps: 2
      });
      store1.transition('job_crash_mut', JOB_STATES.RUNNING);
      store1.recordStepStarted('job_crash_mut', 0, 'tap', true);
      // Crash occurs before recordStepCommitted!

      store1.createJob({
        jobId: 'job_crash_ro',
        ownerId: 'a1',
        deviceId: 'redmi',
        kind: 'ui_batch',
        planDigest: 'dig2',
        idempotencyKey: 'k_ro',
        totalSteps: 1
      });
      store1.transition('job_crash_ro', JOB_STATES.RUNNING);
      store1.recordStepStarted('job_crash_ro', 0, 'wait', false);

      // Simulate restart
      const store2 = createJobStore({ runtimeDir: dir });
      assert.equal(store2.recovery.needsReview, 1);
      assert.equal(store2.getJob('job_crash_mut').state, JOB_STATES.NEEDS_REVIEW);
      assert.equal(store2.getJob('job_crash_mut').reason, 'RECOVERY_REQUIRED');
      assert.equal(store2.getJob('job_crash_ro').state, JOB_STATES.CANCELLED);

      const walRaw = readFileSync(store2.walPath, 'utf8');
      assert.ok(!walRaw.includes('base64') && !walRaw.includes('clipboard'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves authenticated loopback HTTP Broker and enforces role boundaries across concurrent clients', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcua-http-'));
    let srv;
    let broker;
    try {
      const tokens = loadOrCreateBrokerTokens(dir);
      broker = createMobileBroker({
        runtimeDir: dir,
        devicesConfig: {
          devices: [
            { id: 'redmi', platform: 'android' },
            { id: 'iphone', platform: 'ios' }
          ]
        },
        driverFactory: (item) => new RecoveryMockDriver(item.id, item.platform)
      });
      srv = createBrokerHttpServer({ broker, tokens, host: '127.0.0.1', port: 0 });
      const { port } = await srv.start();

      // Health endpoint public on loopback
      const health = await httpJson(port, 'GET', '/v1/health');
      assert.equal(health.status, 200);
      assert.equal(health.body.ok, true);

      // Unauthenticated MCP rejected
      const unauth = await httpJson(port, 'POST', '/v1/mcp/tools/list', {}, {});
      assert.equal(unauth.status, 401);

      // Control token gets 4 tools; perception token gets 1 tool
      const ctrlTools = await httpJson(port, 'POST', '/v1/mcp/tools/list', { 'X-Broker-Token': tokens.control });
      assert.equal(ctrlTools.body.tools.length, 4);
      const percTools = await httpJson(port, 'POST', '/v1/mcp/tools/list', { 'X-Broker-Token': tokens.perception });
      assert.equal(percTools.body.tools.length, 1);

      // 4 concurrent clients call mobile_devices + mobile_action
      const calls = await Promise.all([1, 2, 3, 4].map(i =>
        httpJson(port, 'POST', '/v1/mcp/tools/call', {
          'X-Broker-Token': tokens.control,
          'X-Owner-Id': `client_${i}`
        }, {
          name: 'mobile_action',
          arguments: {
            device: i % 2 === 0 ? 'iphone' : 'redmi',
            idempotencyKey: `http_k_${i}`,
            plan: { kind: 'launch', app: 'settings' }
          },
          requestId: `req_${i}`
        })
      ));
      for (const c of calls) {
        assert.equal(c.status, 200);
        const env = JSON.parse(c.body.content[0].text);
        assert.equal(env.ok, true);
        assert.ok(env.data.jobId.startsWith('job_'));
      }
    } finally {
      if (srv) await srv.stop();
      if (broker) await broker.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
