/** Pose sources that need no glasses: the labelled trace on the page clock, and an exported recording. */
import type { EngineEvent } from '../core/engine.ts';
import type { EngineInput } from '../core/types.ts';
import { compareEvents, type Recording } from '../record/import.ts';
import { syntheticSource } from '../replay/sampler.ts';
import type { Trace } from '../replay/trace.ts';

type Push = (i: EngineInput) => void;
/** What the demo source delivers per frame: the newest pose without or with its identity, or every sample since the last frame. */
export type DemoMode = 'no-ids' | 'ids' | 'batched';

export class SyntheticSource {
  running = false;
  private session = 0;
  private base = 0; // page time of trace time 0
  private k = 0; // newest sample that arrived
  private captured = false;
  private frozenUntil = -Infinity;
  private last = 0;
  private readonly trace: Trace;
  private readonly mode: DemoMode;
  private readonly push: Push;

  constructor(trace: Trace, mode: DemoMode, push: Push) {
    this.trace = trace;
    this.mode = mode;
    this.push = push;
  }

  start(now: number): void {
    if (this.running) return;
    this.running = true;
    this.base = now - this.trace.samples[0]!.tMs;
    this.k = 0;
    this.captured = false;
    this.frozenUntil = -Infinity;
    this.last = now;
    this.push({ type: 'session_start', t: now, session: ++this.session, source: syntheticSource(this.trace, this.mode !== 'no-ids', this.mode === 'batched' ? 'batched' : 'snapshot') });
  }

  /** Nothing new arrives while the page keeps drawing. In a batched stream the samples made meanwhile arrive afterwards. */
  freeze(ms: number): void { this.frozenUntil = this.last + ms; }

  frame(tFrame: number, now: number): void {
    if (!this.running) return;
    this.last = now;
    const { samples, captureAtMs } = this.trace;
    const seen = this.k;
    if (now >= this.frozenUntil) while (samples[this.k + 1] && samples[this.k + 1]!.tMs + this.base <= now) this.k++;
    if (!this.captured && now - this.base >= captureAtMs) {
      this.captured = true;
      this.push({ type: 'command', t: now, command: 'capture_neutral' });
    }
    for (const s of this.mode === 'batched' ? samples.slice(seen + 1, this.k + 1) : [samples[this.k]!]) {
      this.push({
        type: 'pose', t: now, tFrame, session: this.session, q: s.q, sdkEuler: null,
        production: this.mode === 'no-ids' ? null : { seq: s.seq, tMs: s.tMs + this.base },
      });
    }
    if (this.k === samples.length - 1) this.stop(now, 'trace_finished');
  }

  stop(now: number, reason: string): void {
    if (!this.running) return;
    this.running = false;
    this.push({ type: 'session_end', t: now, session: this.session, reason });
  }
}

/** Feeds recorded inputs with their recorded times, so the engine repeats exactly what it did. */
export class RecordingPlayer {
  running = false;
  private started = 0;
  private k = 0;
  private readonly rec: Recording;
  private readonly push: Push;

  constructor(rec: Recording, push: Push) {
    this.rec = rec;
    this.push = push;
  }

  start(now: number): void {
    this.running = this.rec.inputs.length > 0;
    this.started = now;
    this.k = 0;
  }

  /** The recorded time that corresponds to page time `now`. */
  time(now: number): number { return (this.rec.inputs[0]?.t ?? 0) + now - this.started; }

  frame(now: number): void {
    const { inputs } = this.rec;
    const t = this.time(now);
    while (this.running && inputs[this.k]!.t <= t) {
      this.push(inputs[this.k++]!);
      if (this.k === inputs.length) this.running = false;
    }
  }

  stop(): void { this.running = false; }

  result(events: readonly EngineEvent[]): { identical: boolean; firstDifference: string | null } {
    return compareEvents(this.rec.events, events);
  }
}
