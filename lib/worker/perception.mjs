import { randomBytes } from 'node:crypto';
import { CAPABILITY, ERROR_CODES, MobileError } from '../drivers/device-driver.mjs';
import { isHardDeniedApp, loadPolicy } from '../security/device-guard.mjs';
import { createPageFingerprint } from './fingerprint.mjs';

const DEFAULT_FRAME_TTL_MS = 30_000;
const MAX_FRAMES = 64;

/**
 * Isolated perception worker:
 * Raw PNG buffers and UI XML nodes never leave this module.
 * External MCP callers only receive opaque frameRef tokens + normalized points / assertions.
 */
export function createPerceptionEngine({ policy = loadPolicy(), ttlMs = DEFAULT_FRAME_TTL_MS, nowFn = () => Date.now() } = {}) {
  const frames = new Map(); // frameRef -> { deviceId, ownerId, displayEpoch, fingerprint, width, height, expiresAt }

  function prune() {
    const now = nowFn();
    for (const [k, v] of frames.entries()) {
      if (v.expiresAt <= now) frames.delete(k);
    }
    while (frames.size > MAX_FRAMES) {
      const oldest = frames.keys().next().value;
      if (oldest) frames.delete(oldest);
      else break;
    }
  }

  function matchNode(nodes, target) {
    if (!Array.isArray(nodes) || !nodes.length || !target) return null;
    const label = String(target.label || target.text || '').trim().toLowerCase();
    const resId = String(target.resourceId || '').trim().toLowerCase();
    let best = null;
    let bestScore = 0;

    for (const node of nodes) {
      let score = 0;
      const nText = String(node.text || '').trim().toLowerCase();
      const nDesc = String(node.contentDesc || '').trim().toLowerCase();
      const nRes = String(node.resourceId || '').trim().toLowerCase();

      if (resId && nRes && nRes === resId) score += 0.95;
      else if (resId && nRes && nRes.includes(resId)) score += 0.75;

      if (label) {
        if (nText === label || nDesc === label) score += 0.95;
        else if (nText.includes(label) || nDesc.includes(label)) score += 0.78;
      }
      if (score > 0 && node.clickable) score = Math.min(0.99, score + 0.04);
      if (score > bestScore) {
        bestScore = score;
        best = node;
      }
    }
    return best ? { node: best, confidence: Number(bestScore.toFixed(2)) } : null;
  }

  return {
    getFrame(frameRef, { deviceId, ownerId, displayEpoch } = {}) {
      prune();
      const rec = frames.get(frameRef);
      if (!rec || rec.expiresAt <= nowFn()) {
        throw new MobileError(ERROR_CODES.STALE_FRAME, 'frameRef missing or expired');
      }
      if (deviceId && rec.deviceId !== deviceId) {
        throw new MobileError(ERROR_CODES.STALE_FRAME, 'frameRef belongs to a different device');
      }
      if (ownerId && rec.ownerId !== ownerId) {
        throw new MobileError(ERROR_CODES.STALE_FRAME, 'frameRef belongs to a different owner');
      }
      if (Number.isInteger(displayEpoch) && rec.displayEpoch !== displayEpoch) {
        throw new MobileError(ERROR_CODES.STALE_FRAME, 'frameRef displayEpoch mismatch');
      }
      return { ...rec };
    },

    async observe({ driver, capabilities, ownerId = 'default', mode = 'digest', target = null, ctx = {} }) {
      prune();
      const st = await driver.getState(ctx);
      if (!st.connected) {
        throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'Device is offline');
      }
      if (st.locked === true) {
        throw new MobileError(ERROR_CODES.DEVICE_LOCKED, 'Device is locked');
      }
      if (st.foregroundApp && isHardDeniedApp(st.foregroundApp, st.foregroundActivity, driver.platform, policy)) {
        throw new MobileError(ERROR_CODES.APP_DENIED, 'Observation blocked on protected/financial surface');
      }

      let pngBuf = null;
      if (capabilities?.l2Capture === CAPABILITY.AVAILABLE) {
        pngBuf = await driver.capture(ctx);
      }

      let uiNodes = null;
      if (capabilities?.l1UiTree === CAPABILITY.AVAILABLE && (mode === 'locate' || mode === 'assert' || mode === 'digest')) {
        try {
          uiNodes = await driver.getUiTree(ctx);
        } catch {
          uiNodes = null;
        }
      }

      const fp = createPageFingerprint({
        foregroundApp: st.foregroundApp,
        orientation: st.orientation,
        pngBuf,
        uiNodes
      });

      // Immediately release raw PNG reference before storing frame metadata
      pngBuf = null;

      const frameRef = `frm_${randomBytes(4).toString('hex')}`;
      frames.set(frameRef, {
        frameRef,
        deviceId: driver.id,
        ownerId: String(ownerId),
        displayEpoch: st.displayEpoch,
        fingerprint: fp.id,
        visualDHash: fp.visualDHash,
        width: st.width,
        height: st.height,
        foregroundApp: st.foregroundApp,
        expiresAt: nowFn() + ttlMs
      });

      const base = {
        frameRef,
        displayEpoch: st.displayEpoch,
        fingerprint: fp.id,
        orientation: st.orientation,
        nodeCount: Array.isArray(uiNodes) ? uiNodes.length : 0
      };

      if (mode === 'digest') {
        return {
          ...base,
          locked: st.locked,
          foregroundApp: st.foregroundApp,
          source: uiNodes ? 'ui_tree+vision_hash' : 'vision_hash'
        };
      }

      if (mode === 'locate' || mode === 'assert') {
        if (!target || typeof target !== 'object') {
          throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `observe mode=${mode} requires target`);
        }
        const hit = matchNode(uiNodes, target);
        if (hit && st.width > 0 && st.height > 0) {
          const b = hit.node.bounds;
          const cx = (b.left + b.right) / 2 / st.width;
          const cy = (b.top + b.bottom) / 2 / st.height;
          return {
            ...base,
            found: true,
            point: {
              x: Number(Math.max(0, Math.min(1, cx)).toFixed(4)),
              y: Number(Math.max(0, Math.min(1, cy)).toFixed(4))
            },
            confidence: hit.confidence,
            source: 'ui_tree'
          };
        }
        return {
          ...base,
          found: false,
          point: null,
          confidence: 0,
          source: uiNodes ? 'ui_tree' : 'unavailable'
        };
      }

      throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Unsupported observe mode: ${mode}`);
    }
  };
}
