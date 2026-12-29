import { AndroidAdbDriver } from './android-adb.mjs';
import { AndroidBridgeDriver } from './android-bridge.mjs';
import {
  BaseDeviceDriver, CAPABILITY, ERROR_CODES, MobileError, createDefaultCapabilities
} from './device-driver.mjs';

const BRIDGE = 'tailscale-bridge';
const offline = () => new MobileError(ERROR_CODES.DEVICE_OFFLINE, 'Android transport offline or changed');

function checkAbort(ctx) {
  if (ctx.signal?.aborted) throw new MobileError(ERROR_CODES.STOP_REQUESTED, 'Android routing aborted');
}

export class AndroidAutoRouterDriver extends BaseDeviceDriver {
  constructor(config = {}, dependencies = {}) {
    super({ id: config.id || 'android', platform: 'android', transport: 'auto' });
    this.adbDriver = dependencies.adbDriver ?? config.adbDriver ?? new AndroidAdbDriver(config);
    const enabled = config.bridge?.enabled !== false && (config.bridge?.url || config.bridgeUrl);
    this.bridgeDriver = dependencies.bridgeDriver ?? config.bridgeDriver ??
      (enabled ? new AndroidBridgeDriver(config) : null);
    this.adbRetryIntervalMs = Math.max(0, config.adbRetryIntervalMs ?? 3000);
    this._activeRoute = 'offline';
    this.routeEpoch = 0;
    this._lastAdbCheck = -Infinity;
    this._routing = Promise.resolve();
    this._lifetime = new AbortController();
    this._routeSignal = new AbortController();
    // BaseDeviceDriver creates a writable data property during super().
    Object.defineProperty(this, 'transport', {
      get: () => this._activeRoute === 'offline' ? 'auto' : this._activeRoute
    });
  }

  get activeTransport() { return this._activeRoute; }

  _select(route) {
    if (this._activeRoute === route) return;
    this._activeRoute = route;
    this.routeEpoch++;
    this._routeSignal.abort();
    this._routeSignal = new AbortController();
    // A frame or approval from another transport must never match by coincidence.
    this.displayEpoch++;
    this._lastDisplayKey = '';
  }

  _driver() {
    if (this._activeRoute === 'adb') return this.adbDriver;
    if (this._activeRoute === BRIDGE) return this.bridgeDriver;
    throw offline();
  }

  _context(ctx) {
    const lifetime = this._lifetime.signal;
    return { ...ctx, signal: ctx.signal ? AbortSignal.any([ctx.signal, lifetime]) : lifetime };
  }

  // Serialize only discovery and route commits. A late disconnect from an old
  // operation must not overwrite a newer route, even after an A -> B -> A cycle.
  _serialize(ctx, fn) {
    const pending = this._routing.then(() => {
      checkAbort(ctx);
      return fn();
    });
    this._routing = pending.catch(() => {});
    return pending;
  }

  async _probeDriver(driver, ctx) {
    try {
      const caps = await driver.probe(ctx);
      checkAbort(ctx);
      return caps;
    } catch (err) {
      checkAbort(ctx);
      if (![ERROR_CODES.DEVICE_OFFLINE, ERROR_CODES.DRIVER_TIMEOUT, ERROR_CODES.CAPABILITY_UNAVAILABLE].includes(err.code)) {
        throw err;
      }
      return { ...createDefaultCapabilities(), l0Online: CAPABILITY.UNAVAILABLE };
    }
  }

  async _tryBridge(ctx, fallback) {
    this._lastAdbCheck = Date.now();
    try {
      const caps = this.bridgeDriver ? await this._probeDriver(this.bridgeDriver, ctx) : fallback;
      checkAbort(ctx);
      this._select(caps?.l0Online === CAPABILITY.AVAILABLE ? BRIDGE : 'offline');
      return caps;
    } catch (err) {
      if (!ctx.signal.aborted) this._select('offline');
      throw err;
    }
  }

  async probe(ctx = {}) {
    const op = this._context(ctx);
    return this._serialize(op, async () => {
      const caps = await this._probeDriver(this.adbDriver, op);
      checkAbort(op);
      if (caps.l0Online === CAPABILITY.AVAILABLE) {
        this._select('adb');
        return caps;
      }
      return this._tryBridge(op, caps);
    });
  }

  async connect(ctx = {}) {
    const caps = await this.probe(ctx);
    if (caps.l0Online !== CAPABILITY.AVAILABLE) throw offline();
  }

