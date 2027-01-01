/**
 * Prints the measured part of docs/w0-report.md: frame-paced gestures against the native FSM and against the labels,
 * graded with the acceptance table. SIMULATION ONLY: it says nothing about the glasses or the SDK.
 *   node tools/report.ts            all conditions, in parallel
 */
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DEFAULT_CONFIG, withPolicy, type W0Config } from '../src/core/config.ts';
import { grade, type Verdict } from '../src/record/acceptance.ts';
import { TRANSPORTS, type Transport } from '../src/replay/batched.ts';
import { calibrationFailures, DUPLICATE_SCENARIOS } from '../src/replay/duplicates.ts';
import { SCHEDULES } from '../src/replay/sampler.ts';
import { compare, intended, windows } from '../src/replay/score.ts';
import { buildTrace, CATEGORIES } from '../src/replay/trace.ts';
import { evaluate, evaluateBatched, evaluateDuplicates, loadNativeReference, PHASES, traceHash, type BatchedEvaluation, type DuplicateEvaluation, type Evaluation } from './evaluate.ts';

interface SnapshotJob { readonly rate: string; readonly ids: boolean }
/** rate "arrival": each sample is handled when it arrives instead of in the next animation frame. */
interface BatchJob { readonly rate: string; readonly name: string; readonly transport: Transport }
interface DuplicateJob { readonly rate: 'duplicates'; readonly scenario: string; readonly policy: W0Config['duplicateTimestamp'] }
type DuplicateResult = DuplicateEvaluation & { readonly calibrationFailures: number };
type Job = SnapshotJob | BatchJob | DuplicateJob;
const CALIBRATIONS = 1000;
const BATCH_RATES = ['60', '120', 'variable', 'arrival'];
const SWEEP_MS = [5, 10, 15, 20, 25, 30];
const load = (): { trace: ReturnType<typeof buildTrace>; native: ReturnType<typeof loadNativeReference> } => {
  const [trace, native] = [buildTrace(), loadNativeReference()];
  if (traceHash(trace) !== native.traceSha256) throw new Error('the trace does not match the native reference: run scripts/w0_native_reference.py');
  return { trace, native };
};

if (!isMainThread) {
  const { trace, native } = load();
  const job = workerData as Job;
  const { rate } = job;
  const duplicates = (scenario: string, policy: W0Config['duplicateTimestamp']): DuplicateResult => {
    const [s, cfg] = [DUPLICATE_SCENARIOS[scenario]!, { ...DEFAULT_CONFIG, duplicateTimestamp: policy }];
    return { ...evaluateDuplicates(trace, native, s, cfg), calibrationFailures: calibrationFailures(trace, s, cfg, CALIBRATIONS) };
  };
  parentPort!.postMessage('scenario' in job ? duplicates(job.scenario, job.policy) : 'transport' in job ? evaluateBatched(trace, native, rate === 'arrival' ? rate : SCHEDULES[rate]!, job.transport, DEFAULT_CONFIG)
    : evaluate(trace, native, SCHEDULES[rate]!, withPolicy(job.ids ? 'verified-only' : 'pose-change'), job.ids));
} else {
  const batch = (name: string, transport: Transport): BatchJob[] => BATCH_RATES.map((rate) => ({ rate, name, transport }));
  const jobs: Job[] = [
    ...[true, false].flatMap((ids) => Object.keys(SCHEDULES).map((rate) => ({ rate, ids }))),
    ...Object.entries(TRANSPORTS).flatMap(([name, transport]) => batch(name, transport)),
    ...Object.keys(DUPLICATE_SCENARIOS).flatMap((scenario) => (['reset', 'skip-isolated'] as const).map((policy) => ({ rate: 'duplicates' as const, scenario, policy }))),
    ...SWEEP_MS.flatMap((baseMs) => batch(`fixed ${baseMs} ms`, { baseMs, jitterMs: 0 })),
  ];
  const results: (Evaluation | DuplicateResult)[] = Array(jobs.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < jobs.length) {
      const i = next++;
      results[i] = await new Promise<Evaluation | DuplicateResult>((resolve, reject) => {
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
    console.log(ids ? '### Snapshots with production ids (policy "verified-only")\n' : '### Snapshots without ids, as the Web SDK (experimental policy "pose-change")\n');
    console.log('| Rate | Agreement with native % | Missed / extra commits | Added delay median ms | Added delay p95 ms | Agreement with labels % |\n|---|---|---|---|---|---|');
    jobs.forEach((j, i) => {
      if (!('ids' in j) || j.ids !== ids) return;
      const r = results[i] as Evaluation;
      const agreement = r.native.agreement * 100;
      console.log(`| ${j.rate} | ${agreement.toFixed(1)} ${mark[grade('agreementPct', agreement)]} | ${r.native.misses} / ${r.native.extras} of ${r.native.windows} windows `
        + `| ${r.delayMedian.toFixed(1)} ${mark[grade('delayMedianMs', r.delayMedian)]} | ${r.delayP95.toFixed(1)} ${mark[grade('delayP95Ms', r.delayP95)]} | ${pct(r.intended.agreement)} |`);
    });
    console.log();
  }
  console.log('### Every sample, timestamped, in batches (policy "verified-only")\n');
  console.log('| Transport | Handled | Agreement with native % | Missed / extra commits | Added delay median ms | Added delay p95 ms | Interruptions per run | Safety violations |\n|---|---|---|---|---|---|---|---|');
  jobs.forEach((j, i) => {
    if (!('transport' in j)) return;
    const r = results[i] as BatchedEvaluation;
    const agreement = r.native.agreement * 100;
    console.log(`| ${j.name} | ${j.rate} | ${agreement.toFixed(1)} ${mark[grade('agreementPct', agreement)]} | ${r.native.misses} / ${r.native.extras} of ${r.native.windows} windows `
      + `| ${r.delayMedian.toFixed(1)} ${mark[grade('delayMedianMs', r.delayMedian)]} | ${r.delayP95.toFixed(1)} ${mark[grade('delayP95Ms', r.delayP95)]} | ${(r.interruptions / PHASES).toFixed(0)} | ${r.violations} |`);
  });
  console.log();
  console.log(`### Duplicate device timestamps (local transport, on arrival; ${PHASES} random placements; ${CALIBRATIONS} calibrations)\n`);
  console.log('| Scenario | Policy | Agreement with clean native % | Missed / extra | Forced releases per min | Interrupted holds | Sound lost % | Failed calibrations % | Safety violations |\n|---|---|---|---|---|---|---|---|---|');
  jobs.forEach((j, i) => {
    if (!('scenario' in j)) return;
    const r = results[i] as DuplicateResult;
    console.log(`| ${j.scenario} (${r.duplicates}) | ${j.policy} | ${pct(r.agreement)} | ${r.misses} / ${r.extras} | ${r.releasesPerMin.toFixed(2)} | ${r.interruptedHolds} (${pct(r.interruptedShare)} %) `
      + `| ${r.lostSoundPct.toFixed(1)} | ${pct(r.calibrationFailures)} | ${r.violations} |`);
  });
  console.log();
  console.log(`Native itself against the labels: ${base.agree}/${base.windows} windows (${pct(base.agreement)} %), ${base.misses} missed, ${base.extras} extra.`);
  console.log(CATEGORIES.map((c) => `${c} ${base.byCategory[c]!.agree}/${base.byCategory[c]!.windows}`).join(', '));
}
