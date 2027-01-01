/** A simulated adapter and page on one true timeline, with separate clocks. Tests can compare every estimate with the truth. */
import { DEFAULT_CONFIG, TICK_MS, type W0Config } from '../src/core/config.ts';
import { fromZyx } from '../src/core/quaternion.ts';
import type { EngineInput, PoseInput } from '../src/core/types.ts';
import { AdapterSource, type SocketLike } from '../src/live/adapter-source.ts';
import { Diagnostic } from '../src/record/diagnostic.ts';

const INFO = { createdUtc: '2026-01-01T00:00:00.000Z', stationary: false, load: 'minimal' as const, environment: { userAgent: 'test', crossOriginIsolated: true, devicePixelRatio: 1, screen: [1, 1] as const } };
const SAMPLE_MS = 5;

export class World {
  /** True time in ms. The page clock is true time + pageAhead; the host clock is hostOffset + true time, plus drift. */
  t = 1000;
  pageAhead = 0;
  deviceOffset = 9_007_199_254_740;
  hostOffset = 9_007_199_254_740; // ms: in ns beyond the exact range of a JavaScript number
  driftPpm = 0;
  up = 0.2;
  down = 0.2;
  jitter = 0;
  answers = true;
  sensor = true;
  blocked = false;
  yaw = 0;
  kind = 'synthetic';
  /** Extra fields of samples messages, and a last change to each message. */
  decorate: (m: Record<string, unknown>) => unknown = (m) => m;

  readonly run: Diagnostic;
  readonly source: AdapterSource;
  readonly sent: Record<string, unknown>[] = [];
  readonly poses: { input: PoseInput; truth: number }[] = [];
  readonly inputs: EngineInput[] = [];
  readonly notes: string[] = [];
  acked = 0;
  rows = 0;
  closed: number | null = null;
  socket: SocketLike | null = null;
  private inbox: { due: number; text: string }[] = []; // to the page, in order
  private outbox: { due: number; text: string }[] = []; // to the adapter
  private seq = 0;
  private readonly madeAt = new Map<number, number>(); // seq -> true production time
  private rand = 0.5;
  private steps = 0;

  constructor(cfg: W0Config = DEFAULT_CONFIG) {
    this.run = new Diagnostic({ ...cfg, flags: { ...cfg.flags, tauJumpDeg: 180 } }, INFO);
    this.source = new AdapterSource({
      now: () => this.page(),
      open: () => {
        const s: SocketLike = { onopen: null, onmessage: null, onclose: null, send: (text) => this.toAdapter(text), close: () => { this.closed = this.t; this.socket = null; } };
        this.socket = s;
        return s;
      },
      push: (i) => {
        this.inputs.push(i);
        if (i.type === 'pose') this.poses.push({ input: i, truth: this.madeAt.get(i.production!.seq)! + this.pageAhead });
        this.run.push(i);
      },
      verdict: () => this.run.engine.last?.valid ?? null,
      note: (s) => this.notes.push(s),
      onChange: () => {},
    });
  }

  page(): number { return this.t + this.pageAhead; }
  host(t = this.t): number { return this.hostOffset + t * (1 + this.driftPpm / 1e6); }
  ns(ms: number): string { return String(BigInt(Math.round(ms * 1e3)) * 1000n); }

  connect(): this {
    this.source.start(8765, 'token');
    this.socket!.onopen!();
    return this;
  }

  /** The adapter's side of the connection goes away. */
  drop(code = 1006, reason = ''): void { const s = this.socket; this.socket = null; s?.onclose?.({ code, reason }); }

  send(m: object, delay = this.down): void {
    this.rand = (this.rand * 16807 + 0.1234) % 1;
    const due = Math.max(this.t + delay + this.rand * this.jitter, this.inbox.at(-1)?.due ?? 0);
    this.inbox.push({ due, text: JSON.stringify(m) });
  }
  raw(text: string): void { this.socket?.onmessage?.({ data: text }); }

  private toAdapter(text: string): void {
    this.rand = (this.rand * 16807 + 0.1234) % 1;
    this.outbox.push({ due: this.t + this.up + this.rand * this.jitter, text });
  }

  private serve(text: string): void {
    const m = JSON.parse(text) as Record<string, unknown>;
    this.sent.push(m);
    if (m['type'] === 'hello') {
      this.send({ type: 'welcome', version: 1, source: this.kind, diagnostics: false });
      this.stream();
    } else if (m['type'] === 'ping' && this.answers) this.send({ type: 'pong', t0: m['t0'], host: this.ns(this.host()) });
    else if (m['type'] === 'ack') this.acked += m['n'] as number;
  }

  stream(connection = 1): void { this.send({ type: 'stream_start', connection, requested_hz: 240, selected_hz: 240, sample_interval_ms: SAMPLE_MS }); }

  sample(): void {
    const made = this.t - 0.1;
    this.madeAt.set(this.seq, made);
    this.rows++;
    this.send(this.decorate({
      type: 'samples', sent: this.ns(this.host()),
      rows: [[this.seq++, this.ns(this.deviceOffset + Math.round(this.t / SAMPLE_MS) * SAMPLE_MS), this.ns(this.host(made)), ...fromZyx(100 + this.yaw, 0, 0)]],
    }) as object);
  }

  /** Runs everything in steps of 0.5 ms of true time. */
  run_(ms: number): void {
    for (let i = 0; i < ms * 2; i++) {
      this.t += 0.5;
      this.steps++;
      if (this.sensor && this.socket && this.steps % (SAMPLE_MS * 2) === 0 && this.sent.length) this.sample();
      while (this.outbox[0] && this.outbox[0].due <= this.t) this.serve(this.outbox.shift()!.text);
      if (this.blocked) continue;
      while (this.inbox[0] && this.inbox[0].due <= this.t) this.raw(this.inbox.shift()!.text);
      if (this.steps % (TICK_MS * 2) === 0) this.tick();
    }
  }
  tick(): void {
    this.source.check(this.page());
    this.run.push({ type: 'tick', t: this.page() });
  }

  /** Nothing runs for `ms`; the clocks move as told. */
  sleep(ms: number, clocks: { page: boolean; host: boolean }): void {
    this.t += ms;
    if (!clocks.page) this.pageAhead -= ms;
    if (!clocks.host) this.hostOffset -= ms;
  }

  /** Connected, calibrated and holding G. */
  holding(): this {
    this.connect();
    this.run_(300);
    this.run.push({ type: 'command', t: this.page(), command: 'capture_neutral' });
    this.run_(3200);
    this.yaw = 13;
    this.run_(300);
    return this;
  }
  get active(): string | null { return this.run.engine.status(this.page()).active; }
  reasons(): readonly string[] { return this.run.engine.status(this.page()).reasons; }
  events(type: string): (string | null)[] { return this.run.events.filter((e) => e.event.type === type).map((e) => e.event.reason); }
}