  async _retryAdb(ctx) {
    const due = () => this._activeRoute === BRIDGE && Date.now() - this._lastAdbCheck >= this.adbRetryIntervalMs;
    if (!due()) return;
    await this._serialize(ctx, async () => {
      if (!due()) return;
      this._lastAdbCheck = Date.now();
      try {
        // Real ADB get-state avoids taking a screenshot on every retry.
        if (this.adbDriver instanceof AndroidAdbDriver) await this.adbDriver.connect(ctx);
        else if ((await this._probeDriver(this.adbDriver, ctx)).l0Online !== CAPABILITY.AVAILABLE) return;
        checkAbort(ctx);
        this._select('adb');
      } catch (err) {
        checkAbort(ctx);
        if (err.code === ERROR_CODES.STOP_REQUESTED) throw err;
      }
    });
  }

  _lost(epoch, ctx) {
    return this._serialize(ctx, async () => {
      if (epoch !== this.routeEpoch) return;
      if (this._activeRoute === 'adb' && this.bridgeDriver) await this._tryBridge(ctx);
      else this._select('offline');
    });
  }

  async _read(method, ctx) {
    const op = this._context(ctx);
    if (this._activeRoute === 'offline') await this.connect(op);
    else if (this._activeRoute === BRIDGE) await this._retryAdb(op);
    for (let attempt = 0; attempt < 2; attempt++) {
      checkAbort(op);
      const epoch = this.routeEpoch;
      const route = this._activeRoute;
      try {
        const result = await this._driver()[method](op);
        checkAbort(op);
        if (epoch !== this.routeEpoch) continue;
        if (method !== 'getState') return result;
        // AndroidAdbDriver.getState converts DEVICE_OFFLINE into connected:false.
        if (result.connected === false) throw offline();
        this._updateDisplayEpoch(result.width, result.height, result.orientation + ':' + result.displayEpoch);
        return { ...result, displayEpoch: this.displayEpoch };
      } catch (err) {
        if (err.code !== ERROR_CODES.DEVICE_OFFLINE) throw err;
        await this._lost(epoch, op);
        if (route !== 'adb' || this._activeRoute !== BRIDGE) throw err;
      }
    }
    throw offline();
  }

  getState(ctx = {}) { return this._read('getState', ctx); }
  capture(ctx = {}) { return this._read('capture', ctx); }
  getUiTree(ctx = {}) { return this._read('getUiTree', ctx); }

  async _write(method, args, ctx) {
    const epoch = this.routeEpoch;
    const op = this._context(ctx);
    checkAbort(op);
    try {
      const signal = AbortSignal.any([op.signal, this._routeSignal.signal]);
      return await this._driver()[method](...args, { ...op, signal });
    } catch (err) {
      if (epoch !== this.routeEpoch) throw offline();
      // The ADB gesture helpers normalize against getState(). A disconnect
      // there yields zero dimensions and therefore GUARD_UNAVAILABLE.
      if (this._activeRoute === 'adb' && err.code === ERROR_CODES.GUARD_UNAVAILABLE &&
          (method === 'tap' || method === 'drag')) {
        const state = await this.adbDriver.getState(op).catch(() => null);
        if (state?.connected === false) err = offline();
      }
      if (err.code === ERROR_CODES.DEVICE_OFFLINE) {
        // Delivery may already have occurred. Discover a route for the next
        // plan, but never resend this action (even if discovery fails).
        await this._lost(epoch, op).catch(() => {});
      }
      throw err;
    }
  }

  tap(point, holdMs, ctx = {}) { return this._write('tap', [point, holdMs], ctx); }
  drag(from, to, durationMs, ctx = {}) { return this._write('drag', [from, to, durationMs], ctx); }
  launch(appId, ctx = {}) { return this._write('launch', [appId], ctx); }
  setClipboard(bytes, ctx = {}) { return this._write('setClipboard', [bytes], ctx); }

  async subscribeHumanInput(callback, ctx = {}) {
    if (this._activeRoute !== 'adb') {
      throw new MobileError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'Hardware input monitor requires ADB');
    }
    return this.adbDriver.subscribeHumanInput(callback, {
      ...ctx, signal: AbortSignal.any([this._context(ctx).signal, this._routeSignal.signal])
    });
  }

  _cancel() {
    this._lifetime.abort();
    this._lifetime = new AbortController();
  }

  async stop(ctx = {}) {
    this._cancel();
    const drivers = [this.adbDriver];
    if (this._activeRoute === BRIDGE) drivers.push(this.bridgeDriver);
    await Promise.all(drivers.map(d => d.stop(ctx)));
  }

  async disconnect(ctx = {}) {
    this._cancel();
    this._select('offline');
    await Promise.all([this.adbDriver.disconnect(ctx), this.bridgeDriver?.disconnect(ctx)]);
  }
}
