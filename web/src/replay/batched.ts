/**
 * Simulated full-sample provider, as a native adapter would be: every timestamped measurement crosses an ordered
 * channel with delays and is handed to the engine on arrival, or together with others in the next animation frame.
 * The delay profiles are ASSUMPTIONS to test the logic. No real transport has been measured.
 */
import { TICK_MS, type W0Config } from '../core/config.ts';
import { Engine, type EngineEvent } from '../core/engine.ts';
import { conj, mul, yawElevationDeg } from '../core/quaternion.ts';
import type { EngineInput } from '../core/types.ts';
import { pauseSensor, syntheticSource, type Commit } from './sampler.ts';
import { prng, type Sample, type Trace } from './trace.ts';

export interface Transport {
  readonly baseMs: number;
  /** Uniform extra delay per sample. */
  readonly jitterMs: number;
  /** The channel stops for `ms` (range) about every `everyMs`, then hands over everything at once. */
  readonly stalls?: { readonly everyMs: number; readonly ms: readonly [number, number] };
}

export const TRANSPORTS: Readonly<Record<string, Transport>> = {
  none: { baseMs: 0, jitterMs: 0 },
  local: { baseMs: 2, jitterMs: 3 },
  moderate: { baseMs: 10, jitterMs: 10 },
  hiccups: { baseMs: 2, jitterMs: 3, stalls: { everyMs: 2000, ms: [30, 45] } },
  outages: { baseMs: 2, jitterMs: 3, stalls: { everyMs: 5000, ms: [60, 250] } },
};
/** Stalls begin after the 4 s rest in which neutral is captured, so that every run has a calibration. */
const FIRST_STALL_MS = 5000;

/**
 * sensor:    nothing is measured; numbering continues without a hole.
 * transport: measured on time, delivered after the fault.
 * block:     the page runs nothing, neither frames nor ticks.
 * lost:      measured and numbered, never delivered.
 */
export const BATCH_FAULTS = ['sensor', 'transport', 'block', 'lost'] as const;
export interface BatchFault { readonly kind: (typeof BATCH_FAULTS)[number]; readonly at: number; readonly ms: number }

/** Arrival time of every sample. The channel keeps the order, so one late sample delays the ones behind it. */
export function arrivals(samples: readonly Sample[], tr: Transport, seed: number, outage?: { at: number; ms: number }): number[] {
  const rand = prng(seed * 7919);
  let previous = -Infinity;
  let stall = FIRST_STALL_MS;
  let until = -Infinity;
  return samples.map((s) => {
    if (tr.stalls && s.tMs >= stall) {
      until = stall + tr.stalls.ms[0] + rand() * (tr.stalls.ms[1] - tr.stalls.ms[0]);
      stall += tr.stalls.everyMs * (0.5 + rand());
    }
    let at = s.tMs + (s.lagMs ?? 0) + tr.baseMs + rand() * tr.jitterMs;
    if (at < until) at = until;
    if (outage && at >= outage.at && at < outage.at + outage.ms) at = outage.at + outage.ms;
    return (previous = Math.max(previous, at, s.tMs + tr.baseMs));
  });
}

/** Which overdue task runs first when a blocked main thread is free again. Browsers promise no order between them. */
export const RESUME_ORDERS = ['tick', 'message', 'frame'] as const;
export type ResumeOrder = (typeof RESUME_ORDERS)[number];
/** frame: messages wait for the next animation frame. arrival: each message is handled in its own task. */
export type Handling = 'frame' | 'arrival';

export interface BatchOptions {
  readonly fault?: BatchFault | undefined;
  readonly handling?: Handling;
  readonly resume?: ResumeOrder;
}

/**
 * A page's main thread as an event loop: timer, animation frames and messages are tasks with a due time.
 * While the thread is blocked no task runs. At its end every overdue task runs at once: timer firings and frames are
 * merged into one each, messages keep their number and order.
 */
