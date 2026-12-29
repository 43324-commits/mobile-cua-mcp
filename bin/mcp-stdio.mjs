#!/usr/bin/env node
/**
 * Thin MCP stdio proxy.
 * NEVER creates drivers, tunnels, or touches USB directly.
 * All requests forward to the singleton local Device Broker over 127.0.0.1:19860.
 */
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpProtocolHandler } from '../lib/mcp/protocol.mjs';
import { loadOrCreateBrokerTokens } from '../lib/transport/auth.mjs';
import { getToolsForRole } from '../lib/mcp/schemas.mjs';
import { formatMcpEnvelope } from '../lib/mcp/tools.mjs';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_DIR = join(ROOT_DIR, 'runtime');

function parseArgs(argv) {
  let role = 'control';
  let ownerId = process.env.MOBILE_CUA_OWNER_ID || `client_${process.pid}`;
  let brokerUrl = process.env.MOBILE_CUA_BROKER_URL || 'http://127.0.0.1:19860';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--role=')) role = a.slice('--role='.length);
    else if (a === '--role' && argv[i + 1]) role = argv[++i];
    else if (a.startsWith('--owner=')) ownerId = a.slice('--owner='.length);
    else if (a === '--owner' && argv[i + 1]) ownerId = argv[++i];
    else if (a.startsWith('--broker=')) brokerUrl = a.slice('--broker='.length);
  }
  if (!['control', 'perception', 'all'].includes(role)) role = 'control';
  return { role, ownerId, brokerUrl };
}

function brokerRequest(brokerUrl, path, { token, role, ownerId, body }) {
  return new Promise((resolve, reject) => {
    const u = new URL(path, brokerUrl);
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost' && u.hostname !== '::1') {
      reject(new Error('Broker URL must be loopback'));
      return;
    }
    const payload = Buffer.from(JSON.stringify(body || {}), 'utf8');
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(payload.length),
        'X-Broker-Token': token,
        'X-Owner-Id': ownerId,
        'X-Mcp-Role': role
      },
      timeout: 15_000
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch {
          reject(new Error(`Invalid JSON from broker (HTTP ${res.statusCode})`));
        }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Broker HTTP timeout')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function main() {
  const { role, ownerId, brokerUrl } = parseArgs(process.argv.slice(2));
  const tokens = loadOrCreateBrokerTokens(RUNTIME_DIR);
  const token = role === 'perception' ? tokens.perception : role === 'all' ? tokens.admin : tokens.control;

  const dispatcher = {
    listTools() {
      return getToolsForRole(role).map(t => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema
      }));
    },
    async callTool(name, args, requestId) {
      try {
        const resp = await brokerRequest(brokerUrl, '/v1/mcp/tools/call', {
          token,
          role,
          ownerId,
          body: { name, arguments: args || {}, requestId }
        });
        if (resp.body && Array.isArray(resp.body.content)) {
          return resp.body;
        }
        return formatMcpEnvelope({
          ok: false,
          code: resp.body?.code || 'CAPABILITY_UNAVAILABLE',
          requestId,
          data: { message: resp.body?.message || 'Unexpected broker response' }
        });
      } catch {
        return formatMcpEnvelope({
          ok: false,
          code: 'DEVICE_OFFLINE',
          requestId,
          data: { message: 'Device Broker is not running on loopback; start bin/broker.mjs first' }
        });
      }
    }
  };

  const handleMessage = createMcpProtocolHandler({
    serverInfo: { name: `mobile-cua-mcp-${role}`, version: '0.1.0' },
    dispatcher
  });

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
        continue;
      }
      const reply = await handleMessage(msg);
      if (reply) {
        process.stdout.write(JSON.stringify(reply) + '\n');
      }
    }
  });
}

main();
