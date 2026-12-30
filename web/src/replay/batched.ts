/**
 * Simulated full-sample provider, as a native adapter would be: every timestamped measurement crosses an ordered
 * channel with delays, waits for the next animation frame and is handed over with the others that wait.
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
    let at = s.tMs + tr.baseMs + rand() * tr.jitterMs;
    if (at < until) at = until;
    if (outage && at >= outage.at && at < outage.at + outage.ms) at = outage.at + outage.ms;
    return (previous = Math.max(previous, at, s.tMs + tr.baseMs));
  });
}

export function batchInputs(trace: Trace, frames: readonly number[], tr: Transport, seed: number, fault?: BatchFault): EngineInput[] {
  const during = (t: number): boolean => fault !== undefined && t >= fault.at && t < fault.at + fault.ms;
  const samples = fault?.kind === 'sensor' ? pauseSensor(trace, fault.at, fault.ms)
    : fault?.kind === 'lost' ? trace.samples.filter((s) => !during(s.tMs)) : trace.samples;
  const at = arrivals(samples, tr, seed, fault?.kind === 'transport' ? fault : undefined);
  const start = frames[0] ?? 0;
  const inputs: EngineInput[] = [{ type: 'session_start', t: start, session: 1, source: syntheticSource(trace, true, 'batched') }];
  let k = 0;
  let captured = false;
  let tick = start;
  for (const t of frames) {
    if (fault?.kind === 'block' && during(t)) { tick = Math.max(tick, fault.at + fault.ms); continue; }
    for (; tick < t; tick += TICK_MS) inputs.push({ type: 'tick', t: tick });
    if (!captured && t >= trace.captureAtMs) {
      captured = true;
      inputs.push({ type: 'command', t, command: 'capture_neutral' });
    }
    for (; k < samples.length && at[k]! <= t; k++) {
      const s = samples[k]!;
      inputs.push({ type: 'pose', t, tFrame: t, session: 1, q: s.q, sdkEuler: null, production: { seq: s.seq, tMs: s.tMs } });
    }
  }
  return inputs;
}

/** dataMs: production time of the sample that completed the dwell. */
export interface CheckedCommit extends Commit { readonly dataMs: number }
export interface CheckedRun { readonly events: EngineEvent[]; readonly commits: CheckedCommit[]; readonly violations: string[]; readonly interruptions: number }

/**
 * Runs the engine beside a judge that uses only the inputs: which samples were delivered, and when.
 * - At every tick, and so at least every 10 ms while the page runs: no output while the newest delivered measurement
 *   is over 100 ms old.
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
  for (const i of inputs) {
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
    if (newest && i.type === 'tick' && i.t - newest.tMs > STALE && engine.status(i.t).active !== null) {
      violations.push(`output on data ${(i.t - newest.tMs).toFixed(1)} ms old`);
    }
  }
  return {
    events, violations, commits,
    interruptions: events.filter((e) => e.type === 'interruption').length,
  };
}
