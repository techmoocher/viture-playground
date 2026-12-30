/**
 * Prints the measured part of docs/w0-report.md: frame-paced gestures against the native FSM and against the labels,
 * graded with the acceptance table. SIMULATION ONLY: it says nothing about the glasses or the SDK.
 *   node tools/report.ts            all conditions, in parallel
 */
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { withPolicy } from '../src/core/config.ts';
import { grade, type Verdict } from '../src/record/acceptance.ts';
import { SCHEDULES } from '../src/replay/sampler.ts';
import { compare, intended, windows } from '../src/replay/score.ts';
import { buildTrace, CATEGORIES } from '../src/replay/trace.ts';
import { evaluate, loadNativeReference, PHASES, traceHash, type Evaluation } from './evaluate.ts';

interface Job { readonly rate: string; readonly ids: boolean }
const load = (): { trace: ReturnType<typeof buildTrace>; native: ReturnType<typeof loadNativeReference> } => {
  const [trace, native] = [buildTrace(), loadNativeReference()];
  if (traceHash(trace) !== native.traceSha256) throw new Error('the trace does not match the native reference: run scripts/w0_native_reference.py');
  return { trace, native };
};

if (!isMainThread) {
  const { trace, native } = load();
  const { rate, ids } = workerData as Job;
  parentPort!.postMessage(evaluate(trace, native, SCHEDULES[rate]!, withPolicy(ids ? 'verified-only' : 'pose-change'), ids));
} else {
  const jobs: Job[] = [true, false].flatMap((ids) => Object.keys(SCHEDULES).map((rate) => ({ rate, ids })));
  const results: Evaluation[] = Array(jobs.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < jobs.length) {
      const i = next++;
      results[i] = await new Promise<Evaluation>((resolve, reject) => {
        new Worker(fileURLToPath(import.meta.url), { workerData: jobs[i] }).once('message', resolve).once('error', reject);
      });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(4, availableParallelism() - 1)) }, lane));

  const { trace, native } = load();
  const mark: Readonly<Record<Verdict, string>> = { target: 'target', minimum: 'minimum', fail: '**FAIL**', untested: 'untested' };
  const pct = (v: number): string => (v * 100).toFixed(1);
  const base = compare(intended(trace.selections), windows(native.commits, trace.selections), trace.selections);
  console.log(`${trace.selections.length} selections, ${PHASES} frame phases per rate, native reference ${native.revision.slice(0, 7)} (${native.commits.length} commits)\n`);
  for (const ids of [true, false]) {
    console.log(ids ? '### Source with production ids (policy "verified-only")\n' : '### No ids, as the Web SDK (experimental policy "pose-change")\n');
    console.log('| Rate | Agreement with native % | Missed / extra commits | Added delay median ms | Added delay p95 ms | Agreement with labels % |\n|---|---|---|---|---|---|');
    jobs.forEach((j, i) => {
      if (j.ids !== ids) return;
      const r = results[i]!;
      const agreement = r.native.agreement * 100;
      console.log(`| ${j.rate} | ${agreement.toFixed(1)} ${mark[grade('agreementPct', agreement)]} | ${r.native.misses} / ${r.native.extras} of ${r.native.windows} windows `
        + `| ${r.delayMedian.toFixed(1)} ${mark[grade('delayMedianMs', r.delayMedian)]} | ${r.delayP95.toFixed(1)} ${mark[grade('delayP95Ms', r.delayP95)]} | ${pct(r.intended.agreement)} |`);
    });
    console.log();
  }
  console.log(`Native itself against the labels: ${base.agree}/${base.windows} windows (${pct(base.agreement)} %), ${base.misses} missed, ${base.extras} extra.`);
  console.log(CATEGORIES.map((c) => `${c} ${base.byCategory[c]!.agree}/${base.byCategory[c]!.windows}`).join(', '));
}
