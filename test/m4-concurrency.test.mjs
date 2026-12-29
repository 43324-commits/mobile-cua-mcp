import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { BaseDeviceDriver, CAPABILITY, ERROR_CODES } from '../lib/drivers/device-driver.mjs';
import { createMobileBroker } from '../lib/broker.mjs';
import { createBrokerHttpServer } from '../lib/transport/http.mjs';
import { loadOrCreateBrokerTokens } from '../lib/transport/auth.mjs';
import { JOB_STATES } from '../lib/job-store.mjs';
import { makeTestPng } from './_helpers.mjs';
import {
  applyGeminiSettingsFile,
  assertLoopbackBrokerUrl,
  buildGeminiMcpConfig,
  mergeGeminiSettings
} from '../scripts/configure-gemini-cli.mjs';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class DelayedAndroidDriver extends BaseDeviceDriver {
  constructor(id = 'redmi', { delayMs = 70 } = {}) {
    super({ id, platform: 'android', transport: 'mock' });
    this.delayMs = delayMs;
    this.inFlight = 0;
    this.maxOverlap = 0;
    this.executions = [];
    this.png = makeTestPng(36, 64, 'left-bright');
    this.fg = 'com.android.settings';
    this._nextHold = null;
  }

  pauseNextAction() {
    const entered = createDeferred();
    const release = createDeferred();
    this._nextHold = { entered, release };
    return {
      entered: entered.promise,
      release: () => release.resolve()
    };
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
    const ep = this._updateDisplayEpoch(1080, 2400, 0);
    return {
      deviceId: this.id,
      platform: 'android',
      connected: true,
      locked: false,
      foregroundApp: this.fg,
      foregroundActivity: '.Settings',
      orientation: 0,
      width: 1080,
      height: 2400,
      displayEpoch: ep,
      humanTouch: false
    };
  }

  async capture() {
    return this.png;
  }

  async getUiTree() {
    return [{
      ref: 'n1',
      text: 'WLAN',
      contentDesc: 'Network',
      resourceId: 'android:id/title',
      className: 'TextView',
      clickable: true,
      enabled: true,
      bounds: { left: 100, top: 400, right: 600, bottom: 520 }
    }];
  }

  async _recordAction(op, ctx) {
    this.inFlight += 1;
    this.maxOverlap = Math.max(this.maxOverlap, this.inFlight);
    const startedAt = performance.now();
    const hold = this._nextHold;
    this._nextHold = null;
    try {
      if (hold) {
        hold.entered.resolve({
          op,
          ownerId: ctx?.ownerId,
          jobId: ctx?.jobId,
          leaseId: ctx?.leaseId,
          fencingToken: ctx?.fencingToken
        });
        await hold.release.promise;
      } else {
        await new Promise((r) => setTimeout(r, this.delayMs));
      }
      const finishedAt = performance.now();
      this.executions.push({
        op,
        ownerId: ctx?.ownerId || null,
        jobId: ctx?.jobId || null,
        leaseId: ctx?.leaseId || null,
        fencingToken: ctx?.fencingToken ?? null,
        startedAt,
        finishedAt
      });
    } finally {
      this.inFlight -= 1;
    }
  }

  async launch(_appId, ctx) {
    await this._recordAction('launch', ctx);
  }

  async tap(_point, _holdMs, ctx) {
    await this._recordAction('tap', ctx);
  }

  async subscribeHumanInput() {
    return () => {};
  }
}

function httpJsonRequest(baseUrl, path, { method = 'POST', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = String(payload.length);
    }
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: reqHeaders,
      timeout: 10_000
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : {} });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`HTTP timeout on ${method} ${path}`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function callMcpToolHttp({ baseUrl, token, role, ownerId, name, args = {}, requestId = 'req_m4' }) {
  const resp = await httpJsonRequest(baseUrl, '/v1/mcp/tools/call', {
    method: 'POST',
    headers: {
      'X-Broker-Token': token,
      'X-Owner-Id': ownerId,
      'X-Mcp-Role': role
    },
    body: { name, arguments: args, requestId }
  });
  const envelope = resp.body?.content?.[0]?.text ? JSON.parse(resp.body.content[0].text) : null;
  return { httpStatus: resp.status, mcp: resp.body, envelope };
}

