import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeTestPng } from './_helpers.mjs';
import {
  BaseDeviceDriver,
  CAPABILITY,
  ERROR_CODES,
  parsePngDimensions,
  validatePoint
} from '../lib/drivers/device-driver.mjs';
import {
  parseAndroidStateOutput,
  parseTouchInputDevice,
  parseUiAutomatorXml
} from '../lib/drivers/android-adb.mjs';
import { computeVisualDHash, hammingDistance64 } from '../lib/worker/fingerprint.mjs';
import { createMobileBroker } from '../lib/broker.mjs';
import { MAX_MCP_TEXT_CHARS, createMcpToolDispatcher } from '../lib/mcp/tools.mjs';
import { createMcpProtocolHandler } from '../lib/mcp/protocol.mjs';

class MockDriver extends BaseDeviceDriver {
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
    const ep = this._updateDisplayEpoch(1080, 2400, 0);
    return {
      deviceId: this.id,
      platform: this.platform,
      connected: true,
      locked: false,
      foregroundApp: this.fg,
      foregroundActivity: '.MainActivity',
      orientation: 0,
      width: 1080,
      height: 2400,
      displayEpoch: ep,
      humanTouch: false
    };
  }
  async capture() { return this.png; }
  async getUiTree() {
    return [{ ref: 'n1', text: 'WLAN', contentDesc: '', resourceId: 'android:id/title', className: 'TextView', clickable: true, enabled: true, bounds: { left: 100, top: 400, right: 500, bottom: 500 } }];
  }
  async launch() {}
  async tap() {}
  async drag() {}
  async subscribeHumanInput() { return () => {}; }
}

describe('contract: 5-tool MCP, parsers, PNG & dHash', () => {
  it('validates normalized coordinates and PNG IHDR dimensions', () => {
    assert.deepEqual(validatePoint({ x: 0.5, y: 0.25 }), { x: 0.5, y: 0.25 });
    assert.throws(() => validatePoint({ x: 1.2, y: 0.5 }), /\[0, 1\]/);
    assert.throws(() => validatePoint({ x: NaN, y: 0.5 }), /\[0, 1\]/);
    const png = makeTestPng(48, 80, 'left-bright');
    assert.deepEqual(parsePngDimensions(png), { width: 48, height: 80, bytes: png.length });
    assert.equal(parsePngDimensions(Buffer.from('not-a-png')), null);
  });

  it('computes 64-bit dHash distinguishing different images accurately', () => {
    const a = makeTestPng(36, 64, 'left-bright');
    const b = makeTestPng(36, 64, 'right-bright');
    const hA = computeVisualDHash(a);
    const hB = computeVisualDHash(b);
    assert.equal(hA.length, 16);
    assert.equal(hammingDistance64(hA, hA), 0);
    assert.ok(hammingDistance64(hA, hB) > 20, `expected high distance, got ${hammingDistance64(hA, hB)}`);
  });

  it('parses HyperOS Android state, hardware touchscreen event node, and UI XML', () => {
    const st = parseAndroidStateOutput(`
      Physical size: 1080x2400
      Viewport INTERNAL: displayId=0, orientation=0, logicalFrame=[0, 0, 1080, 2400]
      mCurrentFocus=Window{80a7b9 u0 com.miui.home/com.miui.home.launcher.Launcher}
      mAwake=true mScreenOnEarly=true mScreenOnFully=true
      mShowingDream=false mDreamingLockscreen=false
    `);
    assert.equal(st.width, 1080);
    assert.equal(st.height, 2400);
    assert.equal(st.locked, false);
    assert.equal(st.foregroundApp, 'com.miui.home');

    const touch = parseTouchInputDevice(`
      add device 4: /dev/input/event5
        name: "goodix_ts,pen"
        events:
          KEY (0001): BTN_DIGI BTN_TOUCH BTN_STYLUS
        input props:
          INPUT_PROP_DIRECT
      add device 5: /dev/input/event4
        name: "goodix_ts"
        events:
          KEY (0001): BTN_TOOL_FINGER BTN_TOUCH
          ABS (0003): ABS_MT_SLOT : value 0, min 0, max 9
    `);
    assert.equal(touch.eventPath, '/dev/input/event4');

    const nodes = parseUiAutomatorXml('<hierarchy><node text="设置" resource-id="com.android.settings:id/t" class="TextView" clickable="true" enabled="true" bounds="[10,20][210,120]" /></hierarchy>');
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].text, '设置');
  });

  it('enforces frozen 5-tool set, role isolation, strict schema, and JSON envelope budget', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcua-contract-'));
    try {
      const broker = createMobileBroker({
        runtimeDir: dir,
        devicesConfig: {
          devices: [
            { id: 'redmi', platform: 'android' },
            { id: 'iphone', platform: 'ios' }
          ]
        },
        driverFactory: (item) => new MockDriver(item.id, item.platform)
      });

      const allDisp = createMcpToolDispatcher({ broker, role: 'all', ownerId: 'admin' });
      assert.deepEqual(allDisp.listTools().map(t => t.name).sort(), [
        'mobile_action', 'mobile_devices', 'mobile_observe', 'mobile_status', 'mobile_stop'
      ]);

      const ctrlDisp = createMcpToolDispatcher({ broker, role: 'control', ownerId: 'ctrl1' });
      assert.deepEqual(ctrlDisp.listTools().map(t => t.name), [
        'mobile_devices', 'mobile_action', 'mobile_status', 'mobile_stop'
      ]);
      const deniedObs = await ctrlDisp.callTool('mobile_observe', { device: 'redmi', mode: 'digest' }, 'r1');
      assert.equal(deniedObs.isError, true);
      assert.equal(JSON.parse(deniedObs.content[0].text).code, ERROR_CODES.APP_DENIED);

      const percDisp = createMcpToolDispatcher({ broker, role: 'perception', ownerId: 'perc1' });
      assert.deepEqual(percDisp.listTools().map(t => t.name), ['mobile_observe']);
      const deniedAct = await percDisp.callTool('mobile_action', { device: 'redmi', idempotencyKey: 'k1', plan: { kind: 'launch', app: 'settings' } }, 'r2');
      assert.equal(deniedAct.isError, true);
      assert.equal(JSON.parse(deniedAct.content[0].text).code, ERROR_CODES.APP_DENIED);

      // Extra property rejected
      const badArgs = await ctrlDisp.callTool('mobile_devices', { refresh: true, hack: 1 }, 'r3');
      assert.equal(badArgs.isError, true);
      assert.equal(JSON.parse(badArgs.content[0].text).code, ERROR_CODES.INVALID_ARGUMENT);

      // JSON-RPC protocol initialize + tools/call check
      const rpc = createMcpProtocolHandler({ dispatcher: ctrlDisp });
      const initRes = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      assert.equal(initRes.result.protocolVersion, '2024-11-05');

      const devRes = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mobile_devices', arguments: { refresh: true } } });
      assert.equal(devRes.result.content.length, 1);
      assert.equal(devRes.result.content[0].type, 'text');
      assert.ok(devRes.result.content[0].text.length <= MAX_MCP_TEXT_CHARS);
      const parsed = JSON.parse(devRes.result.content[0].text);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.data.devices.length, 2);
      assert.ok(!devRes.result.content[0].text.includes('base64'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
