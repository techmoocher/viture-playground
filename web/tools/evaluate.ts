/** Shared by the tests and tools/report.ts: native reference loading, trace hash, and one evaluation run. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { W0Config } from '../src/core/config.ts';
import { quantile } from '../src/core/stats.ts';
import type { EngineEvent } from '../src/core/engine.ts';
import { batchInputs, runChecked, TRANSPORTS, type CheckedRun, type Transport } from '../src/replay/batched.ts';
import { DUPLICATE_SCENARIOS, withDuplicates, withDuplicateStress, type DuplicateScenario } from '../src/replay/duplicates.ts';
import { frameInputs, frameTimes, runInputs, type Commit, type Schedule } from '../src/replay/sampler.ts';
import { compare, intended, pool, windows, type Comparison } from '../src/replay/score.ts';
import { buildTrace, type Trace } from '../src/replay/trace.ts';

export interface NativeReference {
  readonly revision: string;
  readonly traceSha256: string;
  readonly neutralAppliesFromSeq: number;
  readonly commits: Commit[];
}

export const REFERENCE_PATH = new URL('../test/fixtures/native-reference.json', import.meta.url);

export function loadNativeReference(): NativeReference {
  const d = JSON.parse(readFileSync(REFERENCE_PATH, 'utf8')) as Omit<NativeReference, 'commits'> & { commits: [number, string][] };
  return { ...d, commits: d.commits.map(([t, chord]) => ({ t, chord })) };
}

/** SHA-256 over little-endian int32 device ms followed by 4 float32 per sample, and the capture time. */
export function traceBytes(trace: Trace): Buffer {
  const b = Buffer.alloc(4 + trace.samples.length * 20);
  b.writeInt32LE(trace.captureAtMs, 0);
  trace.samples.forEach((s, i) => {
    b.writeInt32LE(s.tMs, 4 + i * 20);
    s.q.forEach((v, j) => b.writeFloatLE(v, 8 + i * 20 + j * 4));
  });
  return b;
}
export const traceHash = (trace: Trace): string => createHash('sha256').update(traceBytes(trace)).digest('hex');

export interface Evaluation {
  readonly commits: number;
  readonly native: Comparison;
  readonly intended: Comparison;
  readonly delayMedian: number;
  readonly delayP95: number;
}

/** Frame phases pooled per rate: where frames fall relative to the motion changes each result by several ms. */
export const PHASES = 8;

export function evaluate(trace: Trace, native: NativeReference, schedule: Schedule, cfg: W0Config, ids: boolean, phases = PHASES): Evaluation {
  const reference = windows(native.commits, trace.selections);
  const labels = intended(trace.selections);
  const vsNative: Comparison[] = [];
  const vsLabels: Comparison[] = [];
  let commits = 0;
  for (let seed = 1; seed <= phases; seed++) {
    const frames = frameTimes(schedule, trace.samples[0]!.tMs, trace.samples.at(-1)!.tMs, seed);
    const run = runInputs(frameInputs(trace, frames, { ids }), cfg);
    commits += run.commits.length;
    const got = windows(run.commits, trace.selections);
    vsNative.push(compare(reference, got, trace.selections));
    vsLabels.push(compare(labels, got, trace.selections));
  }
  const n = pool(vsNative);
  return { commits, native: n, intended: pool(vsLabels), delayMedian: quantile(n.delays, 0.5), delayP95: quantile(n.delays, 0.95) };
}

export interface BatchedEvaluation extends Evaluation {
  /** Commits on too little data, or output on data over 100 ms old. */
  readonly violations: number;
  readonly interruptions: number;
}

/** As `evaluate`, for the simulated full-sample provider. "arrival" handles each sample when it arrives, without waiting for a frame. */
export function evaluateBatched(trace: Trace, native: NativeReference, schedule: Schedule | 'arrival', transport: Transport, cfg: W0Config, phases = PHASES): BatchedEvaluation {
  const [reference, labels] = [windows(native.commits, trace.selections), intended(trace.selections)];
  const [vsNative, vsLabels]: Comparison[][] = [[], []];
  let [commits, violations, interruptions] = [0, 0, 0];
  for (let seed = 1; seed <= phases; seed++) {
    const from = trace.samples[0]!.tMs;
    const arrival = schedule === 'arrival';
    const frames = frameTimes(arrival ? { hz: 60 } : schedule, from, trace.samples.at(-1)!.tMs + 100, seed);
    const run = runChecked(batchInputs(trace, frames, transport, seed, { handling: arrival ? 'arrival' : 'frame' }), cfg, trace);
    commits += run.commits.length;
    violations += run.violations.length;
    interruptions += run.interruptions;
    // A commit belongs to the selection in which its data was measured; its delay runs until the page acted on it.
    const got = windows(run.commits, trace.selections, (c) => c.dataMs);
    vsNative!.push(compare(reference, got, trace.selections));
    vsLabels!.push(compare(labels, got, trace.selections));
  }
  const n = pool(vsNative!);
  return { commits, violations, interruptions, native: n, intended: pool(vsLabels!), delayMedian: quantile(n.delays, 0.5), delayP95: quantile(n.delays, 0.95) };
}

