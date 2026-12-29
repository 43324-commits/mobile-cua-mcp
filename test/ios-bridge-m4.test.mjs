import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { IosBridgeDriver } from '../lib/drivers/ios-bridge.mjs';
import { makeTestPng } from './_helpers.mjs';

test('IosBridgeDriver M4: tracks rsd-usb/rsd-wifi transportMode, logical dims, stable tap & keepalive', async (t) => {
  const token = 'ios-m4-node-test-token';
  const logicalPng = makeTestPng(390, 844, 'left-bright');
  let mode = 'usb';
  const calls = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.headers['x-broker-token'] !== token) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Unauthorized' }));
        return;
      }
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      calls.push({ method: req.method, url: req.url, body });

      if (req.url === '/v1/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, code: 'OK', connected: true, transportMode: mode }));
        return;
      }
      if (req.url === '/v1/capabilities') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          l0Online: 'AVAILABLE',
          l0Launch: 'AVAILABLE',
          l0SystemInfo: 'AVAILABLE',
          l0ClipboardWrite: 'AVAILABLE',
          l1UiTree: 'UNVERIFIED',
          l2Capture: 'AVAILABLE',
          l2Touch: 'AVAILABLE',
          guardLockState: 'AVAILABLE',
          guardForegroundApp: 'UNVERIFIED',
          guardHumanInput: 'UNVERIFIED',
          transportMode: mode
        }));
        return;
      }
      if (req.url === '/v1/state') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          connected: true,
          locked: false,
          foregroundApp: null,
          orientation: 0,
          width: 390,
          height: 844,
          pixelWidth: 1170,
          pixelHeight: 2532,
          scaleFactor: 3,
          transportMode: mode,
          humanTouch: null
        }));
        return;
      }
      if (req.url.startsWith('/v1/screenshot')) {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'X-Logical-Width': '390',
          'X-Logical-Height': '844',
          'X-Pixel-Width': '1170',
          'X-Pixel-Height': '2532',
          'X-Scale-Factor': '3.0',
          'X-Transport-Mode': mode
        });
        res.end(logicalPng);
        return;
      }
      if (req.url === '/v1/tap') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, code: 'OK', ms: 120, settled: true, settleMs: 110 }));
        return;
      }
      if (req.url === '/v1/keepalive') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, code: 'OK', enabled: Boolean(body.enabled), pulses: 1 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const baseUrl = ['http:', '', `127.0.0.1:${port}`].join('/');
  const drv = new IosBridgeDriver({
    id: 'iphone',
    bridgeUrl: baseUrl,
    bridgeToken: token
  });

  const caps = await drv.probe({});
  assert.equal(caps.l0Online, 'AVAILABLE');
  assert.equal(caps.l2Capture, 'AVAILABLE');
  assert.equal(drv.transport, 'rsd-usb');
  assert.equal(drv.activeTransport, 'rsd-usb');
  assert.equal(drv.lastScaleFactor, 3);
  assert.deepEqual(drv.lastPixelDims, { width: 1170, height: 2532 });
  const epochUsb = drv.routeEpoch;

  // Switch daemon to Wi-Fi RemotePairing mode and verify transport + routeEpoch update
  mode = 'wifi';
  const st = await drv.getState({});
  assert.equal(drv.transport, 'rsd-wifi');
  assert.equal(drv.routeEpoch, epochUsb + 1);
  assert.equal(st.width, 390);
  assert.equal(st.height, 844);
  assert.equal(st.pixelWidth, 1170);
  assert.equal(st.pixelHeight, 2532);
  assert.equal(st.scaleFactor, 3);
  assert.equal(st.transportMode, 'wifi');

  await drv.tap({ x: 0.5, y: 0.5 }, 80, { leaseId: 'l1', fencingToken: 1, waitStable: true, settleMs: 150 });
  const tapCall = calls.find((c) => c.url === '/v1/tap');
  assert.equal(tapCall.body.waitStable, true);
  assert.equal(tapCall.body.settleMs, 150);

  const ka = await drv.setKeepalive(true, 90, {});
  assert.equal(ka.enabled, true);
});
