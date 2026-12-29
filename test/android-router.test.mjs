import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AndroidBridgeDriver, isAllowedTailscaleOrLoopbackHost } from '../lib/drivers/android-bridge.mjs';
import { AndroidAutoRouterDriver } from '../lib/drivers/android-router.mjs';
import { AndroidAdbDriver } from '../lib/drivers/android-adb.mjs';
import { BaseDeviceDriver, CAPABILITY, ERROR_CODES, MobileError, createDefaultCapabilities } from '../lib/drivers/device-driver.mjs';
import { createMobileBroker } from '../lib/broker.mjs';
import { createDeviceRegistry } from '../lib/registry.mjs';
import { createMcpToolDispatcher } from '../lib/mcp/tools.mjs';
import { loadOrCreateBrokerTokens } from '../lib/transport/auth.mjs';
import { evaluateControlMode } from '../lib/security/device-guard.mjs';
import { makeTestPng } from './_helpers.mjs';

const { AVAILABLE, UNAVAILABLE, UNVERIFIED } = CAPABILITY;
const { DEVICE_OFFLINE, INVALID_ARGUMENT, GUARD_UNAVAILABLE, CAPABILITY_UNAVAILABLE } = ERROR_CODES;
const secret = () => randomBytes(24).toString('hex');
const point = { x: 0.5, y: 1 };
const plan = { kind: 'ui_batch', steps: [{ op: 'tap', point }] };
const android = { id: 'redmi', platform: 'android' };

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mcua-android-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function phone(t, prefix = '/v1', token = secret()) {
  const mock = {
    state: {
      packageName: 'com.android.settings', activityName: '.Main', isLocked: false,
      width: 36, height: 64, orientation: 0,
      capabilities: { l0Launch: true, l2Touch: true, l0ClipboardWrite: false, guardHumanInput: true }
    },
    png: makeTestPng(), tree: { nodes: [
      { text: 'Anchor', clickable: true, bounds: { left: 2, top: 4, right: 34, bottom: 60 } }
    ] },
    paths: [], writes: [], authFailures: 0
  };
  const server = createServer(async (req, res) => {
    mock.paths.push(req.url);
    if (req.headers.authorization !== 'Bearer ' + token) {
      mock.authFailures++;
      res.writeHead(401).end();
      return;
    }
    if (req.url === mock.hang) {
      mock.started();
      return;
    }
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (req.url === prefix + '/health') return json({ ok: true });
    if (req.url === prefix + '/state') return json(mock.nextState?.() ?? mock.state);
    if (req.url === prefix + '/screenshot') {
      if (Buffer.isBuffer(mock.png)) return res.writeHead(200, { 'Content-Type': 'image/png' }).end(mock.png);
      return json(mock.png);
    }
    if (req.url === prefix + '/ui-tree') {
      if (typeof mock.tree === 'string') return res.writeHead(200, { 'Content-Type': 'application/xml' }).end(mock.tree);
      return json(mock.tree);
    }
    if (req.method === 'POST' && req.url.startsWith(prefix + '/')) {
      let payload = '';
      for await (const chunk of req) payload += chunk;
      mock.writes.push({ path: req.url, body: JSON.parse(payload) });
      return json({ ok: true });
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const bridgeUrl = 'http://127.0.0.1:' + server.address().port;
  mock.bridgeUrl = bridgeUrl;
  mock.driver = new AndroidBridgeDriver({ bridgeUrl, bridgeToken: token });
  return mock;
}

class Adb extends BaseDeviceDriver {
  constructor() {
    super({ ...android, transport: 'adb' });
    this.online = true;
    this.writes = 0;
    this.probes = 0;
  }
  async probe() {
    this.probes++;
    return {
      ...createDefaultCapabilities(), l0Online: this.online ? AVAILABLE : UNAVAILABLE,
      guardForegroundApp: AVAILABLE, guardLockState: AVAILABLE, guardHumanInput: AVAILABLE
    };
  }
  async getState() {
    return { connected: this.online, foregroundApp: 'com.android.settings', locked: false,
      width: 36, height: 64, orientation: 0, displayEpoch: 1 };
  }
  async subscribeHumanInput() { return () => {}; }
  async tap() {
    this.writes++;
    if (!this.online) throw new MobileError(DEVICE_OFFLINE);
  }
  async launch() { return this.tap(); }
  async drag() { return this.tap(); }
  async setClipboard() { return this.tap(); }
}

async function setup(t, online = true) {
  const mock = await phone(t);
  const adb = new Adb();
  adb.online = online;
  const router = new AndroidAutoRouterDriver({ ...android, adbRetryIntervalMs: 0 },
    { adbDriver: adb, bridgeDriver: mock.driver });
  const broker = createMobileBroker({
    runtimeDir: temp(t), devicesConfig: { devices: [android] }, driverFactory: () => router,
    fingerprintPolicy: { settleMs: 0 }
  });
  t.after(() => broker.close());
  const control = createMcpToolDispatcher({ broker, role: 'control', ownerId: 'agent' });
  const action = async (idempotencyKey, body = plan) => {
    const result = await control.callTool('mobile_action', { device: 'redmi', idempotencyKey, plan: body });
    return JSON.parse(result.content[0].text);
  };
  return { mock, adb, router, broker, action };
}

async function finished(broker, jobId) {
  for (let i = 0; i < 200; i++) {
    const job = broker.getJobStatus({ jobId });
    if (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(job.state)) return job;
    await delay(10);
  }
  assert.fail('Job did not finish');
}

test('allows only CGNAT /10, ts.net subdomains and explicit loopbacks, rechecks before requests', async () => {
  for (const host of ['100.64.0.1', '100.127.255.254', 'redmi.tailnet.ts.net', '127.0.0.1', 'localhost', '::1']) {
    assert.equal(isAllowedTailscaleOrLoopbackHost(host), true);
  }
  for (const host of ['8.8.8.8', '192.168.1.5', 'example.com', '100.63.255.255', '100.128.0.1',
    '100.64.256.0', '127.0.0.2', 'ts.net', 'a.ts.net.evil', '.ts.net', 'bad..ts.net', 'foo@x.ts.net']) {
    assert.equal(isAllowedTailscaleOrLoopbackHost(host), false);
    assert.throws(() => new AndroidBridgeDriver({ bridgeUrl: 'http://' + host }), { code: INVALID_ARGUMENT });
  }
  assert.throws(() => new AndroidBridgeDriver({ bridgeUrl: 'ftp://localhost' }), { code: INVALID_ARGUMENT });
  const driver = new AndroidBridgeDriver({ bridgeUrl: 'https://[::1]' });
  driver.bridgeUrl = 'http://8.8.8.8';
  await assert.rejects(driver.getState(), { code: INVALID_ARGUMENT });
});

test('missing, invalid and rejected bearer credentials fail closed without protocol downgrade', async t => {
  const mock = await phone(t);
  const config = { bridgeUrl: mock.bridgeUrl, runtimeDir: temp(t) };
  const env = 'MOBILE_CUA_ANDROID_BRIDGE_TOKEN';
  const original = process.env[env];
  try {
    delete process.env[env];
    await assert.rejects(new AndroidBridgeDriver(config).connect(), { code: GUARD_UNAVAILABLE });
    await assert.rejects(new AndroidBridgeDriver({ ...config, bridgeToken: ' ' }).probe(), { code: GUARD_UNAVAILABLE });
    assert.equal(mock.paths.length, 0);
    process.env[env] = secret();
    await assert.rejects(new AndroidBridgeDriver(config).probe(), { code: GUARD_UNAVAILABLE });
    assert.deepEqual(mock.paths, ['/v1/health']);
    assert.equal(mock.authFailures, 1);
  } finally {
    if (original === undefined) delete process.env[env];
    else process.env[env] = original;
  }
});

test('token migration preserves roles, existing bridge and unknown fields, supports lazy runtime lookup', async t => {
  const runtimeDir = temp(t);
  const path = join(runtimeDir, 'broker-tokens.json');
  const old = { admin: secret(), control: secret(), perception: secret(), custom: true };
  writeFileSync(path, JSON.stringify(old));
  const tokens = loadOrCreateBrokerTokens(runtimeDir);
  assert.ok(Object.keys(old).every(k => old[k] === tokens[k]));
  assert.ok([tokens.androidBridge, tokens.iosBridge].every(s => /^[a-f0-9]{48}$/.test(s)));
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  writeFileSync(path, JSON.stringify({ ...old, androidBridge: tokens.androidBridge }));
  assert.ok(loadOrCreateBrokerTokens(runtimeDir).androidBridge === tokens.androidBridge);
  const mock = await phone(t, '/v1', tokens.androidBridge);
  const env = 'MOBILE_CUA_ANDROID_BRIDGE_TOKEN';
  const original = process.env[env];
  try {
    delete process.env[env];
    const registry = createDeviceRegistry({ runtimeDir, devicesConfig: { devices: [
      { ...android, transport: 'tailscale-bridge', bridgeUrl: mock.bridgeUrl },
      { ...android, id: 'legacy', transport: 'adb' },
      { ...android, id: 'auto', bridge: { url: mock.bridgeUrl } },
      { ...android, id: 'disabled', transport: 'auto', bridge: { enabled: false, url: 'http://example.com' } }
    ] } });
    const driver = registry.getDriver('redmi');
    assert.ok(driver instanceof AndroidBridgeDriver);
    assert.ok(registry.getDriver('legacy') instanceof AndroidAdbDriver);
    assert.ok(registry.getDriver('auto') instanceof AndroidAutoRouterDriver);
    assert.equal(registry.getDriver('disabled').bridgeDriver, null);
    await driver.connect();
    assert.equal(mock.authFailures, 0);
    await registry.closeAll();
  } finally {
    if (original !== undefined) process.env[env] = original;
  }
});

test('bridge reports measured capabilities, validates PNG and guards, and never probes by writing', async t => {
  const mock = await phone(t);
  const driver = mock.driver;
  const caps = await driver.probe();
  assert.deepEqual(caps, {
    l0Online: AVAILABLE, l0Launch: AVAILABLE, l0ClipboardWrite: UNAVAILABLE, l0SystemInfo: AVAILABLE,
    l1UiTree: AVAILABLE, l2Touch: AVAILABLE, l2Capture: AVAILABLE,
    guardHumanInput: UNAVAILABLE, guardLockState: AVAILABLE, guardForegroundApp: AVAILABLE
  });
  assert.equal(evaluateControlMode(caps), 'SUPERVISED');
  const state = await driver.getState();
  assert.equal(state.humanTouch, null);
  assert.equal(state.foregroundActivity, '.Main');
  assert.equal(state.foregroundApp, mock.state.packageName);
  assert.equal(state.locked, false);
  assert.equal((await driver.getUiTree()).nodeCount, 1);
  await assert.rejects(driver.subscribeHumanInput(), { code: CAPABILITY_UNAVAILABLE });
  mock.png = makeTestPng(64, 36);
  await driver.capture();
  assert.ok(driver.displayEpoch > state.displayEpoch);
  mock.png = Buffer.from('invalid');
  mock.state = { locked: 'false', capabilities: {} };
  mock.tree = {};
  const partial = await driver.probe();
  assert.equal(partial.l2Capture, UNAVAILABLE);
  assert.equal(partial.l1UiTree, UNAVAILABLE);
  assert.equal(partial.l2Touch, UNVERIFIED);
  assert.equal(evaluateControlMode(partial), 'OBSERVE_ONLY');
  assert.equal(mock.writes.length, 0);
});

for (const prefix of ['/v1', '']) {
  test('authenticated ' + (prefix || 'portal') + ' endpoints, in-memory PNG/XML and pixel conversion', async t => {
    const mock = await phone(t, prefix);
    const driver = mock.driver;
    const png = makeTestPng();
    mock.png = { [prefix ? 'pngBase64' : 'imageBase64']: png.toString('base64') };
    mock.tree = '<hierarchy><node text="OK" bounds="[1,2][5,6]"/></hierarchy>';
    assert.deepEqual(await driver.capture(), png);
    const tree = await driver.getUiTree();
    assert.equal(tree.nodes[0].text, 'OK');
    assert.equal(tree.xmlBytes, Buffer.byteLength(mock.tree));
    await assert.rejects(driver.tap({ x: -1, y: 1 }), { code: INVALID_ARGUMENT });
    await assert.rejects(driver.drag(point, { x: NaN, y: 0 }), { code: INVALID_ARGUMENT });
    await assert.rejects(driver.launch('bad pkg'), { code: INVALID_ARGUMENT });
    await assert.rejects(driver.setClipboard('raw'), { code: INVALID_ARGUMENT });
    await driver.tap(point, 70);
    await driver.drag(point, { x: 1, y: 0 }, 300);
    await driver.launch('com.android.settings');
    await driver.setClipboard(Buffer.from('sample'));
    await driver.stop();
    assert.deepEqual(mock.writes.map(w => w.path),
      ['/tap', prefix ? '/drag' : '/swipe', '/launch', '/clipboard', '/stop'].map(p => prefix + p));
    assert.deepEqual(mock.writes[0].body, { x: 18, y: 63, normalized: point, holdMs: 70 });
    assert.equal(mock.writes[1].body.x2, 35);
    assert.equal(mock.writes[1].body.y2, 0);
    assert.equal(mock.authFailures, 0);
  });
}

test('stop interrupts an outstanding HTTP request and notifies the bridge', async t => {
  const mock = await phone(t);
  mock.hang = '/v1/screenshot';
  const ready = new Promise(resolve => { mock.started = resolve; });
  const outcome = assert.rejects(mock.driver.capture(), { code: ERROR_CODES.STOP_REQUESTED });
  await ready;
  await mock.driver.stop();
  await outcome;
  assert.deepEqual(mock.paths.slice(-1), ['/v1/stop']);
});

test('Broker re-evaluates modes across unplug and replug on the same listing, without refresh', async t => {
  const { broker, router, adb } = await setup(t);
  const verify = async (transport, mode) => {
    const [device] = (await broker.listDevices()).devices;
    assert.equal(device.transport, transport);
    assert.equal(device.controlMode, mode);
    assert.equal(broker.registry.listMeta()[0].activeTransport, transport);
    assert.equal(broker.getQuickHealth()[0].transport, transport);
  };
  await verify('adb', 'AUTONOMOUS');
  const epoch = router.routeEpoch;
  adb.online = false;
  await verify('tailscale-bridge', 'SUPERVISED');
  assert.equal(router.routeEpoch, epoch + 1);
  const observed = await broker.observeDevice({ deviceId: 'redmi', ownerId: 'agent', mode: 'locate', target: { label: 'Anchor' } });
  assert.equal(observed.found, true);
  assert.equal(JSON.stringify(observed).includes('Anchor'), false);
  adb.online = true;
  await verify('adb', 'AUTONOMOUS');
  assert.equal(router.routeEpoch, epoch + 2);
  await assert.rejects(async () => broker.perception.getFrame(observed.frameRef, { displayEpoch: router.displayEpoch }),
    { code: ERROR_CODES.STALE_FRAME });
});

test('mobile_action checks the new supervised limit, hard deny, whitelist and gate on unplug', async t => {
  const { mock, broker, action, adb } = await setup(t);
  await broker.listDevices();
  adb.online = false;
  assert.equal((await action('long', { ...plan, steps: Array(7).fill(plan.steps[0]) })).code, INVALID_ARGUMENT);
  mock.state.packageName = 'com.eg.android.AlipayGphone';
  for (const key of ['denied', 'denied', 'denied2']) {
    assert.equal((await action(key)).code, ERROR_CODES.APP_DENIED);
  }
  mock.state.packageName = 'com.example.other';
  assert.equal((await action('other')).code, ERROR_CODES.GATE_REQUIRED);
  mock.state.packageName = 'com.android.settings';
  const gated = await action('allowed');
  assert.equal(gated.code, ERROR_CODES.GATE_REQUIRED);
  assert.equal(mock.writes.length, 0);
  await broker.resolveGateAndResume({ gateId: gated.data.gateId, decision: 'approved' });
  assert.equal((await finished(broker, gated.data.jobId)).state, 'SUCCEEDED');
  assert.deepEqual(mock.writes.map(w => w.path), ['/v1/tap']);
});

test('all four ambiguous ADB writes change route once without cross-transport replay', async t => {
  const { mock, router, adb } = await setup(t);
  for (const [name, args] of [['tap', [point]], ['drag', [point, point]], ['launch', ['com.android.settings']],
    ['setClipboard', [Buffer.from('sample')]]]) {
    adb.online = true;
    await router.probe();
    const epoch = router.routeEpoch;
    adb.online = false;
    await assert.rejects(router[name](...args), { code: DEVICE_OFFLINE });
    assert.equal(router.routeEpoch, epoch + 1);
    assert.equal(router.transport, 'tailscale-bridge');
  }
  assert.equal(adb.writes, 4);
  assert.equal(mock.writes.length, 0);
});

test('a route change between authorization and worker steps invalidates the autonomous job', async t => {
  const { broker, action, adb, mock } = await setup(t);
  const original = adb.getState.bind(adb);
  adb.subscribeHumanInput = async () => {
    adb.getState = async () => { adb.online = false; return original(); };
    return () => {};
  };
  const submitted = await action('race');
  assert.equal(submitted.code, ERROR_CODES.OK);
  assert.equal((await finished(broker, submitted.data.jobId)).reason, DEVICE_OFFLINE);
  assert.equal(mock.writes.length, 0);
  assert.equal((await action('next')).code, ERROR_CODES.GATE_REQUIRED);
});

test('concurrent offline reads share one fallback and a gate cannot survive an ADB round trip', async t => {
  const { router, adb, mock, action, broker } = await setup(t);
  await router.probe();
  const epoch = router.routeEpoch;
  adb.online = false;
  await Promise.all([router.getState(), router.getState(), router.getState()]);
  assert.equal(router.routeEpoch, epoch + 1);
  assert.equal(mock.paths.filter(path => path === '/v1/health').length, 1);
  const gated = await action('roundtrip');
  adb.online = true;
  await router.getState();
  adb.online = false;
  await router.getState();
  await broker.resolveGateAndResume({ gateId: gated.data.gateId, decision: 'approved' });
  assert.equal((await finished(broker, gated.data.jobId)).reason, DEVICE_OFFLINE);
  assert.equal(mock.writes.length, 0);
});

test('gesture rechecks financial foreground when fetching the latest bridge dimensions', async t => {
  const { mock, action, broker } = await setup(t, false);
  const gated = await action('last-check');
  let reads = 0;
  // Gate consumption and pre-step check pass. The final dimensions read sees payment UI.
  mock.nextState = () => ++reads === 3 ? { ...mock.state, packageName: 'com.eg.android.AlipayGphone' } : mock.state;
  await broker.resolveGateAndResume({ gateId: gated.data.gateId, decision: 'approved' });
  assert.equal((await finished(broker, gated.data.jobId)).reason, ERROR_CODES.APP_DENIED);
  assert.equal(mock.writes.length, 0);
});

test('emergency stop during scheduler preflight cancels the job before lease acquisition', async t => {
  const { broker, action, adb } = await setup(t);
  const beforeLease = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const original = adb.getState.bind(adb);
  let reads = 0;
  adb.getState = async () => {
    if (++reads === 2) {
      beforeLease.resolve();
      await resume.promise;
    }
    return original();
  };
  const job = await action('preflight-stop');
  await beforeLease.promise;
  await broker.emergencyStopDevice('redmi');
  resume.resolve();
  const result = await finished(broker, job.data.jobId);
  assert.equal(result.state, 'CANCELLED');
  assert.equal(result.reason, ERROR_CODES.STOP_REQUESTED);
  assert.equal(adb.writes, 0);
  assert.equal(broker.leaseManager.getActiveLease('redmi'), null);
});

test('cached bridge guards fail closed if lock state disappears, then recover', async t => {
  const { broker, mock } = await setup(t, false);
  const mode = async () => (await broker.listDevices()).devices[0].controlMode;
  assert.equal(await mode(), 'SUPERVISED');
  delete mock.state.isLocked;
  assert.equal(await mode(), 'OBSERVE_ONLY');
  mock.state.locked = false;
  assert.equal(await mode(), 'SUPERVISED');
});

test('supervised launch binds the current foreground and the approved target separately', async t => {
  const { mock, action, broker } = await setup(t, false);
  const launch = { kind: 'launch', app: 'calculator' };
  const stale = await action('source-changed', launch);
  mock.state.packageName = 'com.miui.notes';
  await broker.resolveGateAndResume({ gateId: stale.data.gateId, decision: 'approved' });
  assert.equal((await finished(broker, stale.data.jobId)).reason, ERROR_CODES.STALE_FRAME);
  const current = await action('confirmed', launch);
  assert.equal(current.code, ERROR_CODES.GATE_REQUIRED);
  assert.equal(mock.writes.length, 0);
  await broker.resolveGateAndResume({ gateId: current.data.gateId, decision: 'approved' });
  assert.equal((await finished(broker, current.data.jobId)).state, 'SUCCEEDED');
  assert.deepEqual(mock.writes, [{ path: '/v1/launch', body: { packageName: 'com.miui.calculator' } }]);
});

test('offline cache recovers, retries are throttled and explicit discovery prefers USB', async t => {
  const { mock, adb, router, broker } = await setup(t, false);
  mock.state.connected = false;
  const offline = (await broker.listDevices()).devices[0];
  assert.equal(offline.state, 'OFFLINE');
  assert.equal(offline.transport, 'auto');
  assert.equal(router.activeTransport, 'offline');
  router.adbRetryIntervalMs = 3000;
  mock.state.connected = true;
  assert.equal((await broker.listDevices()).devices[0].controlMode, 'SUPERVISED');
  const count = adb.probes;
  adb.online = true;
  await Promise.all([router.getState(), router.capture(), router.getUiTree()]);
  assert.equal(adb.probes, count);
  assert.equal((await broker.listDevices({ refresh: true })).devices[0].controlMode, 'AUTONOMOUS');
});