export function batchInputs(trace: Trace, frames: readonly number[], tr: Transport, seed: number, options: BatchOptions = {}): EngineInput[] {
  const { fault, handling = 'frame', resume = 'tick' } = options;
  const during = (t: number): boolean => fault !== undefined && t >= fault.at && t < fault.at + fault.ms;
  const samples = fault?.kind === 'sensor' ? pauseSensor(trace, fault.at, fault.ms)
    : fault?.kind === 'lost' ? trace.samples.filter((s) => !during(s.tMs)) : trace.samples;
  const at = arrivals(samples, tr, seed, fault?.kind === 'transport' ? fault : undefined);
  const start = frames[0] ?? 0;
  const end = frames.at(-1) ?? 0;

  type Kind = ResumeOrder;
  const order = [resume, ...RESUME_ORDERS.filter((k) => k !== resume)];
  const tasks: { t: number; kind: Kind }[] = [];
  const add = (kind: Kind, due: readonly number[]): void => {
    let resumed = false;
    for (const d of due) {
      const blocked = fault?.kind === 'block' && during(d);
      if (blocked && resumed && kind !== 'message') continue;
      resumed ||= blocked;
      tasks.push({ t: blocked ? fault.at + fault.ms : d, kind });
    }
  };
  add('tick', Array.from({ length: Math.floor((end - start) / TICK_MS) + 1 }, (_, i) => start + i * TICK_MS));
  add('frame', frames);
  if (handling === 'arrival') add('message', [...new Set(at)].filter((t) => t >= start && t <= end));
  tasks.sort((a, b) => a.t - b.t || order.indexOf(a.kind) - order.indexOf(b.kind));

  const inputs: EngineInput[] = [{ type: 'session_start', t: start, session: 1, source: syntheticSource(trace, true, 'batched') }];
  let [k, captured, message] = [0, false, 0];
  const due = [...new Set(at)].filter((t) => t >= start && t <= end);
  const deliver = (until: number, t: number, tFrame: number | null): void => {
    for (; k < samples.length && at[k]! <= until; k++) {
      const s = samples[k]!;
      inputs.push({ type: 'pose', t, tFrame, session: 1, q: s.q, sdkEuler: null, production: { seq: s.seq, tMs: s.tMs } });
    }
  };
  for (const { t, kind } of tasks) {
    // The page checks the age before it draws, so a frame is a tick too.
    if (kind !== 'message') inputs.push({ type: 'tick', t });
    if (!captured && t >= trace.captureAtMs) {
      captured = true;
      inputs.push({ type: 'command', t, command: 'capture_neutral' });
    }
    if (kind === 'message') deliver(due[message++]!, t, null);
    else if (kind === 'frame' && handling === 'frame') deliver(t, t, t);
  }
  return inputs;
}

/** dataMs: production time of the sample that completed the dwell. */
export interface CheckedCommit extends Commit { readonly dataMs: number }
export interface CheckedRun { readonly events: EngineEvent[]; readonly commits: CheckedCommit[]; readonly violations: string[]; readonly interruptions: number;
  /** Longest time that output stayed on after its data turned 100 ms old. */
  readonly overrunMs: number }

/**
 * Runs the engine beside a judge that uses only the inputs: which samples were delivered, and when.
 * - After every task of the page: no output while the newest delivered measurement is over 100 ms old.
 * - At every commit: the delivered samples hold 80 ms of consecutive data on that key.
 */
export function runChecked(inputs: readonly EngineInput[], cfg: W0Config, trace: Trace): CheckedRun {
  const [DWELL, STALE] = [80, 100]; // the original limits, whatever cfg says
  const events: EngineEvent[] = [];
  const violations: string[] = [];
  const engine = new Engine(cfg, (e) => events.push(e));
  const seen: Sample[] = [];
  const commits: CheckedCommit[] = [];
  const m = syntheticSource(trace, true).sampleIntervalMs!;
  let checked = 0;
  let q0 = null as Sample['q'] | null;
  let overrunMs = 0;
  for (const [n, i] of inputs.entries()) {
    if (seen.length && engine.status(i.t).active !== null) overrunMs = Math.max(overrunMs, i.t - seen.at(-1)!.tMs - STALE);
    engine.push(i);
    if (i.type === 'pose') seen.push({ seq: i.production!.seq, tMs: i.production!.tMs, q: i.q });
    const newest = seen.at(-1);
    for (; checked < events.length; checked++) {
      const e = events[checked]!;
      if (e.type === 'neutral_capture' && e.reason === 'accepted') q0 = e.data!['q0'] as Sample['q'];
      if (e.type !== 'raw_commit') continue;
      commits.push({ chord: e.chord!, t: e.t, dataMs: newest!.tMs });
      const { yawMinDeg, yawMaxDeg } = cfg.gesture.regions.find((r) => r.chord === e.chord)!;
      const h = cfg.gesture.hysteresisDeg;
      let first = newest!;
      for (let j = seen.length - 2; j >= 0; j--) {
        const s = seen[j]!;
        const yaw = yawElevationDeg(mul(conj(q0!), s.q))[0];
        if (first.seq - s.seq !== 1 || first.tMs - s.tMs > 1.5 * m + 1 || yaw < yawMinDeg - h || yaw > yawMaxDeg + h) break;
        first = s;
      }
      if (newest!.tMs - first.tMs < DWELL) violations.push(`${e.chord} committed on ${newest!.tMs - first.tMs} ms of data at ${e.t.toFixed(1)}`);
    }
    // Poses of one moment are judged together: they are one task, or tasks with nothing in between.
    const next = inputs[n + 1];
    const done = i.type === 'tick' || next?.type !== 'pose' || next.t !== i.t;
    if (newest && done && i.t - newest.tMs > STALE && engine.status(i.t).active !== null) {
      violations.push(`output on data ${(i.t - newest.tMs).toFixed(1)} ms old`);
    }
  }
  return {
    events, violations, commits, overrunMs,
    interruptions: events.filter((e) => e.type === 'interruption').length,
  };
}