async function waitJobTerminalHttp({ baseUrl, token, ownerId, jobId, timeoutMs = 5000 }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await callMcpToolHttp({
      baseUrl,
      token,
      role: 'control',
      ownerId,
      name: 'mobile_status',
      args: { jobId },
      requestId: `status_${jobId}`
    });
    assert.equal(res.httpStatus, 200);
    assert.equal(res.envelope.ok, true);
    const state = res.envelope.data.state;
    if ([JOB_STATES.SUCCEEDED, JOB_STATES.FAILED, JOB_STATES.CANCELLED, JOB_STATES.NEEDS_REVIEW].includes(state)) {
      return res.envelope.data;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

async function createTestBrokerHarness({ delayMs = 70 } = {}) {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'mcua-m4-conc-'));
  let driver = null;
  const broker = createMobileBroker({
    runtimeDir,
    devicesConfig: {
      broker: { host: '127.0.0.1', port: 0 },
      devices: [{ id: 'redmi', platform: 'android', transport: 'mock' }]
    },
    driverFactory: (item) => {
      driver = new DelayedAndroidDriver(item.id, { delayMs });
      return driver;
    },
    fingerprintPolicy: { settleMs: 0, hammingThreshold: 4, maxNoChange: 3 }
  });
  const tokens = loadOrCreateBrokerTokens(runtimeDir);
  const httpServer = createBrokerHttpServer({ broker, tokens, host: '127.0.0.1', port: 0 });
  const addr = await httpServer.start();
  const baseUrl = `http://${addr.host}:${addr.port}`;

  return {
    runtimeDir,
    broker,
    tokens,
    baseUrl,
    getDriver: () => driver,
    async cleanup() {
      await httpServer.stop();
      await broker.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  };
}

describe('Phase M4.3: multi-client concurrency, lease fencing, anti-peeking & Gemini CLI config', () => {
  it('1. serializes concurrent mobile_action from gemini and codex with zero overlap and strictly monotonic fencingToken', async () => {
    const harness = await createTestBrokerHarness({ delayMs: 75 });
    try {
      const [geminiSub, codexSub] = await Promise.all([
        callMcpToolHttp({
          baseUrl: harness.baseUrl,
          token: harness.tokens.control,
          role: 'control',
          ownerId: 'gemini',
          name: 'mobile_action',
          args: {
            device: 'redmi',
            idempotencyKey: 'm4_gemini_tap_01',
            plan: {
              kind: 'ui_batch',
              steps: [{ op: 'tap', point: { x: 0.5, y: 0.5 }, expect: 'none' }]
            }
          },
          requestId: 'req_gemini_tap'
        }),
        callMcpToolHttp({
          baseUrl: harness.baseUrl,
          token: harness.tokens.control,
          role: 'control',
          ownerId: 'codex',
          name: 'mobile_action',
          args: {
            device: 'redmi',
            idempotencyKey: 'm4_codex_launch_01',
            plan: { kind: 'launch', app: 'settings' }
          },
          requestId: 'req_codex_launch'
        })
      ]);

      assert.equal(geminiSub.httpStatus, 200);
      assert.equal(codexSub.httpStatus, 200);
      assert.equal(geminiSub.envelope.ok, true);
      assert.equal(codexSub.envelope.ok, true);

      const [geminiDone, codexDone] = await Promise.all([
        waitJobTerminalHttp({
          baseUrl: harness.baseUrl,
          token: harness.tokens.control,
          ownerId: 'gemini',
          jobId: geminiSub.envelope.data.jobId
        }),
        waitJobTerminalHttp({
          baseUrl: harness.baseUrl,
          token: harness.tokens.control,
          ownerId: 'codex',
          jobId: codexSub.envelope.data.jobId
        })
      ]);

      assert.equal(geminiDone.state, JOB_STATES.SUCCEEDED);
      assert.equal(codexDone.state, JOB_STATES.SUCCEEDED);

      const drv = harness.getDriver();
      assert.equal(drv.maxOverlap, 1, 'Driver must never execute overlapping actions on redmi');
      assert.equal(drv.executions.length, 2, 'Both tap and launch actions must execute');

      const [first, second] = drv.executions;
      assert.ok(first.leaseId && second.leaseId, 'Both executions must carry leaseId');
      assert.notEqual(first.leaseId, second.leaseId, 'Each queued job must acquire a distinct leaseId');
      assert.ok(first.finishedAt > first.startedAt);
      assert.ok(second.finishedAt > second.startedAt);
      assert.ok(
        first.finishedAt <= second.startedAt,
        `Execution windows overlapped: first finished at ${first.finishedAt}, second started at ${second.startedAt}`
      );
      assert.ok(
        Number.isInteger(first.fencingToken) && Number.isInteger(second.fencingToken),
        'fencingToken must be an integer'
      );
      assert.ok(
        second.fencingToken > first.fencingToken,
        `Expected strictly increasing fencingToken, got t1=${first.fencingToken}, t2=${second.fencingToken}`
      );
      assert.deepEqual(new Set([first.ownerId, second.ownerId]), new Set(['gemini', 'codex']));
      assert.deepEqual(new Set([first.op, second.op]), new Set(['tap', 'launch']));
    } finally {
      await harness.cleanup();
    }
  });

  it('2. blocks cross-client mobile_observe with DEVICE_BUSY during active control lease and allows observe after release', async () => {
    const harness = await createTestBrokerHarness({ delayMs: 40 });
    try {
      // Trigger initial probe so driver instance exists, then arm deterministic action pause
      const listRes = await callMcpToolHttp({
        baseUrl: harness.baseUrl,
        token: harness.tokens.control,
        role: 'control',
        ownerId: 'codex',
        name: 'mobile_devices',
        args: { refresh: true },
        requestId: 'req_probe'
      });
      assert.equal(listRes.envelope.ok, true);

      const drv = harness.getDriver();
      const gate = drv.pauseNextAction();

      const codexSub = await callMcpToolHttp({
        baseUrl: harness.baseUrl,
        token: harness.tokens.control,
        role: 'control',
        ownerId: 'codex',
        name: 'mobile_action',
        args: {
          device: 'redmi',
          idempotencyKey: 'm4_codex_hold_01',
          plan: { kind: 'launch', app: 'settings' }
        },
        requestId: 'req_codex_hold'
      });
      assert.equal(codexSub.envelope.ok, true);

      // Wait until codex has definitely acquired the control lease and entered driver execution
      const enteredMeta = await gate.entered;
      assert.equal(enteredMeta.ownerId, 'codex');
      assert.ok(enteredMeta.leaseId);

      // Another client (gemini-perception) must be blocked from peeking while codex holds the lease
      const blockedObs = await callMcpToolHttp({
        baseUrl: harness.baseUrl,
        token: harness.tokens.perception,
        role: 'perception',
        ownerId: 'gemini-perception',
        name: 'mobile_observe',
        args: { device: 'redmi', mode: 'digest' },
        requestId: 'req_peek_blocked'
      });
      assert.equal(blockedObs.httpStatus, 200);
      assert.equal(blockedObs.mcp.isError, true);
      assert.equal(blockedObs.envelope.ok, false);
      assert.equal(blockedObs.envelope.code, ERROR_CODES.DEVICE_BUSY);

      // Release codex action and wait until lease is released
      gate.release();
      const codexDone = await waitJobTerminalHttp({
        baseUrl: harness.baseUrl,
        token: harness.tokens.control,
        ownerId: 'codex',
        jobId: codexSub.envelope.data.jobId
      });
      assert.equal(codexDone.state, JOB_STATES.SUCCEEDED);
      assert.equal(harness.broker.leaseManager.getActiveLease('redmi'), null);

      // After lease release, gemini-perception can observe normally
      const allowedObs = await callMcpToolHttp({
        baseUrl: harness.baseUrl,
        token: harness.tokens.perception,
        role: 'perception',
        ownerId: 'gemini-perception',
        name: 'mobile_observe',
        args: { device: 'redmi', mode: 'digest' },
        requestId: 'req_obs_after_release'
      });
      assert.equal(allowedObs.httpStatus, 200);
      assert.equal(allowedObs.mcp.isError, false);
      assert.equal(allowedObs.envelope.ok, true);
      assert.equal(allowedObs.envelope.code, ERROR_CODES.OK);
      assert.ok(allowedObs.envelope.data.frameRef.startsWith('frm_'));
      assert.equal(allowedObs.envelope.data.foregroundApp, 'com.android.settings');
      assert.ok(!JSON.stringify(allowedObs.envelope).includes('base64'));
    } finally {
      await harness.cleanup();
    }
  });

  it('3. preserves dual-role taint isolation over HTTP regardless of spoofed role headers', async () => {
    const harness = await createTestBrokerHarness({ delayMs: 20 });
    try {
      // Verify control token tool list excludes mobile_observe
      const ctrlList = await httpJsonRequest(harness.baseUrl, '/v1/mcp/tools/list', {
        method: 'POST',
        headers: {
          'X-Broker-Token': harness.tokens.control,
          'X-Owner-Id': 'gemini',
          'X-Mcp-Role': 'all'
        },
        body: {}
      });
      assert.equal(ctrlList.status, 200);
      assert.deepEqual(
        ctrlList.body.tools.map((t) => t.name),
        ['mobile_devices', 'mobile_action', 'mobile_status', 'mobile_stop']
      );

      // gemini (control token) calling mobile_observe must be denied (even if trying to spoof X-Mcp-Role)
      const ctrlObs = await callMcpToolHttp({
        baseUrl: harness.baseUrl,
        token: harness.tokens.control,
        role: 'perception',
        ownerId: 'gemini',
        name: 'mobile_observe',
        args: { device: 'redmi', mode: 'digest' },
        requestId: 'req_ctrl_obs_denied'
      });
      assert.equal(ctrlObs.httpStatus, 200);
      assert.equal(ctrlObs.mcp.isError, true);
      assert.equal(ctrlObs.envelope.ok, false);
      assert.equal(ctrlObs.envelope.code, ERROR_CODES.APP_DENIED);

      // Verify perception token tool list exposes only mobile_observe
      const percList = await httpJsonRequest(harness.baseUrl, '/v1/mcp/tools/list', {
        method: 'POST',
        headers: {
          'X-Broker-Token': harness.tokens.perception,
          'X-Owner-Id': 'gemini-perception',
          'X-Mcp-Role': 'all'
        },
        body: {}
      });
      assert.equal(percList.status, 200);
      assert.deepEqual(percList.body.tools.map((t) => t.name), ['mobile_observe']);

      // gemini-perception (perception token) calling mobile_action must be denied (even if spoofing X-Mcp-Role)
      const percAct = await callMcpToolHttp({
        baseUrl: harness.baseUrl,
        token: harness.tokens.perception,
        role: 'control',
        ownerId: 'gemini-perception',
        name: 'mobile_action',
        args: {
          device: 'redmi',
          idempotencyKey: 'm4_perc_forbidden',
          plan: { kind: 'launch', app: 'settings' }
        },
        requestId: 'req_perc_act_denied'
      });
      assert.equal(percAct.httpStatus, 200);
      assert.equal(percAct.mcp.isError, true);
      assert.equal(percAct.envelope.ok, false);
      assert.equal(percAct.envelope.code, ERROR_CODES.APP_DENIED);

      // Missing/invalid token must be rejected at HTTP auth layer
      const unauth = await httpJsonRequest(harness.baseUrl, '/v1/mcp/tools/call', {
        method: 'POST',
        headers: { 'X-Broker-Token': 'invalid-token', 'X-Owner-Id': 'attacker' },
        body: { name: 'mobile_devices', arguments: {} }
      });
      assert.equal(unauth.status, 401);
      assert.equal(unauth.body.code, 'UNAUTHORIZED');
    } finally {
      await harness.cleanup();
    }
  });

  it('4. merges Gemini CLI settings losslessly, enforces loopback broker URL, and writes timestamped backup on apply', () => {
    const fakeRoot = join(tmpdir(), 'workspace', 'mobile-cua-mcp');
    const fakeNode = join(tmpdir(), 'tools', 'node');
    const mcpConfig = buildGeminiMcpConfig({
      nodePath: fakeNode,
      rootDir: fakeRoot,
      brokerUrl: 'http://127.0.0.1:19860'
    });

    const existing = {
      security: {
        auth: {
          selectedType: 'gemini-api-key'
        }
      },
      theme: 'Default',
      mcpServers: {
        existing_custom: {
          command: 'npx',
          args: ['-y', 'example-server']
        }
      }
    };
    const existingSnapshot = JSON.stringify(existing);

    const merged = mergeGeminiSettings(existing, mcpConfig);

    // Input must not be mutated
    assert.equal(JSON.stringify(existing), existingSnapshot);

    // Existing keys & unrelated MCP servers preserved
    assert.deepEqual(merged.security, { auth: { selectedType: 'gemini-api-key' } });
    assert.equal(merged.theme, 'Default');
    assert.deepEqual(merged.mcpServers.existing_custom, existing.mcpServers.existing_custom);

    // mobile_control and mobile_perception injected with exact dual-role arguments
    const expectedStdio = join(fakeRoot, 'bin', 'mcp-stdio.mjs');
    assert.equal(merged.mcpServers.mobile_control.command, fakeNode);
    assert.deepEqual(merged.mcpServers.mobile_control.args, [
      expectedStdio,
      '--role=control',
      '--broker=http://127.0.0.1:19860',
      '--owner=gemini'
    ]);
    assert.equal(merged.mcpServers.mobile_perception.command, fakeNode);
    assert.deepEqual(merged.mcpServers.mobile_perception.args, [
      expectedStdio,
      '--role=perception',
      '--broker=http://127.0.0.1:19860',
      '--owner=gemini-perception'
    ]);

    // Loopback URL enforcement
    assert.equal(assertLoopbackBrokerUrl('http://localhost:19860/'), 'http://localhost:19860');
    assert.equal(assertLoopbackBrokerUrl('http://[::1]:19860'), 'http://[::1]:19860');
    assert.throws(() => assertLoopbackBrokerUrl('http://100.64.0.1:19860'), /loopback/i);
    assert.throws(() => assertLoopbackBrokerUrl('http://192.168.1.50:19860'), /loopback/i);
    assert.throws(() => assertLoopbackBrokerUrl('https://127.0.0.1:19860'), /http:\/\//i);

    // Verify dry-run and apply with backup in an isolated temp directory (never touches real ~/.gemini/settings.json)
    const tempDir = mkdtempSync(join(tmpdir(), 'mcua-gemini-cfg-'));
    try {
      const targetSettings = join(tempDir, 'settings.json');
      const originalRaw = `${JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }, null, 2)}\n`;
      writeFileSync(targetSettings, originalRaw, 'utf8');

      // Dry-run leaves disk untouched
      const dryRes = applyGeminiSettingsFile({
        settingsPath: targetSettings,
        mcpConfig,
        apply: false
      });
      assert.equal(dryRes.applied, false);
      assert.equal(dryRes.backupPath, null);
      assert.equal(readFileSync(targetSettings, 'utf8'), originalRaw);

      // Apply creates timestamped .bak backup and writes merged JSON
      const fixedNow = new Date('2026-12-26T21:15:30Z');
      const applyRes = applyGeminiSettingsFile({
        settingsPath: targetSettings,
        mcpConfig,
        apply: true,
        now: fixedNow
      });
      assert.equal(applyRes.applied, true);
      assert.ok(applyRes.backupPath && applyRes.backupPath.endsWith('.20261226T211530Z.bak'));
      assert.equal(existsSync(applyRes.backupPath), true);
      assert.equal(readFileSync(applyRes.backupPath, 'utf8'), originalRaw);

      const written = JSON.parse(readFileSync(targetSettings, 'utf8'));
      assert.deepEqual(written.security, { auth: { selectedType: 'gemini-api-key' } });
      assert.equal(written.mcpServers.mobile_control.args.includes('--owner=gemini'), true);
      assert.equal(written.mcpServers.mobile_perception.args.includes('--owner=gemini-perception'), true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
