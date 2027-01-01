import { DEFAULT_CONFIG, type W0Config } from '../src/core/config.ts';
import { Engine, type EngineEvent } from '../src/core/engine.ts';
import { fromZyx } from '../src/core/quaternion.ts';
import type { Command, Production, Quat, SourceInfo } from '../src/core/types.ts';

export const YAW = { C: 31, G: 13, Am: -13, F: -31, neutral: 0 } as const;
export const FRAME = 1000 / 60;
export const SAMPLE_MS = 5;

export const source = (productionIds: boolean): SourceInfo =>
  ({
    kind: 'synthetic', label: 'test', productionIds, delivery: 'snapshot', sampleIntervalMs: productionIds ? SAMPLE_MS : null,
    requestedHz: 240, selectedHz: 240,
  });

/**
 * Drives the engine frame by frame with an explicit device model: the sensor measures every SAMPLE_MS while
 * `sensorLive`, and the SDK slot follows the sensor while `sdkLive`. Frames show whatever the slot holds.
 */
export class Rig {
  readonly engine: Engine;
  readonly events: EngineEvent[] = [];
  t = 1000;
  session = 0;
  sensorLive = true;
  sdkLive = true;
  /** Tiny per-measurement change, as a real sensor shows; 0 gives bit-identical held poses. */
  noiseDeg = 0;
  yaw = 0;
  readonly delivered: Quat[] = [];
  private readonly ids: boolean;
  private lastTick = 0;
  private count = 0;
  private slot: { q: Quat; production: Production } = { q: [0, 0, 0, 0], production: { seq: -1, tMs: 0 } };

  constructor(ids: boolean, cfg: W0Config = DEFAULT_CONFIG) {
    this.ids = ids;
    // The rig turns the head instantly. The 20 deg jump detector would rightly reject that; it has its own test.
    this.engine = new Engine({ ...cfg, flags: { ...cfg.flags, tauJumpDeg: 180 } }, (e) => this.events.push(e));
  }

  connect(): this {
    this.engine.push({ type: 'session_start', t: this.t, session: ++this.session, source: source(this.ids) });
    return this;
  }

  measure(): void {
    const tick = Math.floor(this.t / SAMPLE_MS);
    const made = tick - this.lastTick;
    this.lastTick = tick;
    if (!this.sensorLive || made === 0) return;
    this.count += made; // a paused sensor numbers nothing
    if (!this.sdkLive) return;
    const q = fromZyx(100 + this.yaw + this.noiseDeg * Math.sin(tick * 1.7), 0, 0);
    this.slot = { q, production: { seq: this.count, tMs: tick * SAMPLE_MS } };
  }

  /** One animation frame: advance time, let the sensor run, deliver the slot. */
  frame(dt = FRAME, opts: { session?: number; lateMs?: number } = {}): void {
    this.t += dt;
    this.measure();
    this.deliver(opts);
  }

  deliver(opts: { session?: number; lateMs?: number } = {}): void {
    this.delivered.push(this.slot.q);
    this.engine.push({
      type: 'pose', t: this.t, tFrame: this.t - (opts.lateMs ?? 0), session: opts.session ?? this.session,
      q: this.slot.q, sdkEuler: null, production: this.ids ? this.slot.production : null,
    });
  }

  hold(yaw: number, ms: number, dt = FRAME): void {
    this.yaw = yaw;
    for (let i = 0; i < Math.round(ms / dt); i++) this.frame(dt);
  }

  command(command: Command): void { this.engine.push({ type: 'command', t: this.t, command }); }
  hidden(hidden: boolean): void { this.engine.push({ type: 'visibility', t: this.t, hidden }); }
  tick(): void { this.engine.push({ type: 'tick', t: this.t }); }
  disconnect(reason = 'device_unplugged'): void {
    this.engine.push({ type: 'session_end', t: this.t, session: this.session, reason });
  }

  calibrate(): this {
    this.command('capture_neutral');
    this.hold(0, 3200);
    return this;
  }

  ofType(type: string): EngineEvent[] { return this.events.filter((e) => e.type === type); }
  commits(): (string | null)[] { return this.ofType('raw_commit').map((e) => e.chord); }
  releases(): (string | null)[] { return this.ofType('output_release').map((e) => e.reason); }
}
