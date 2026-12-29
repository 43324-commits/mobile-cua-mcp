import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const FORBIDDEN_FIELDS = new Set(['png', 'image', 'screenshot', 'base64', 'clipboard', 'ocrText', 'uiXml', 'serial', 'udid', 'token']);

export function createAuditLogger({ runtimeDir }) {
  mkdirSync(runtimeDir, { recursive: true });
  const logPath = join(runtimeDir, 'audit.jsonl');

  return {
    logPath,
    record(event, payload = {}) {
      const safe = { ts: new Date().toISOString(), event: String(event) };
      for (const [k, v] of Object.entries(payload || {})) {
        if (FORBIDDEN_FIELDS.has(k) || v === undefined) continue;
        if (typeof v === 'string') safe[k] = v.slice(0, 200);
        else if (typeof v === 'number' || typeof v === 'boolean' || v === null) safe[k] = v;
      }
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, JSON.stringify(safe) + '\n', { encoding: 'utf8', mode: 0o600 });
    }
  };
}
