/**
 * Native adapter source: turns the messages of `headmusic bridge` into engine inputs. No gesture rule lives here.
 *
 * Samples are used only while the host clock is proven to be mapped to the page clock within CLOCK.maxUncertaintyMs. That is
 * checked at every tick, every frame and every message. Otherwise control is blocked through a "clock" input and samples are
 * acknowledged but not used. If a clock jumped, the session ends: old and new production times cannot be compared.
 */
import { quantile } from '../core/stats.ts';
import type { EngineInput, Quat, SourceInfo } from '../core/types.ts';
import { CLOCK, ClockMap, precise, type ClockProblem } from './clock-map.ts';

export const PROTOCOL_VERSION = 1;
const PING_RETRY_MS = 100;
const MAX_DELAYS = 400_000;

/** The part of a WebSocket that is used. */
export interface SocketLike {
  onopen: (() => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
  onclose: ((e: { code: number; reason: string }) => void) | null;
  send(text: string): void;
  close(): void;
}

export interface AdapterDeps {
  readonly now: () => number;
  readonly open: (url: string) => SocketLike;
  readonly push: (i: EngineInput) => void;
  /** The engine's verdict on the pose just pushed; null if it was discarded. For diagnostics only. */
  readonly verdict: () => boolean | null;
  readonly note: (text: string) => void;
  readonly onChange: () => void;
}

export type AdapterState = 'idle' | 'connecting' | 'synchronising' | 'waiting' | 'streaming';

interface Row { readonly seq: number; readonly device: bigint; readonly produced: bigint; readonly q: Quat }
type Message =
  | { readonly type: 'welcome'; readonly source: string }
  | { readonly type: 'pong'; readonly t0: number; readonly host: bigint }
  | { readonly type: 'stream_start'; readonly requestedHz: number; readonly selectedHz: number; readonly intervalMs: number }
  | { readonly type: 'stream_end'; readonly reason: string }
  | { readonly type: 'samples'; readonly sent: bigint; readonly rows: readonly Row[]; readonly rx: readonly bigint[] | null; readonly flags: Readonly<Record<string, readonly string[]>> }
  | { readonly type: 'status'; readonly dropped: number };

export class AdapterSource {
  /** What the adapter and the page found, for display and the report. Control never reads it. */
  diagnostics = { samples: 0, unused: 0, dropped: 0, nativeInvalid: 0, disagreements: 0, clockLosses: 0, maxUncertaintyMs: 0, delays: [] as number[] };
  private readonly deps: AdapterDeps;
  private socket: SocketLike | null = null;
  private opened = false;
  private clock = new ClockMap();
  private stream: SourceInfo | null = null;
  private kind = '';
  private session = 0;
  private inSession = false;
  private problem: ClockProblem | null = 'not_synchronised';
  private lastCheck = 0;
  private lastPing = -Infinity;
  private answered = true;
  private deviceBase: bigint | null = null;

  constructor(deps: AdapterDeps) { this.deps = deps; }

  get state(): AdapterState {
    return !this.socket ? 'idle' : !this.opened ? 'connecting' : this.problem ? 'synchronising' : this.inSession ? 'streaming' : 'waiting';
  }

  uncertaintyMs(t: number): number { return this.clock.uncertaintyMs(t); }

  /** The address is fixed: the adapter listens on this computer only. */
  start(port: number, token: string): void {
    if (this.socket) return;
    const s = this.deps.open(`ws://127.0.0.1:${port}`);
    this.socket = s;
    this.opened = false;
    this.stream = null;
    this.diagnostics = { samples: 0, unused: 0, dropped: 0, nativeInvalid: 0, disagreements: 0, clockLosses: 0, maxUncertaintyMs: 0, delays: [] };
    this.resync();
    const current = (f: () => void): void => { if (this.socket === s) f(); };
    s.onopen = () => current(() => {
      this.opened = true;
      this.lastCheck = this.deps.now();
      s.send(JSON.stringify({ type: 'hello', version: PROTOCOL_VERSION, token }));
      this.ping();
      this.deps.onChange();
    });
    s.onmessage = (e) => current(() => this.message(e.data));
    s.onclose = (e) => current(() => {
      this.deps.note(this.opened ? `adapter disconnected${e.reason ? `: ${e.reason}` : ''}`
        : 'no connection: is "headmusic bridge" running on this port, and does it allow this page\'s address?');
      this.finish('adapter_disconnected');
    });
    this.deps.onChange();
  }

