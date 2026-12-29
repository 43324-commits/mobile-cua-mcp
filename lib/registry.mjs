import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AndroidAdbDriver } from './drivers/android-adb.mjs';
import { AndroidBridgeDriver } from './drivers/android-bridge.mjs';
import { AndroidAutoRouterDriver } from './drivers/android-router.mjs';
import { IosBridgeDriver } from './drivers/ios-bridge.mjs';
import { ERROR_CODES, MobileError } from './drivers/device-driver.mjs';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');

function readJsonFile(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function loadDeviceConfig(rootDir = ROOT_DIR) {
  const localPath = join(rootDir, 'config', 'devices.local.json');
  const examplePath = join(rootDir, 'config', 'devices.example.json');
  const filePath = existsSync(localPath) ? localPath : examplePath;
  return readJsonFile(filePath);
}

export function loadAppCatalog(rootDir = ROOT_DIR) {
  const path = join(rootDir, 'config', 'app-catalog.json');
  return existsSync(path) ? readJsonFile(path) : {};
}

export function createDeviceRegistry({ rootDir = ROOT_DIR, runtimeDir = join(rootDir, 'runtime'), devicesConfig = null, driverFactory = null } = {}) {
  const cfg = devicesConfig || loadDeviceConfig(rootDir);
  const appCatalog = loadAppCatalog(rootDir);
  const drivers = new Map();

  for (const item of cfg.devices || []) {
    if (!item?.id || !item?.platform) continue;
    let driver;
    if (typeof driverFactory === 'function') {
      driver = driverFactory(item);
    } else if (item.platform === 'android') {
      const config = { ...item, runtimeDir };
      if (item.transport === 'tailscale-bridge') {
        driver = new AndroidBridgeDriver(config);
      } else if (item.transport === 'auto' || item.bridge?.url || item.bridgeUrl) {
        driver = new AndroidAutoRouterDriver(config);
      } else {
        driver = new AndroidAdbDriver(item);
      }
    } else if (item.platform === 'ios') {
      driver = new IosBridgeDriver(item);
    } else {
      continue;
    }
    drivers.set(item.id, driver);
  }

  return {
    rootDir,
    brokerConfig: cfg.broker || { host: '127.0.0.1', port: 19860 },
    listIds() {
      return [...drivers.keys()];
    },
    listMeta() {
      return [...drivers].map(([id, driver]) => ({
        id, platform: driver.platform, transport: driver.transport,
        activeTransport: driver.activeTransport || driver.transport
      }));
    },
    getDriver(deviceId) {
      const drv = drivers.get(deviceId);
      if (!drv) {
        throw new MobileError(ERROR_CODES.DEVICE_OFFLINE, `Unknown device alias: ${deviceId}`);
      }
      return drv;
    },
    resolveAppId(logicalApp, platform) {
      if (!logicalApp || typeof logicalApp !== 'string') {
        throw new MobileError(ERROR_CODES.INVALID_ARGUMENT, 'Missing app identifier');
      }
      const mapped = appCatalog?.[logicalApp]?.[platform];
      return mapped || logicalApp;
    },
    async closeAll() {
      await Promise.allSettled([...drivers.values()].map(d => d.disconnect()));
    }
  };
}
