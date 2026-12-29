import http from 'node:http';
import { ERROR_CODES, MobileError } from '../drivers/device-driver.mjs';
import { createMcpToolDispatcher } from '../mcp/tools.mjs';
import { authenticateRole } from './auth.mjs';

const MAX_BODY_BYTES = 128 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!total) { resolve({}); return; }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Invalid JSON body'));
      }
    });
    req.on('error', () => reject(new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Request stream error')));
  });
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(payload.length),
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

export function createBrokerHttpServer({ broker, tokens, host = '127.0.0.1', port = 19860 }) {
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error('Broker HTTP server must bind to loopback only');
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${port}`);
    const method = req.method || 'GET';

    try {
      if (method === 'GET' && url.pathname === '/v1/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'mobile-cua-mcp',
          port,
          devices: broker.getQuickHealth()
        });
        return;
      }

      const token = String(req.headers['x-broker-token'] || '');
      const auth = authenticateRole(token, tokens, { allowAnonymousLoopback: false });
      if (!auth) {
        sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED', message: 'Valid X-Broker-Token required' });
        return;
      }
      const ownerId = String(req.headers['x-owner-id'] || auth.ownerId).slice(0, 64);

      if (method === 'POST' && url.pathname === '/v1/mcp/tools/list') {
        const effectiveRole = auth.role === 'admin' ? String(req.headers['x-mcp-role'] || 'all') : auth.role;
        const dispatcher = createMcpToolDispatcher({ broker, role: effectiveRole, ownerId });
        sendJson(res, 200, { ok: true, tools: dispatcher.listTools() });
        return;
      }

      if (method === 'POST' && url.pathname === '/v1/mcp/tools/call') {
        const body = await readJsonBody(req);
        const effectiveRole = auth.role === 'admin' ? String(req.headers['x-mcp-role'] || 'all') : auth.role;
        const dispatcher = createMcpToolDispatcher({ broker, role: effectiveRole, ownerId });
        const result = await dispatcher.callTool(body.name, body.arguments || {}, body.requestId || 'req_http');
        sendJson(res, 200, result);
        return;
      }

      if (auth.role !== 'admin') {
        sendJson(res, 403, { ok: false, code: 'APP_DENIED', message: 'Admin token required for control plane endpoints' });
        return;
      }

      if (method === 'GET' && url.pathname === '/v1/gates') {
        const status = url.searchParams.get('status') || null;
        sendJson(res, 200, { ok: true, gates: broker.approvalManager.listGates({ status }) });
        return;
      }

      if (method === 'POST' && url.pathname === '/v1/gates/resolve') {
        const body = await readJsonBody(req);
        const out = await broker.resolveGateAndResume({
          gateId: body.gateId,
          decision: body.decision,
          note: body.note || ''
        });
        sendJson(res, 200, { ok: true, ...out });
        return;
      }

      if (method === 'POST' && url.pathname === '/v1/clipboard/register') {
        const body = await readJsonBody(req);
        const rec = broker.clipboardVault.registerFile({
          filePath: body.filePath,
          deviceId: body.deviceId,
          ownerId: body.ownerId || ownerId,
          ttlMs: body.ttlMs,
          maxBytes: body.maxBytes
        });
        sendJson(res, 200, { ok: true, ...rec });
        return;
      }

      if (method === 'POST' && url.pathname === '/v1/emergency-stop') {
        const body = await readJsonBody(req);
        const out = await broker.emergencyStopDevice(body.deviceId, body.reason || 'Admin emergency stop');
        sendJson(res, 200, { ok: true, ...out });
        return;
      }

      if (method === 'POST' && url.pathname === '/v1/device/resume-override') {
        const body = await readJsonBody(req);
        const out = broker.clearDeviceOverride(body.deviceId);
        sendJson(res, 200, { ok: true, ...out });
        return;
      }

      sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Endpoint not found' });
    } catch (err) {
      const code = err instanceof MobileError ? err.code : ERROR_CODES.CAPABILITY_UNAVAILABLE;
      const status = code === ERROR_CODES.INVALID_ARGUMENT ? 400
        : code === ERROR_CODES.APP_DENIED ? 403
        : code === ERROR_CODES.DEVICE_BUSY ? 409
        : 500;
      sendJson(res, status, { ok: false, code, message: String(err?.message || 'Broker error').slice(0, 200) });
    }
  });

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          resolve({ host, port: typeof addr === 'object' && addr ? addr.port : port });
        });
      });
    },
    stop() {
      return new Promise((resolve) => server.close(() => resolve()));
    }
  };
}