  stop(reason: string): void { if (this.socket) this.finish(reason); }

  /** To be called at every tick and frame: proves that the page runs, and enforces the clock limits without any message. */
  check(t: number): void {
    if (!this.opened) return;
    if (t - this.lastCheck > CLOCK.checkGapMs) this.clock.distrust(t); // sleep or a blocked page: the clocks may have parted
    this.lastCheck = t;
    this.update(t);
    // The previous ping was imprecise, lost or is overdue: ask again soon. Otherwise once a second.
    const wait = this.problem ? (this.answered ? 0 : PING_RETRY_MS) : this.answered ? CLOCK.pingMs : PING_RETRY_MS;
    if (t - this.lastPing > wait) this.ping();
  }

  /** One line for the log and the export, where the single delays are not kept. */
  private summary(): string {
    const { delays, ...counts } = this.diagnostics;
    const ms = (p: number): number => Number(quantile(delays, p).toFixed(3));
    return `adapter totals: ${JSON.stringify({ ...counts, ...(delays.length ? { delayAtMostMs: { p50: ms(0.5), p95: ms(0.95), p99: ms(0.99), max: ms(1) } } : {}) })}`;
  }

  // ------------------------------------------------------------------ clock
  private ping(): void {
    this.lastPing = this.deps.now();
    this.answered = false;
    this.socket!.send(JSON.stringify({ type: 'ping', t0: this.lastPing }));
  }

  private resync(): void {
    this.clock = new ClockMap();
    this.problem = 'not_synchronised';
    this.lastPing = -Infinity;
    this.answered = true;
  }

  private step(): void {
    this.deps.note('a clock jumped: the session ends and the clocks are compared anew');
    this.endSession('clock_step');
    this.resync();
  }

  private update(t: number): void {
    const problem = this.clock.problem(t);
    const was = this.problem;
    this.problem = problem;
    if (!problem) this.diagnostics.maxUncertaintyMs = Math.max(this.diagnostics.maxUncertaintyMs, this.clock.uncertaintyMs(t));
    if (this.inSession && (problem === null) !== (was === null)) {
      if (problem) this.diagnostics.clockLosses++;
      this.deps.push({ type: 'clock', t, session: this.session, problem });
    }
    if (!problem && this.stream && !this.inSession) {
      this.inSession = true;
      this.deviceBase = null;
      this.deps.push({ type: 'session_start', t, session: ++this.session, source: this.stream });
      this.deps.onChange();
    }
  }

  // ------------------------------------------------------------------ messages
  private message(data: unknown): void {
    const t = this.deps.now();
    let m: Message;
    try {
      m = parse(data);
    } catch (e) {
      this.deps.note(`adapter message refused: ${e instanceof Error ? e.message : String(e)}`);
      this.finish('protocol_error');
      return;
    }
    this.check(t);
    switch (m.type) {
      case 'welcome': this.kind = m.source; return;
      case 'status': this.diagnostics.dropped = m.dropped; return;
      case 'pong':
        if (m.t0 !== this.lastPing) return; // late answer to a ping that was already repeated
        // An imprecise answer counts as none, so that the next ping follows soon.
        this.answered = precise(m.t0, t);
        if (this.clock.pong(m.t0, m.host, t) === 'step') this.step();
        else this.update(t);
        return;
      case 'stream_start':
        this.endSession('stream_replaced');
        this.stream = {
          kind: 'native-adapter', label: `Native adapter, ${this.kind}`, physical: this.kind === 'viture', productionIds: true, delivery: 'batched',
          sampleIntervalMs: m.intervalMs, requestedHz: m.requestedHz, selectedHz: m.selectedHz,
        };
        this.update(t);
        return;
      case 'stream_end':
        this.stream = null;
        this.endSession(m.reason);
        this.deps.onChange();
        return;
      case 'samples': this.samples(m, t);
    }
  }

