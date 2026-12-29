import { randomUUID } from 'node:crypto';
import { ERROR_CODES, MobileError } from './drivers/device-driver.mjs';

export const DEFAULT_LEASE_TTL_MS = 15_000;
export const DEFAULT_HEARTBEAT_MS = 3_000;

export function createLeaseManager({ ttlMs = DEFAULT_LEASE_TTL_MS, nowFn = () => Date.now() } = {}) {
  const activeLeases = new Map();       // deviceId -> lease
  const fencingTokens = new Map();      // deviceId -> monotonic integer
  const quarantined = new Map();        // deviceId -> reason
  const humanOverrides = new Map();     // deviceId -> { reason, ts }

  function purgeExpired(deviceId) {
    const lease = activeLeases.get(deviceId);
    if (lease && lease.expiresAt <= nowFn()) {
      activeLeases.delete(deviceId);
    }
  }

  return {
    getFencingToken(deviceId) {
      return fencingTokens.get(deviceId) || 0;
    },
    isQuarantined(deviceId) {
      return quarantined.has(deviceId);
    },
    getQuarantineReason(deviceId) {
      return quarantined.get(deviceId) || null;
    },
    quarantine(deviceId, reason = 'Unconfirmed underlying driver stop') {
      activeLeases.delete(deviceId);
      const nextToken = (fencingTokens.get(deviceId) || 0) + 1;
      fencingTokens.set(deviceId, nextToken);
      quarantined.set(deviceId, String(reason));
      return { deviceId, quarantined: true, fencingToken: nextToken, reason: String(reason) };
    },
    clearQuarantine(deviceId) {
      quarantined.delete(deviceId);
      return { deviceId, quarantined: false };
    },
    markHumanOverride(deviceId, reason = 'Physical touch detected') {
      activeLeases.delete(deviceId);
      const nextToken = (fencingTokens.get(deviceId) || 0) + 1;
      fencingTokens.set(deviceId, nextToken);
      humanOverrides.set(deviceId, { reason: String(reason), ts: nowFn() });
      return { deviceId, fencingToken: nextToken, reason: String(reason) };
    },
    isHumanOverride(deviceId) {
      return humanOverrides.has(deviceId);
    },
    clearHumanOverride(deviceId) {
      humanOverrides.delete(deviceId);
      return { deviceId, humanOverride: false };
    },
    getActiveLease(deviceId) {
      purgeExpired(deviceId);
      const lease = activeLeases.get(deviceId);
      return lease ? { ...lease } : null;
    },
    acquireLease(deviceId, ownerId, jobId, customTtlMs = ttlMs) {
      if (quarantined.has(deviceId)) {
        throw new MobileError(ERROR_CODES.RECOVERY_REQUIRED, `Device ${deviceId} is quarantined: ${quarantined.get(deviceId)}`);
      }
      if (humanOverrides.has(deviceId)) {
        throw new MobileError(ERROR_CODES.HUMAN_OVERRIDE, `Device ${deviceId} requires explicit resume after human override`);
      }
      purgeExpired(deviceId);
      const current = activeLeases.get(deviceId);
      if (current) {
        throw new MobileError(ERROR_CODES.DEVICE_BUSY, `Device ${deviceId} is currently leased`, {
          holderJobId: current.jobId,
          expiresAt: current.expiresAt
        });
      }
      const nextToken = (fencingTokens.get(deviceId) || 0) + 1;
      fencingTokens.set(deviceId, nextToken);
      const now = nowFn();
      const lease = {
        deviceId,
        ownerId: String(ownerId || 'unknown'),
        jobId: String(jobId || randomUUID()),
        leaseId: `ls_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        fencingToken: nextToken,
        acquiredAt: now,
        expiresAt: now + Math.max(1000, customTtlMs)
      };
      activeLeases.set(deviceId, lease);
      return { ...lease };
    },
    renewLease(leaseId, fencingToken, customTtlMs = ttlMs) {
      for (const [deviceId, lease] of activeLeases.entries()) {
        if (lease.leaseId === leaseId) {
          if (lease.fencingToken !== fencingToken || lease.expiresAt <= nowFn()) {
            activeLeases.delete(deviceId);
            throw new MobileError(ERROR_CODES.LEASE_EXPIRED, 'Lease expired or fencingToken mismatch');
          }
          lease.expiresAt = nowFn() + Math.max(1000, customTtlMs);
          return { ...lease };
        }
      }
      throw new MobileError(ERROR_CODES.LEASE_EXPIRED, 'Lease not found or expired');
    },
    assertLease(ctx) {
      if (!ctx?.deviceId || !ctx?.leaseId || !Number.isInteger(ctx?.fencingToken)) {
        throw new MobileError(ERROR_CODES.LEASE_EXPIRED, 'Missing lease context');
      }
      if (quarantined.has(ctx.deviceId)) {
        throw new MobileError(ERROR_CODES.RECOVERY_REQUIRED, 'Device is quarantined');
      }
      if (humanOverrides.has(ctx.deviceId)) {
        throw new MobileError(ERROR_CODES.HUMAN_OVERRIDE, 'Human override active');
      }
      purgeExpired(ctx.deviceId);
      const current = activeLeases.get(ctx.deviceId);
      const latestToken = fencingTokens.get(ctx.deviceId) || 0;
      if (!current || current.leaseId !== ctx.leaseId || current.fencingToken !== ctx.fencingToken || ctx.fencingToken < latestToken) {
        throw new MobileError(ERROR_CODES.LEASE_EXPIRED, 'Lease invalid, expired, or superseded by newer fencingToken');
      }
      return { ...current };
    },
    revokeLease(deviceId, reason = 'revoked') {
      const had = activeLeases.get(deviceId) || null;
      activeLeases.delete(deviceId);
      const nextToken = (fencingTokens.get(deviceId) || 0) + 1;
      fencingTokens.set(deviceId, nextToken);
      return { deviceId, revoked: Boolean(had), previousJobId: had?.jobId || null, fencingToken: nextToken, reason };
    },
    releaseLease(ctx) {
      if (!ctx?.deviceId || !ctx?.leaseId) return false;
      const current = activeLeases.get(ctx.deviceId);
      if (current && current.leaseId === ctx.leaseId && current.fencingToken === ctx.fencingToken) {
        activeLeases.delete(ctx.deviceId);
        return true;
      }
      return false;
    }
  };
}
