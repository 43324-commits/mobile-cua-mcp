import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function loadOrCreateBrokerTokens(runtimeDir) {
  const tokenFile = join(runtimeDir, 'broker-tokens.json');
  let tokens = {};
  if (existsSync(tokenFile)) {
    try { tokens = JSON.parse(readFileSync(tokenFile, 'utf8')); } catch {
      throw new Error('Cannot read broker token file');
    }
    if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
      throw new Error('Invalid broker token file');
    }
  }
  const missing = ['admin', 'control', 'perception', 'iosBridge', 'androidBridge']
    .filter(key => typeof tokens[key] !== 'string' || !tokens[key].trim());
  if (!missing.length) return tokens;
  for (const key of missing) tokens[key] = randomBytes(24).toString('hex');
  mkdirSync(dirname(tokenFile), { recursive: true });
  // Replace atomically so readers never see a partial migration or inherit an old file mode.
  const temp = tokenFile + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(tokens, null, 2), { flag: 'wx', mode: 0o600 });
    renameSync(temp, tokenFile);
  } finally {
    rmSync(temp, { force: true });
  }
  return tokens;
}

export function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function authenticateRole(headerToken, tokens, { allowAnonymousLoopback = false } = {}) {
  if (!headerToken) {
    return allowAnonymousLoopback ? { role: 'all', ownerId: 'local' } : null;
  }
  if (safeTokenEqual(headerToken, tokens.admin)) return { role: 'admin', ownerId: 'admin' };
  if (safeTokenEqual(headerToken, tokens.control)) return { role: 'control', ownerId: 'control' };
  if (safeTokenEqual(headerToken, tokens.perception)) return { role: 'perception', ownerId: 'perception' };
  return null;
}
