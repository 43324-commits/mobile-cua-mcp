#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createDeviceRegistry } from '../lib/registry.mjs';
import { evaluateControlMode, loadPolicy } from '../lib/security/device-guard.mjs';
import { summarizeLevels } from '../lib/drivers/device-driver.mjs';

function checkCmd(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', timeout: 4000, windowsHide: true });
    return { ok: true, firstLine: out.split(/\r?\n/).find(Boolean) || 'ok' };
  } catch (err) {
    return { ok: false, firstLine: String(err?.message || 'missing').slice(0, 80) };
  }
}

async function main() {
  console.log('=== mobile-cua-mcp doctor ===');
  console.log(`Node:   ${process.version}`);
  const adb = checkCmd('adb', ['version']);
  console.log(`ADB:    ${adb.ok ? 'OK' : 'MISSING'} (${adb.firstLine})`);
  const scrcpy = checkCmd('scrcpy', ['--version']);
  console.log(`scrcpy: ${scrcpy.ok ? 'OK' : 'MISSING'} (${scrcpy.firstLine})`);

  const customPy = process.env.MOBILE_CUA_PYTHON || '';
  const uvPy = customPy || join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'uv', 'tools', 'pymobiledevice3', 'Scripts', 'python.exe');
  console.log(`iOS Py: ${existsSync(uvPy) ? 'FOUND' : 'NOT_FOUND'} (${uvPy})`);

  const registry = createDeviceRegistry();
  const policy = loadPolicy();
  for (const id of registry.listIds()) {
    const drv = registry.getDriver(id);
    const caps = await drv.probe({});
    const mode = evaluateControlMode(caps, policy);
    console.log(`\n[Device: ${id}] platform=${drv.platform} transport=${drv.transport} mode=${mode} levels=[${summarizeLevels(caps).join(',')}]`);
    console.log(JSON.stringify(caps, null, 2));
  }
  await registry.closeAll();
}

main();
