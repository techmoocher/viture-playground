/** Shared by the tests and tools/report.ts: native reference loading, trace hash, and one evaluation run. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { W0Config } from '../src/core/config.ts';
import { quantile } from '../src/core/stats.ts';
import { frameInputs, frameTimes, runInputs, type Commit, type Schedule } from '../src/replay/sampler.ts';
import { compare, intended, pool, windows, type Comparison } from '../src/replay/score.ts';
import type { Trace } from '../src/replay/trace.ts';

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
