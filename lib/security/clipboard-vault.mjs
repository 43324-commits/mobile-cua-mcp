import { randomBytes } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { ERROR_CODES, MobileError } from '../drivers/device-driver.mjs';

const FORBIDDEN_FILE_RE = /(?:^\.env|credentials|secret|token|id_rsa|id_ed25519|\.pem$|\.key$|\.pfx$|\.p12$|cookies|keystore|vault\.db)/i;
const DEFAULT_TTL_MS = 60_000;
const HARD_MAX_BYTES = 4096;

export function createClipboardVault({ nowFn = () => Date.now() } = {}) {
  const entries = new Map(); // fileRef -> { path, deviceId, ownerId, expiresAt, maxBytes, consumed }

  function purge() {
    const now = nowFn();
    for (const [ref, item] of entries.entries()) {
      if (item.consumed || item.expiresAt <= now) entries.delete(ref);
    }
  }

  return {
    registerFile({ filePath, deviceId, ownerId, ttlMs = DEFAULT_TTL_MS, maxBytes = HARD_MAX_BYTES }) {
      purge();
      if (!filePath || typeof filePath !== 'string') {
        throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Invalid filePath');
      }
      const real = realpathSync(filePath);
      if (FORBIDDEN_FILE_RE.test(basename(real)) || FORBIDDEN_FILE_RE.test(real)) {
        throw new MobileError(ERROR_CODES.APP_DENIED, 'Credential/secret files are forbidden in clipboard vault');
      }
      const st = statSync(real);
      const limit = Math.min(Math.max(Number(maxBytes) || HARD_MAX_BYTES, 1), HARD_MAX_BYTES);
      if (!st.isFile() || st.size > limit) {
        throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Vault file must be a regular file <= ${limit} bytes`);
      }
      const fileRef = `vault_${randomBytes(4).toString('hex')}`;
      entries.set(fileRef, {
        path: real,
        deviceId: String(deviceId),
        ownerId: String(ownerId),
        maxBytes: limit,
        expiresAt: nowFn() + Math.min(Math.max(ttlMs, 5000), 300_000),
        consumed: false
      });
      return { fileRef, bytes: st.size, expiresAt: entries.get(fileRef).expiresAt };
    },
    async consumeAndWrite({ fileRef, deviceId, ownerId, driver, ctx }) {
      purge();
      const item = entries.get(fileRef);
      if (!item || item.consumed || item.expiresAt <= nowFn()) {
        throw new MobileError(ERROR_CODES.GATE_EXPIRED, 'Clipboard fileRef invalid or expired');
      }
      if (item.deviceId !== deviceId || item.ownerId !== ownerId) {
        throw new MobileError(ERROR_CODES.APP_DENIED, 'Clipboard fileRef scope mismatch');
      }
      item.consumed = true;
      entries.delete(fileRef);
      const buf = Buffer.from(readFileSync(item.path));
      try {
        if (buf.length > item.maxBytes) {
          throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Vault file exceeded maxBytes');
        }
        await driver.setClipboard(buf, ctx);
        return { ok: true, bytes: buf.length };
      } finally {
        buf.fill(0);
      }
    }
  };
}
