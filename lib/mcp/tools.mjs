import { ERROR_CODES, MobileError } from '../drivers/device-driver.mjs';
import { getToolsForRole } from './schemas.mjs';

export const MAX_MCP_TEXT_CHARS = 8000;

export function formatMcpEnvelope({ ok, code, requestId, data = {}, elapsedMs = 0 }) {
  const payload = { ok: Boolean(ok), code: String(code || (ok ? 'OK' : 'ERROR')), requestId, data, elapsedMs };
  let text = JSON.stringify(payload);
  if (text.length > MAX_MCP_TEXT_CHARS) {
    // Field-level deterministic trim so JSON is always valid and strictly under 8000 chars
    const trimmed = {
      ok: payload.ok,
      code: payload.code,
      requestId: payload.requestId,
      truncated: true,
      elapsedMs: payload.elapsedMs,
      data: typeof data === 'object' && data !== null ? { summary: 'payload trimmed to 8000 char budget' } : {}
    };
    text = JSON.stringify(trimmed);
  }
  return {
    content: [{ type: 'text', text }],
    isError: !ok
  };
}

function assertAllowedKeys(obj, schema) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Tool arguments must be a JSON object');
  }
  const allowed = new Set(Object.keys(schema.properties || {}));
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Unexpected argument property: ${k}`);
    }
  }
  for (const req of schema.required || []) {
    if (obj[req] === undefined || obj[req] === null) {
      throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Missing required property: ${req}`);
    }
  }
}

export function createMcpToolDispatcher({ broker, role = 'all', ownerId = 'default' }) {
  const allowedTools = new Map(getToolsForRole(role).map(t => [t.name, t]));

  return {
    listTools() {
      return [...allowedTools.values()].map(t => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema
      }));
    },
    async callTool(name, args = {}, requestId = 'req_0') {
      const t0 = Date.now();
      try {
        const schema = allowedTools.get(name);
        if (!schema) {
          throw new MobileError(ERROR_CODES.APP_DENIED, `Tool ${name} is not permitted for role=${role}`);
        }
        assertAllowedKeys(args || {}, schema.inputSchema);

        let result;
        if (name === 'mobile_devices') {
          result = await broker.listDevices({ refresh: Boolean(args?.refresh) });
          return formatMcpEnvelope({ ok: true, code: ERROR_CODES.OK, requestId, data: result, elapsedMs: Date.now() - t0 });
        }
        if (name === 'mobile_observe') {
          result = await broker.observeDevice({
            deviceId: args.device,
            ownerId,
            mode: args.mode,
            target: args.target || null,
            timeoutMs: args.timeoutMs || 5000
          });
          return formatMcpEnvelope({ ok: true, code: ERROR_CODES.OK, requestId, data: result, elapsedMs: Date.now() - t0 });
        }
        if (name === 'mobile_action') {
          result = await broker.submitAction({
            deviceId: args.device,
            ownerId,
            idempotencyKey: args.idempotencyKey,
            gateId: args.gateId || null,
            plan: args.plan
          });
          return formatMcpEnvelope({
            ok: result.ok !== false,
            code: result.code || ERROR_CODES.OK,
            requestId,
            data: result.data,
            elapsedMs: Date.now() - t0
          });
        }
        if (name === 'mobile_status') {
          result = broker.getJobStatus({ jobId: args.jobId, ownerId });
          return formatMcpEnvelope({ ok: true, code: ERROR_CODES.OK, requestId, data: result, elapsedMs: Date.now() - t0 });
        }
        if (name === 'mobile_stop') {
          result = await broker.stopJob({ jobId: args.jobId, ownerId });
          return formatMcpEnvelope({ ok: true, code: ERROR_CODES.STOP_REQUESTED, requestId, data: result, elapsedMs: Date.now() - t0 });
        }
        throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, `Unknown tool: ${name}`);
      } catch (err) {
        const code = err instanceof MobileError ? err.code : ERROR_CODES.CAPABILITY_UNAVAILABLE;
        const message = err instanceof MobileError ? err.message : 'Internal mobile broker error';
        return formatMcpEnvelope({
          ok: false,
          code,
          requestId,
          data: { message: String(message).slice(0, 200) },
          elapsedMs: Date.now() - t0
        });
      }
    }
  };
}
