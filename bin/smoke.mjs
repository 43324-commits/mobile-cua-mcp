#!/usr/bin/env node
/**
 * Phase M1 smoke test:
 * Simultaneously probes configured Android + iPhone drivers, captures in-memory PNGs
 * (zero disk writes, zero base64 output, zero input injection), and reports guard status.
 */
import { createDeviceRegistry } from '../lib/registry.mjs';
import { evaluateControlMode, loadPolicy } from '../lib/security/device-guard.mjs';
import { CAPABILITY, parsePngDimensions, summarizeLevels } from '../lib/drivers/device-driver.mjs';

function parseArgs(argv) {
  let targetAll = false;
  let deviceId = null;
  let rounds = 1;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') targetAll = true;
    else if (a === '--device' && argv[i + 1]) deviceId = argv[++i];
    else if (a === '--rounds' && argv[i + 1]) rounds = Math.max(1, Math.min(Number(argv[++i]) || 1, 50));
  }
  if (!targetAll && !deviceId) targetAll = true;
  return { targetAll, deviceId, rounds };
}

async function smokeOne(driver, policy, rounds) {
  const t0 = Date.now();
  const report = {
    id: driver.id,
    platform: driver.platform,
    transport: driver.transport,
    ok: false,
    roundsPassed: 0,
    roundsTotal: rounds,
    captureInfo: null,
    controlMode: 'OBSERVE_ONLY',
    levels: [],
    capabilities: null,
    stateSummary: null,
    errorCode: null,
    errorMessage: null,
    elapsedMs: 0
  };

  try {
    await driver.connect({});
    const caps = await driver.probe({});
    const st = await driver.getState({});
    report.capabilities = caps;
    report.levels = summarizeLevels(caps);
    report.controlMode = evaluateControlMode(caps, policy);
    report.stateSummary = {
      connected: st.connected,
      locked: st.locked,
      foregroundApp: st.foregroundApp,
      size: st.width && st.height ? `${st.width}x${st.height}` : 'unknown',
      orientation: st.orientation
    };

    for (let r = 0; r < rounds; r++) {
      let pngBuf = await driver.capture({});
      const dims = parsePngDimensions(pngBuf);
      // Immediately drop reference so screenshot stays memory-only and short-lived
      pngBuf = null;
      if (!dims) {
        throw Object.assign(new Error('Invalid PNG header'), { code: 'CAPABILITY_UNAVAILABLE' });
      }
      report.captureInfo = dims;
      report.roundsPassed += 1;
    }
    report.ok = report.roundsPassed === rounds;
  } catch (err) {
    report.errorCode = err?.code || 'ERROR';
    report.errorMessage = String(err?.message || err).slice(0, 160);
  } finally {
    report.elapsedMs = Date.now() - t0;
  }
  return report;
}

async function main() {
  const { targetAll, deviceId, rounds } = parseArgs(process.argv.slice(2));
  const registry = createDeviceRegistry();
  const policy = loadPolicy();
  const ids = targetAll ? registry.listIds() : [deviceId];
  const drivers = ids.map(id => registry.getDriver(id));

  const settled = await Promise.allSettled(drivers.map(d => smokeOne(d, policy, rounds)));
  let passed = 0;
  for (const s of settled) {
    if (s.status !== 'fulfilled') {
      console.log(`[FAIL] unexpected error: ${s.reason}`);
      continue;
    }
    const r = s.value;
    if (r.ok) {
      passed += 1;
      console.log(`[PASS] ${r.id.padEnd(7)} transport=${r.transport} capture=png(${r.captureInfo.width}x${r.captureInfo.height}, ${r.captureInfo.bytes}B) rounds=${r.roundsPassed}/${r.roundsTotal} elapsed=${r.elapsedMs}ms`);
      console.log(`[INFO] ${r.id.padEnd(7)} levels=${r.levels.join(',')} control=${r.controlMode} locked=${r.stateSummary.locked} fg=${r.stateSummary.foregroundApp || 'null'} humanTouchGuard=${r.capabilities.guardHumanInput}`);
    } else {
      console.log(`[WARN] ${r.id.padEnd(7)} transport=${r.transport} code=${r.errorCode} msg="${r.errorMessage}" rounds=${r.roundsPassed}/${r.roundsTotal} elapsed=${r.elapsedMs}ms`);
    }
  }
  await registry.closeAll();
  console.log(`\nSMOKE ${passed}/${ids.length} PASS (rounds=${rounds})`);
  process.exitCode = passed > 0 ? 0 : 1;
}

main();