/** One fixed trace with duplicates, all isolated, which scripts/w0_native_reference.py also gives to the native code. */
export const DUPLICATE_TRACE = withDuplicates(buildTrace(), DUPLICATE_SCENARIOS['G0 rate']!, 1, 5000);
/** As above, with every pattern around the isolation rule and one duplicate inside the calibration. */
export const STRESS_TRACE = withDuplicateStress(buildTrace());

export interface DuplicateEvaluation {
  readonly duplicates: number;
  /** Commit sequences per selection, against the native commits of the trace WITHOUT duplicates. */
  readonly agreement: number;
  readonly misses: number;
  readonly extras: number;
  /** Sounding chords that an invalid sample silenced. */
  readonly releasesPerMin: number;
  /** Selections that were sounding their own target when they were silenced before the head left: count and share. */
  readonly interruptedHolds: number;
  readonly interruptedShare: number;
  /** Time that a chord sounds without duplicates but is silent or different with them, % of the sounding time. */
  readonly lostSoundPct: number;
  readonly violations: number;
}

/** Duplicates start after the calibration; `calibrationFailures` measures that separately. Local transport, handled on arrival. */
export function evaluateDuplicates(trace: Trace, native: NativeReference, scenario: DuplicateScenario, cfg: W0Config, seeds = PHASES): DuplicateEvaluation {
  const reference = windows(native.commits, trace.selections);
  const end = trace.samples.at(-1)!.tMs;
  const frames = frameTimes({ hz: 60 }, trace.samples[0]!.tMs, end + 100, 1);
  const run = (t: Trace, seed: number): CheckedRun => runChecked(batchInputs(t, frames, TRANSPORTS.local!, seed, { handling: 'arrival' }), cfg, trace);
  const scores: Comparison[] = [];
  let [duplicates, releases, held, interrupted, lost, sounding, violations] = [0, 0, 0, 0, 0, 0, 0];
  for (let seed = 1; seed <= seeds; seed++) {
    const faulty = withDuplicates(trace, scenario, seed, 5000);
    duplicates += faulty.samples.length - trace.samples.length;
    const [clean, got] = [run(trace, seed), run(faulty, seed)];
    violations += got.violations.length;
    scores.push(compare(reference, windows(got.commits, trace.selections, (c) => c.dataMs), trace.selections));
    const forced = got.events.filter((e) => e.type === 'output_release' && e.reason === 'last_sample_invalid');
    releases += forced.length;
    for (const s of trace.selections) {
      if (got.commits.some((c) => c.chord === s.target && c.dataMs >= s.tStart && c.dataMs < s.tEnd)) held++;
      if (forced.some((e) => e.t >= s.tHold && e.t < s.tEnd && e.chord === s.target)) interrupted++;
    }
    const [a, b] = [soundAt(clean.events), soundAt(got.events)];
    for (let t = 5000; t < end; t += 5) if (a(t) !== null) { sounding++; if (a(t) !== b(t)) lost++; }
  }
  const n = pool(scores);
  const minutes = (seeds * (end - 5000)) / 60_000;
  return {
    duplicates, agreement: n.agreement, misses: n.misses, extras: n.extras, releasesPerMin: releases / minutes, interruptedHolds: interrupted,
    interruptedShare: interrupted / held, lostSoundPct: (100 * lost) / sounding, violations,
  };
}

/** Sounding chord over time. Times must be asked in ascending order. */
function soundAt(events: readonly EngineEvent[]): (t: number) => string | null {
  const changes = events.filter((e) => e.type === 'raw_commit' || e.type === 'output_release');
  let [k, chord] = [0, null as string | null];
  return (t) => {
    while (k < changes.length && changes[k]!.t <= t) chord = changes[k]!.type === 'raw_commit' ? changes[k++]!.chord : (k++, null);
    return chord;
  };
}
