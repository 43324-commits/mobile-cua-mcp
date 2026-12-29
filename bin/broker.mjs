#!/usr/bin/env node
/**
 * Singleton Device Broker entrypoint (loopback 127.0.0.1:19860).
 * Exclusive TCP bind prevents duplicate broker instances.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMobileBroker } from '../lib/broker.mjs';
import { loadOrCreateBrokerTokens } from '../lib/transport/auth.mjs';
import { createBrokerHttpServer } from '../lib/transport/http.mjs';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_DIR = join(ROOT_DIR, 'runtime');

async function main() {
  const broker = createMobileBroker({ rootDir: ROOT_DIR, runtimeDir: RUNTIME_DIR });
  const tokens = loadOrCreateBrokerTokens(RUNTIME_DIR);
  const host = broker.registry.brokerConfig.host || '127.0.0.1';
  const port = Number(process.env.MOBILE_CUA_BROKER_PORT || broker.registry.brokerConfig.port || 19860);

  const httpSrv = createBrokerHttpServer({ broker, tokens, host, port });
  try {
    const addr = await httpSrv.start();
    console.log(`[mobile-cua-mcp] Broker online at http://${addr.host}:${addr.port} (devices: ${broker.registry.listIds().join(', ')})`);
  } catch (err) {
    if (err?.code === 'EADDRINUSE') {
      console.error(`[mobile-cua-mcp] Broker already listening on ${host}:${port} (singleton enforced).`);
      process.exit(1);
    }
    throw err;
  }

  const shutdown = async () => {
    await httpSrv.stop();
    await broker.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[mobile-cua-mcp] Fatal broker error:', err?.message || err);
  process.exit(1);
});