  private samples(m: Extract<Message, { type: 'samples' }>, t: number): void {
    this.socket!.send(JSON.stringify({ type: 'ack', n: m.rows.length }));
    if (this.clock.received(m.sent, t) === 'step') this.step();
    this.update(t);
    const d = this.diagnostics;
    d.samples += m.rows.length;
    if (this.problem || !this.inSession) { d.unused += m.rows.length; return; }
    m.rows.forEach((r, i) => {
      this.deviceBase ??= r.device;
      this.deps.push({
        type: 'pose', t, tFrame: null, session: this.session, q: r.q, sdkEuler: null,
        production: { seq: r.seq, tMs: this.clock.toPage(r.produced, t), deviceMs: Number(r.device - this.deviceBase) / 1e6 },
        ...(m.rx ? { native: { arrivalNs: m.rx[i]!, producedNs: r.produced } } : {}),
      });
      if (!m.rx) return;
      if (d.delays.length < MAX_DELAYS) d.delays.push(t - this.clock.toPage(m.rx[i]!, t)); // at most the mapping's uncertainty too long
      const [verdict, native] = [this.deps.verdict(), m.flags[r.seq]?.every((f) => f === 'gap_before') ?? true];
      if (!native) d.nativeInvalid++;
      if (verdict !== null && verdict !== native) d.disagreements++;
    });
  }

  // ------------------------------------------------------------------ end
  private endSession(reason: string): void {
    if (!this.inSession) return;
    this.inSession = false;
    this.deps.push({ type: 'session_end', t: this.deps.now(), session: this.session, reason });
  }

  private finish(reason: string): void {
    const s = this.socket!;
    this.socket = this.stream = null;
    this.opened = false;
    this.endSession(reason);
    this.deps.note(this.summary());
    s.close();
    this.deps.onChange();
  }
}

// -------------------------------------------------------------------- parsing: anything unexpected is an error, nothing is guessed
function parse(data: unknown): Message {
  const m = object(typeof data === 'string' ? JSON.parse(data) : null);
  switch (m['type']) {
    case 'welcome':
      if (m['version'] !== PROTOCOL_VERSION) throw new Error(`protocol version ${String(m['version'])} is not supported`);
      return { type: 'welcome', source: text(m['source']) };
    case 'pong': return { type: 'pong', t0: finite(m['t0']), host: ns(m['host']) };
    case 'stream_start': {
      const intervalMs = finite(m['sample_interval_ms']);
      if (!(intervalMs > 0)) throw new Error('sample interval expected');
      return { type: 'stream_start', requestedHz: finite(m['requested_hz']), selectedHz: finite(m['selected_hz']), intervalMs };
    }
    case 'stream_end': return { type: 'stream_end', reason: text(m['reason']) };
    case 'status': return { type: 'status', dropped: finite(m['dropped']) };
    case 'samples': {
      const rows = array(m['rows']).map((r): Row => {
        const c = array(r);
        if (c.length !== 7 || !Number.isSafeInteger(c[0])) throw new Error('malformed sample');
        return { seq: c[0] as number, device: ns(c[1]), produced: ns(c[2]), q: [3, 4, 5, 6].map((i) => (c[i] === null ? Number.NaN : finite(c[i]))) as unknown as Quat };
      });
      const rx = m['rx'] === undefined ? null : array(m['rx']).map(ns);
      if (rx && rx.length !== rows.length) throw new Error('malformed diagnostics');
      const flags = Object.fromEntries(Object.entries(object(m['flags'] ?? {})).map(([k, v]) => [k, array(v).map(text)]));
      return { type: 'samples', sent: ns(m['sent']), rows, rx, flags };
    }
    default: throw new Error('unknown message');
  }
}
function object(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('object expected');
  return v as Record<string, unknown>;
}
function array(v: unknown): unknown[] { if (!Array.isArray(v)) throw new Error('list expected'); return v; }
function text(v: unknown): string { if (typeof v !== 'string') throw new Error('text expected'); return v; }
function finite(v: unknown): number { if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('number expected'); return v; }
function ns(v: unknown): bigint { if (typeof v !== 'string' || !/^-?\d{1,20}$/.test(v)) throw new Error('time expected'); return BigInt(v); }
