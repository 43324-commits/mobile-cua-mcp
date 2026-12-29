import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { ERROR_CODES, MobileError } from '../drivers/device-driver.mjs';
import { verifyApprovalBinding } from './policy.mjs';

export function createApprovalManager({
  gateWebhookUrl = process.env.MOBILE_CUA_GATE_WEBHOOK_URL || '',
  defaultTtlMs = 120_000,
  nowFn = () => Date.now()
} = {}) {
  const gates = new Map(); // gateId -> gate record

  function notifyGateWebhook(payload) {
    if (!gateWebhookUrl) return;
    try {
      const u = new URL('/api/mobile/gate-event', gateWebhookUrl);
      if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return;
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      const req = http.request({
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
        timeout: 2000
      });
      req.on('error', () => {});
      req.write(body);
      req.end();
    } catch { /* ignore */ }
  }

  return {
    createGate({
      ownerId,
      deviceId,
      jobId,
      planDigest,
      expectedApp = null,
      displayEpoch = 0,
      frameFingerprint = null,
      policyVersion = '1.0.0',
      summary = '',
      ttlMs = defaultTtlMs
    }) {
      const gateId = `gate_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const now = nowFn();
      const gate = {
        gateId,
        status: 'pending',
        consumed: false,
        ownerId: String(ownerId),
        deviceId: String(deviceId),
        jobId: String(jobId),
        planDigest: String(planDigest),
        expectedApp: expectedApp ? String(expectedApp) : null,
        displayEpoch: Number.isInteger(displayEpoch) ? displayEpoch : 0,
        frameFingerprint: frameFingerprint ? String(frameFingerprint) : null,
        policyVersion: String(policyVersion),
        summary: String(summary || '').slice(0, 200),
        createdAt: now,
        expiresAt: now + Math.max(5000, Math.min(ttlMs, 600_000)),
        resolvedAt: null,
        note: null
      };
      gates.set(gateId, gate);
      notifyGateWebhook({ type: 'gate_created', gate: { ...gate } });
      return { ...gate };
    },
    getGate(gateId) {
      const g = gates.get(gateId);
      if (!g) return null;
      if (g.status === 'pending' && nowFn() > g.expiresAt) {
        g.status = 'expired';
      }
      return { ...g };
    },
    listGates({ status = null } = {}) {
      const out = [];
      for (const g of gates.values()) {
        if (g.status === 'pending' && nowFn() > g.expiresAt) g.status = 'expired';
        if (!status || g.status === status) out.push({ ...g });
      }
      return out.sort((a, b) => b.createdAt - a.createdAt);
    },
    resolveGate(gateId, { decision, note = '' } = {}) {
      const g = gates.get(gateId);
      if (!g) throw new MobileError(ERROR_CODES.GATE_EXPIRED, `Unknown gateId: ${gateId}`);
      if (g.status !== 'pending') {
        throw new MobileError(ERROR_CODES.GATE_EXPIRED, `Gate ${gateId} already finalized (${g.status})`);
      }
      if (nowFn() > g.expiresAt) {
        g.status = 'expired';
        throw new MobileError(ERROR_CODES.GATE_EXPIRED, `Gate ${gateId} expired`);
      }
      if (decision !== 'approved' && decision !== 'rejected') {
        throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'decision must be approved or rejected');
      }
      g.status = decision;
      g.resolvedAt = nowFn();
      g.note = String(note || '').slice(0, 200);
      return { ...g };
    },
    consumeApproval(gateId, currentContext) {
      const g = gates.get(gateId);
      verifyApprovalBinding(g, currentContext);
      g.consumed = true;
      return { ...g };
    }
  };
}
