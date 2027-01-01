/**
 * Duplicate device timestamps as G0 saw them (docs/bench-report.md): now and then the glasses deliver one extra sample about
 * 1 ms after the previous one, with a different value but the same millisecond, between otherwise normal intervals.
 * 240 Hz requested: 61 in 600 s (0.05 % of samples). What is assumed here: that they come at random times.
 */
import { align } from '../core/quaternion.ts';
import { Engine, type EngineEvent } from '../core/engine.ts';
import type { W0Config } from '../core/config.ts';
import type { Quat } from '../core/types.ts';
import { syntheticSource } from './sampler.ts';
import { prng, type Sample, type Trace } from './trace.ts';

export const G0_DUPLICATES_PER_S = 61 / 600.2;

export interface DuplicateScenario {
  /** Duplicate events per second. */
  readonly perS: number;
  /** Offsets in samples of the duplicates in one event: [0] is isolated, [0, 0] two at once, [0, 10] two about 50 ms apart. */
  readonly pattern: readonly number[];
}

export const DUPLICATE_SCENARIOS: Readonly<Record<string, DuplicateScenario>> = {
  'G0 rate': { perS: G0_DUPLICATES_PER_S, pattern: [0] },
  'G0 rate x 10': { perS: 10 * G0_DUPLICATES_PER_S, pattern: [0] },
  'two at once': { perS: G0_DUPLICATES_PER_S, pattern: [0, 0] },
  'two within 50 ms': { perS: G0_DUPLICATES_PER_S, pattern: [0, 10] },
};

/** Adds duplicates after `fromMs`. Every delivered sample has its own number, as the capture shim gives it. */
export function withDuplicates(trace: Trace, scenario: DuplicateScenario, seed: number, fromMs: number): Trace {
  const rand = prng(seed * 104_729);
  const extra = new Map<number, number>(); // index of the sample that is duplicated -> how many times
  let k = 0;
  for (let t = fromMs; ; ) {
    t += (-Math.log(1 - rand()) / scenario.perS) * 1000;
    while (k < trace.samples.length && trace.samples[k]!.tMs < t) k++;
    if (k + Math.max(...scenario.pattern) + 1 >= trace.samples.length) break;
    for (const offset of scenario.pattern) extra.set(k + offset, (extra.get(k + offset) ?? 0) + 1);
  }
  return insert(trace, extra);
}

/**
 * Every spacing that matters, in a fixed order: one isolated duplicate inside the neutral capture, then, every 1.7 s, patterns on
 * both sides of the 100 ms isolation (20 samples are about 99 ms, 21 about 104 ms).
 */
export function withDuplicateStress(trace: Trace): Trace {
  const extra = new Map<number, number>();
  const at = (t: number): number => trace.samples.findIndex((s) => s.tMs >= t);
  extra.set(at(trace.captureAtMs + 1500), 1);
  const patterns = [[0], [0, 0], [0, 10], [0, 20], [0, 21], [0, 12, 24], [0, 30, 60]];
  for (let n = 0, t = 5000; t < trace.samples.at(-1)!.tMs - 1000; n++, t += 1700) {
    for (const offset of patterns[n % patterns.length]!) extra.set(at(t) + offset, (extra.get(at(t) + offset) ?? 0) + 1);
  }
  return insert(trace, extra);
}

/** extra: index of a sample -> how many duplicates follow it. */
function insert(trace: Trace, extra: ReadonlyMap<number, number>): Trace {
  const samples: Sample[] = [];
  trace.samples.forEach((s, i) => {
    samples.push({ ...s, seq: samples.length });
    for (let n = 1; n <= (extra.get(i) ?? 0); n++) {
      samples.push({ seq: samples.length, tMs: s.tMs, lagMs: n, q: towards(s.q, trace.samples[i + 1]!.q, n / 5) });
    }
  });
  return { ...trace, samples };
}

/** The pose a fraction `u` of the way to the next sample, in the SDK's float32 and with its sign rule (w >= 0). */
function towards(a: Quat, b: Quat, u: number): Quat {
  const c = align(b, a);
  const q = a.map((v, i) => v + (c[i]! - v) * u);
  const n = Math.hypot(...q) * (q[0]! < 0 ? -1 : 1);
  return q.map((v) => Math.fround(v / n)) as unknown as Quat;
}

/** Share of 3 s neutral captures of a still head that fail, requested at random times of a stream with duplicates. */
export function calibrationFailures(trace: Trace, scenario: DuplicateScenario, cfg: W0Config, runs: number): number {
  // The first 4 s of the trace are a head at rest.
  const still = { ...trace, samples: trace.samples.filter((s) => s.tMs < trace.samples[0]!.tMs + 3900) };
  let failed = 0;
  for (let seed = 1; seed <= runs; seed++) {
    const { samples } = withDuplicates(still, scenario, seed, samples0(still) - 3000);
    const events: EngineEvent[] = [];
    const engine = new Engine(cfg, (e) => events.push(e));
    engine.push({ type: 'session_start', t: samples[0]!.tMs, session: 1, source: syntheticSource(trace, true, 'batched') });
    let asked = false;
    for (const s of samples) {
      const t = s.tMs + (s.lagMs ?? 0);
      if (!asked && t >= trace.captureAtMs) { asked = true; engine.push({ type: 'command', t, command: 'capture_neutral' }); }
      engine.push({ type: 'pose', t, tFrame: null, session: 1, q: s.q, sdkEuler: null, production: { seq: s.seq, tMs: s.tMs } });
    }
    if (events.find((e) => e.type === 'neutral_capture')?.reason !== 'accepted') failed++;
  }
  return failed / runs;
}
const samples0 = (t: Trace): number => t.samples[0]!.tMs;
