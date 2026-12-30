/**
 * One VITURE Pro through the unmodified Web SDK 2.4.2, as isolated stream sessions.
 *
 * SDK behaviour this has to contain (read in the shipped JS wrapper; see docs/w0-report.md):
 * - SDK commands must not overlap, so every command runs through one queue;
 * - offPose() then onPose() on one device object within a frame leaves two loops running, so every session gets a
 *   new device object, and callbacks carry their session number;
 * - an unplug is not noticed by the SDK, so the HID disconnect event ends the session;
 * - a connect() that fails half-way leaves HID interfaces open, and disconnect() then does nothing.
 */
import type { EngineInput, SourceInfo } from '../core/types.ts';
import { monitorReports, type ReportRow } from './hid-monitor.ts';
import { IMU_MODE_POSE, POSE_RATES, PRO_PIDS, VITURE_VID, type HidDeviceLike, type HidLike, type SdkDevice, type SdkRuntime } from './sdk-types.ts';

export interface WebSdkDeps {
  readonly hid: HidLike;
  readonly runtime: () => Promise<SdkRuntime>;
  readonly now: () => number;
  /** Timestamp of the animation frame being run, or null outside one. */
  readonly frameTime: () => number | null;
  readonly push: (i: EngineInput) => void;
  readonly onReport: (r: ReportRow) => void;
  readonly onChange?: () => void;
  readonly cleanupTimeoutMs?: number;
}

export type SourceState = 'idle' | 'connecting' | 'streaming' | 'stopping';

interface Session { readonly id: number; readonly device: SdkDevice; readonly detach: () => void }

export class WebSdkSource {
  state: SourceState = 'idle';
  info: SourceInfo | null = null;
  /** The SDK was left in an unknown state; only a page reload gives a clean WASM module. */
  needsReload = false;
  private session: Session | null = null;
  private lastId = 0;
  /** The newest request wins: a start is refused only while the newest request is itself a start. */
  private wanted: { readonly run: boolean } = { run: false };
  private queue: Promise<unknown> = Promise.resolve();
  private readonly deps: WebSdkDeps;

  constructor(deps: WebSdkDeps) { this.deps = deps; }

  /** Must be called from a click: the SDK opens the WebHID picker. */
  start(requestedHz: number): Promise<void> {
    if (this.wanted.run) return Promise.reject(new Error('already connecting or connected'));
    const request = (this.wanted = { run: true });
    return this.enqueue(async () => {
      try {
        if (this.needsReload) throw new Error('The SDK was left in an unknown state: reload the page.');
        this.set('connecting');
        await this.open(requestedHz);
        this.set('streaming');
      } catch (e) {
        if (this.wanted === request) this.wanted = { run: false };
        this.info = null;
        this.set('idle');
        throw e;
      }
    });
  }

  /** Ends the session immediately (output released, callbacks discarded); SDK cleanup follows in the queue. */
  stop(reason: string): Promise<void> {
    this.wanted = { run: false };
    const s = this.session;
    if (!s) return this.enqueue(() => this.stopNow(reason)); // a queued start may still open one
    this.endSession(s, reason);
    this.set('stopping');
    return this.enqueue(() => this.close(s));
  }

  /** Resolves when no SDK command is running or waiting. */
  async idle(): Promise<void> { await this.queue; }

  private async stopNow(reason: string): Promise<void> {
    const s = this.session;
    if (!s) return;
    this.endSession(s, reason);
    await this.close(s);
  }

  private async close(s: Session): Promise<void> {
    this.set('stopping');
    await this.cleanUp(s.device);
    this.set('idle');
  }

  private async open(requestedHz: number): Promise<void> {
    const { hid, now, push } = this.deps;
    const runtime = await this.deps.runtime();
    checkOnePro((await hid.getDevices()).filter(isViture));
    const device = runtime.createDevice();
    try {
      await device.connect();
    } catch (e) {
      // Nothing is open if the picker was cancelled. Otherwise the SDK cannot clean up after itself.
      const open = (await hid.getDevices()).filter((d) => isViture(d) && d.opened);
      for (const d of open) { d.oninputreport = null; await d.close().catch(() => {}); }
      if (open.length) this.needsReload = true;
      throw e;
    }
    let s: Session | null = null;
    try {
      const devices = (await hid.getDevices()).filter((d) => isViture(d) && d.opened);
      checkOnePro(devices);
      const rate = POSE_RATES.find((r) => r.hz <= requestedHz && device.supportsImuFrequency(r.index, IMU_MODE_POSE));
      if (!rate) throw new Error(`no supported pose rate at or below ${requestedHz} Hz`);
      const id = ++this.lastId;
      const stopReports = monitorReports(devices, id, now, this.deps.onReport);
      const onUnplug = (e: { device: HidDeviceLike }): void => {
        if (devices.includes(e.device) && this.session?.id === id) void this.stop('device_unplugged');
      };
      hid.addEventListener('disconnect', onUnplug);
      this.info = {
        kind: 'web-sdk', label: `VITURE Web SDK ${runtime.version}, ${device.productName}`, productionIds: false, delivery: 'snapshot', sampleIntervalMs: null,
        requestedHz, selectedHz: rate.hz,
      };
      this.session = s = { id, device, detach: () => { stopReports(); hid.removeEventListener('disconnect', onUnplug); } };
      push({ type: 'session_start', t: now(), session: id, source: this.info });
      await device.onPose((p) => push({
        type: 'pose', t: now(), tFrame: this.deps.frameTime(), session: id,
        q: [p.qw, p.qx, p.qy, p.qz], sdkEuler: [p.roll, p.pitch, p.yaw],
        production: null, // the SDK documents none; callback time must not stand in for it
      }), rate.index);
      if (this.session !== s) throw new Error('disconnected while the pose stream was opening');
    } catch (e) {
      if (s && this.session === s) this.endSession(s, 'pose_stream_failed');
      await this.cleanUp(device);
      throw e;
    }
  }

  private endSession(s: Session, reason: string): void {
    this.session = null;
    this.info = null;
    s.detach();
    this.deps.push({ type: 'session_end', t: this.deps.now(), session: s.id, reason });
  }

  private async cleanUp(device: SdkDevice): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((r) => { timer = setTimeout(() => r('timeout'), this.deps.cleanupTimeoutMs ?? 5000); });
    try {
      if ((await Promise.race([device.disconnect(), timeout])) === 'timeout') this.needsReload = true;
    } catch {
      this.needsReload = true;
    } finally {
      clearTimeout(timer);
    }
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    const p = this.queue.then(job);
    this.queue = p.catch(() => {});
    return p;
  }

  private set(state: SourceState): void {
    this.state = state;
    this.deps.onChange?.();
  }
}

const isViture = (d: HidDeviceLike): boolean => d.vendorId === VITURE_VID;

/** A Pro has one combined or two separate HID interfaces. More means a second pair of glasses. */
function checkOnePro(devices: readonly HidDeviceLike[]): void {
  if (devices.some((d) => !PRO_PIDS.includes(d.productId))) throw new Error('W0 covers the VITURE Pro only: another VITURE model is connected.');
  if (devices.length > 2 || new Set(devices.map((d) => d.productId)).size > 1) throw new Error('Connect exactly one Pro: more than one is present.');
}
