/** Exact commit sequences per selection window: agreement, misses, extras and matched commit-time differences. */
import type { Commit } from './sampler.ts';
import type { Category, Selection } from './trace.ts';

export interface Comparison {
  readonly windows: number;
  readonly agree: number;
  readonly agreement: number;
  readonly misses: number;
  readonly extras: number;
  /** test minus reference commit time, for windows whose sequences are identical. */
  readonly delays: number[];
  readonly byCategory: Readonly<Partial<Record<Category, { windows: number; agree: number }>>>;
}

/** Commits grouped by selection window [tStart, next tStart), by commit time or by another time `at`. */
export function windows<C extends Commit>(commits: readonly C[], selections: readonly Selection[], at = (c: C): number => c.t): C[][] {
  const out: C[][] = selections.map(() => []);
  let k = 0;
  for (const c of commits) {
    while (k + 1 < selections.length && at(c) >= selections[k + 1]!.tStart) k++;
    if (at(c) >= selections[k]!.tStart) out[k]!.push(c);
  }
  return out;
}

export function lcsLength(a: readonly string[], b: readonly string[]): number {
  let row = Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    const next = [0];
    b.forEach((y, j) => next.push(x === y ? row[j]! + 1 : Math.max(row[j + 1]!, next[j]!)));
    row = next;
  }
  return row[b.length]!;
}

export function compare(reference: readonly Commit[][], test: readonly Commit[][], selections: readonly Selection[]): Comparison {
  let [agree, misses, extras] = [0, 0, 0];
  const delays: number[] = [];
  const byCategory: Partial<Record<Category, { windows: number; agree: number }>> = {};
  selections.forEach((s, i) => {
    const a = reference[i]!, b = test[i]!;
    const common = lcsLength(a.map((c) => c.chord), b.map((c) => c.chord));
    misses += a.length - common;
    extras += b.length - common;
    const cat = (byCategory[s.category] ??= { windows: 0, agree: 0 });
    cat.windows++;
    if (common === a.length && common === b.length) {
      agree++;
      cat.agree++;
      a.forEach((c, j) => delays.push(b[j]!.t - c.t));
    }
  });
  return { windows: selections.length, agree, agreement: agree / selections.length, misses, extras, delays, byCategory };
}

/** What the labels alone say should happen: exactly the target, once. Commit time is not defined by a label. */
export const intended = (selections: readonly Selection[]): Commit[][] => selections.map((s) => [{ chord: s.target, t: s.tHold }]);

/** Adds comparisons of several runs over the same selections. */
export function pool(runs: readonly Comparison[]): Comparison {
  const byCategory: Partial<Record<Category, { windows: number; agree: number }>> = {};
  for (const r of runs) for (const [k, v] of Object.entries(r.byCategory)) {
    const c = (byCategory[k as Category] ??= { windows: 0, agree: 0 });
    c.windows += v.windows;
    c.agree += v.agree;
  }
  const sum = (f: (r: Comparison) => number): number => runs.reduce((a, r) => a + f(r), 0);
  const [n, agree] = [sum((r) => r.windows), sum((r) => r.agree)];
  return { windows: n, agree, agreement: agree / n, misses: sum((r) => r.misses), extras: sum((r) => r.extras), delays: runs.flatMap((r) => r.delays), byCategory };
}
