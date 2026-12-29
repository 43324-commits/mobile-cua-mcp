import { ERROR_CODES, MobileError } from './drivers/device-driver.mjs';

const MAX_QUEUE_PER_DEVICE = 16;
const DEFAULT_QUEUE_TIMEOUT_MS = 60_000;

export function createDeviceScheduler({
  maxQueuePerDevice = MAX_QUEUE_PER_DEVICE,
  queueTimeoutMs = DEFAULT_QUEUE_TIMEOUT_MS
} = {}) {
  const queues = new Map(); // deviceId -> { running: boolean, items: Array }

  function getLane(deviceId) {
    let lane = queues.get(deviceId);
    if (!lane) {
      lane = { running: false, items: [] };
      queues.set(deviceId, lane);
    }
    return lane;
  }

  async function drain(deviceId) {
    const lane = getLane(deviceId);
    if (lane.running) return;
    lane.running = true;
    try {
      while (lane.items.length > 0) {
        const entry = lane.items.shift();
        if (entry.cancelled) continue;
        if (entry.timer) clearTimeout(entry.timer);
        try {
          const result = await entry.fn();
          entry.resolve(result);
        } catch (err) {
          entry.reject(err);
        }
      }
    } finally {
      lane.running = false;
    }
  }

  return {
    enqueue(deviceId, jobId, fn, { timeoutMs = queueTimeoutMs } = {}) {
      const lane = getLane(deviceId);
      if (lane.items.length >= maxQueuePerDevice) {
        return Promise.reject(new MobileError(ERROR_CODES.DEVICE_BUSY, `Queue full for device ${deviceId} (max ${maxQueuePerDevice})`));
      }
      return new Promise((resolve, reject) => {
        const entry = { jobId, fn, resolve, reject, cancelled: false, timer: null };
        if (timeoutMs > 0) {
          entry.timer = setTimeout(() => {
            entry.cancelled = true;
            const idx = lane.items.indexOf(entry);
            if (idx >= 0) lane.items.splice(idx, 1);
            reject(new MobileError(ERROR_CODES.DEVICE_BUSY, `Queue wait timeout for device ${deviceId}`));
          }, timeoutMs);
          entry.timer.unref?.();
        }
        lane.items.push(entry);
        void drain(deviceId);
      });
    },
    cancelQueued(deviceId, jobId) {
      const lane = queues.get(deviceId);
      if (!lane) return false;
      const idx = lane.items.findIndex(e => e.jobId === jobId);
      if (idx < 0) return false;
      const [entry] = lane.items.splice(idx, 1);
      entry.cancelled = true;
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new MobileError(ERROR_CODES.STOP_REQUESTED, 'Queued job cancelled'));
      return true;
    },
    getQueueStats(deviceId) {
      const lane = queues.get(deviceId);
      return {
        deviceId,
        running: Boolean(lane?.running),
        queued: lane ? lane.items.length : 0
      };
    }
  };
}
