/**
 * Fake browser + VITURE Web SDK 2.4.2, reproducing the behaviour read in its shipped JS wrapper:
 * - onPose starts a requestAnimationFrame loop guarded only by a per-device flag, re-reading one shared slot;
 * - the slot belongs to the WASM module, so it outlives a session;
 * - nothing reacts to an unplug: isConnected stays true and the loop keeps delivering;
 * - disconnect() returns early if connect() failed half-way, leaving HID interfaces open;
 * - only one asynchronous SDK command may run at a time.
 */
import type { HidDeviceLike, HidLike, HidReportEvent, SdkDevice, SdkPose, SdkRuntime } from '../src/live/sdk-types.ts';

export class FakeBrowser {
  now = 0;
  private callbacks: (() => void)[] = [];
  requestAnimationFrame = (cb: () => void): void => { this.callbacks.push(cb); };
  frame(dt = 1000 / 60): void {
    this.now += dt;
    const run = this.callbacks;
    this.callbacks = [];
    for (const cb of run) cb();
  }
  get pendingLoops(): number { return this.callbacks.length; }
}

export class FakeHidDevice implements HidDeviceLike {
  readonly vendorId = 0x35ca;
  readonly productId: number;
  readonly collections: HidDeviceLike['collections'];
  opened = false;
  oninputreport: ((e: HidReportEvent) => void) | null = null;
  readonly listeners = new Set<(e: HidReportEvent) => void>();
  constructor(role: 'imu' | 'control' | 'both', productId = 0x101d) {
    this.productId = productId;
    this.collections = [{ outputReports: role === 'imu' ? [] : [{}], featureReports: [] }];
  }
  addEventListener(_: 'inputreport', f: (e: HidReportEvent) => void): void { this.listeners.add(f); }
  removeEventListener(_: 'inputreport', f: (e: HidReportEvent) => void): void { this.listeners.delete(f); }
  async close(): Promise<void> { this.opened = false; }
  report(bytes: number, timeStamp: number): void {
    const e: HidReportEvent = { reportId: 0, timeStamp, data: { byteLength: bytes } };
    this.oninputreport?.(e);
    for (const f of this.listeners) f(e);
  }
}

export class FakeHid implements HidLike {
  devices: FakeHidDevice[] = [new FakeHidDevice('imu'), new FakeHidDevice('control')];
  private readonly listeners = new Set<(e: { device: HidDeviceLike }) => void>();
  async getDevices(): Promise<HidDeviceLike[]> { return this.devices; }
  addEventListener(_: 'disconnect', f: (e: { device: HidDeviceLike }) => void): void { this.listeners.add(f); }
  removeEventListener(_: 'disconnect', f: (e: { device: HidDeviceLike }) => void): void { this.listeners.delete(f); }
  get listenerCount(): number { return this.listeners.size; }
  unplug(): void {
    const gone = this.devices;
    this.devices = [];
    for (const d of gone) { d.opened = false; for (const f of [...this.listeners]) f({ device: d }); }
  }
}

export class FakeSdk implements SdkRuntime {
  readonly version = '2.4.2';
  readonly slot = { q: [0, 0, 0, 0] };
  readonly log: string[] = [];
  readonly created: FakeSdkDevice[] = [];
  busy = false;
  overlaps = 0;
  /** Failure or hang injected into the next matching command. */
  fail: 'picker' | 'half-open' | 'open_imu' | 'hang-disconnect' | null = null;
  supported = new Set([0, 1, 2, 3]);
  readonly browser: FakeBrowser;
  readonly hid: FakeHid;
  constructor(browser: FakeBrowser, hid: FakeHid) { this.browser = browser; this.hid = hid; }
  createDevice(): SdkDevice { const d = new FakeSdkDevice(this); this.created.push(d); return d; }
  async command(name: string): Promise<void> {
    if (this.busy) this.overlaps++;
    this.busy = true;
    this.log.push(name);
    for (let i = 0; i < 3; i++) await Promise.resolve();
    this.busy = false;
  }
}

class FakeSdkDevice implements SdkDevice {
  isConnected = false;
  productName = '';
  deviceType = -1;
  handlers = 0;
  private running = false;
  private readonly sdk: FakeSdk;
  constructor(sdk: FakeSdk) { this.sdk = sdk; }
  async connect(): Promise<void> {
    await this.sdk.command('connect');
    if (this.sdk.fail === 'picker') { this.sdk.fail = null; throw new Error('WebHID: no device selected'); }
    for (const d of this.sdk.hid.devices) { d.opened = true; d.oninputreport = () => { this.handlers++; }; }
    if (this.sdk.fail === 'half-open') { this.sdk.fail = null; throw new Error('xr_device_provider_start failed: -3'); }
    this.isConnected = true;
    this.productName = 'Pro';
    this.deviceType = 0;
  }
  supportsImuFrequency(f: number, mode: number): boolean { return mode === 1 && this.sdk.supported.has(f); }
  async onPose(cb: (p: SdkPose) => void, frequency: number): Promise<void> {
    if (this.running) return;
    await this.sdk.command(`onPose(${frequency})`);
    if (this.sdk.fail === 'open_imu') { this.sdk.fail = null; throw new Error('open_imu(POSE) failed (ret=-3)'); }
    this.running = true;
    const loop = (): void => {
      if (!this.running) return;
      const [qw, qx, qy, qz] = this.sdk.slot.q as [number, number, number, number];
      cb({ roll: 1, pitch: 2, yaw: 3, qw, qx, qy, qz });
      this.sdk.browser.requestAnimationFrame(loop);
    };
    this.sdk.browser.requestAnimationFrame(loop);
  }
  async offPose(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    await this.sdk.command('offPose');
  }
  async disconnect(): Promise<void> {
    if (!this.isConnected) return;
    await this.offPose();
    await this.sdk.command('disconnect');
    if (this.sdk.fail === 'hang-disconnect') { this.sdk.fail = null; await new Promise(() => {}); }
    for (const d of this.sdk.hid.devices) { d.oninputreport = null; d.opened = false; }
    this.isConnected = false;
  }
}
