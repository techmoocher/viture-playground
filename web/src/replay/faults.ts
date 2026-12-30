/**
 * Stall matrix: one fault at a time, at every offset around an 80 ms candidate, judged by an oracle that knows the
 * true measurement times and does not use the engine's own bookkeeping.
 */
import type { W0Config } from '../core/config.ts';
import { fromZyx } from '../core/quaternion.ts';
import { frameInputs, frameTimes, runInputs, type Fault, type Schedule } from './sampler.ts';
import type { Sample, Trace } from './trace.ts';

export const STALLS_MS = [16, 33, 50, 100, 250, 500] as const;
export const FAULT_KINDS = ['sensor', 'sdk', 'block'] as const;
/** Fault onset relative to the head coming to rest on C. */
export const OFFSETS_MS = [-20, -10, 0, 10, 20, 30, 40, 50, 60, 70, 80, 100] as const;

const SAMPLE_MS = 5;
const ARRIVE_C = 6000;
const LEAVE_C = 7200;

/** Neutral, latch G, turn to C and rest 1.2 s, turn to F and rest. Small noise, so healthy poses always change. */
export function faultTrace(): Trace {
  const yawAt = (t: number): number => {
    const keys: [number, number][] = [[0, 0], [4600, 0], [4800, 12], [5900, 12], [ARRIVE_C, 31], [LEAVE_C, 31], [7600, -31], [8400, -31]];
    const k = keys.findIndex(([at]) => at > t);
    if (k <= 0) return keys.at(-1)![1];
    const [[t0, a], [t1, b]] = [keys[k - 1]!, keys[k]!];
    return a + ((b - a) * (t - t0)) / (t1 - t0);
  };
  const samples: Sample[] = [];
  for (let seq = 0; seq * SAMPLE_MS <= 8400; seq++) {
    const tMs = seq * SAMPLE_MS;
    samples.push({ seq, tMs, q: fromZyx(20 + yawAt(tMs) + 0.003 * Math.sin(seq * 1.7), 0, 0) });
  }
  return { samples, selections: [], captureAtMs: 500 };
}

export interface FaultRun {
  readonly commits: readonly string[];
  readonly releases: number;
  readonly violations: readonly string[];
}

export function runFault(trace: Trace, schedule: Schedule, seed: number, kind: Fault['kind'], ms: number, offset: number, cfg: W0Config, ids: boolean): FaultRun {
  const fault: Fault = { kind, at: ARRIVE_C + offset, ms };
  const end = fault.at + ms;
  const frames = frameTimes(schedule, 0, 8400, seed);
  const { events, commits } = runInputs(frameInputs(trace, frames, { ids, fault }), cfg);
  const longestFrame = 'hz' in schedule ? 1000 / schedule.hz : schedule.variableMs[1];
  const violations: string[] = [];
  let start = 0;
  for (const e of events) {
    if (e.type === 'dwell_start' || e.type === 'dwell_restart') start = e.t;
    if (e.type !== 'raw_commit') continue;
    // 1. Nothing may commit while the page can only see pre-fault data.
    if (e.t > fault.at + longestFrame && e.t < end) violations.push(`stale commit of ${e.chord} at ${e.t}`);
    // 2. The dwell needs 80 ms of time in which the page really received measurements. The start and end instants
    //    are each known only to one frame, plus one sample.
    //    With identity, a blocked page is not blind: the ids prove that the sensor kept measuring meanwhile.
    const blind = ids && kind === 'block' ? 0 : Math.max(0, Math.min(e.t, end) - Math.max(start, fault.at));
    if (e.t - start - blind < cfg.gesture.dwellMs - longestFrame - SAMPLE_MS) violations.push(`${e.chord} committed on ${e.t - start - blind} ms of evidence`);
    // 3. No dwell may bridge a hole longer than the limit.
    if (ms > cfg.freshness.maxEvidenceGapMs && start < fault.at && e.t > end) violations.push(`${e.chord} bridged a ${ms} ms hole`);
  }
  const chords = commits.map((c) => c.chord);
  // 4. Each key at most once: no duplicates, no unintended reactivation. The final key must work: recovery.
  if (!['G,F', 'G,C,F'].includes(chords.join())) violations.push(`sequence ${chords.join()}`);
  const releases = events.filter((e) => e.type === 'output_release').length;
  if (releases > 1) violations.push(`${releases} releases`);
  if (ms > cfg.freshness.maxEvidenceGapMs + longestFrame && releases !== 1) violations.push('latched output not released');
  return { commits: chords, releases, violations };
}
