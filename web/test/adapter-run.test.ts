/** The analysis of an exported adapter run, on runs whose content is known. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import type { EngineInput } from '../src/core/types.ts';
import { analyseAdapterRun, arrivalDelays } from '../src/record/adapter-run.ts';
import { Diagnostic, type RunInfo } from '../src/record/diagnostic.ts';
import { exportFiles } from '../src/record/export.ts';
import { importFiles, type Recording } from '../src/record/import.ts';
import { batchInputs, TRANSPORTS } from '../src/replay/batched.ts';
import { DUPLICATE_SCENARIOS, withDuplicates } from '../src/replay/duplicates.ts';
import { faultTrace } from '../src/replay/faults.ts';
import { frameTimes } from '../src/replay/sampler.ts';
import type { Trace } from '../src/replay/trace.ts';
import { World } from './fake-adapter.ts';

const INFO: RunInfo = { createdUtc: '2026-01-01T00:00:00.000Z', stationary: true, load: 'minimal', environment: { userAgent: 'test', crossOriginIsolated: true, devicePixelRatio: 1, screen: [1, 1] } };
const base = faultTrace();

/** As the page records it: produced 0.2 ms before the SDK callback, a duplicate 1 ms after its predecessor, handled 2 ms later. */
function record(trace: Trace, change: (i: EngineInput) => EngineInput | null = (i) => i): Recording {
  const d = new Diagnostic(DEFAULT_CONFIG, INFO);
  const lag = new Map(trace.samples.map((s) => [s.seq, s.lagMs ?? 0]));
  const frames = frameTimes({ hz: 60 }, 0, trace.samples.at(-1)!.tMs + 50, 1);
  for (const i of batchInputs(trace, frames, TRANSPORTS.none!, 1, { handling: 'arrival' })) {
    const producedNs = i.type === 'pose' ? BigInt(Math.round(i.production!.tMs * 1e6)) + 10n ** 16n : 0n;
    const x = change(i.type !== 'pose' ? i : { ...i, t: i.t + 2.2, native: { producedNs, arrivalNs: producedNs + 200_000n + BigInt(lag.get(i.production!.seq)! * 1_000_000) } });
    if (x) d.push(x);
  }
  return importFiles(exportFiles(d));
}

test('delay runs from the native arrival to the page\'s handler', () => {
  const d = arrivalDelays(record(base).inputs);
  assert.equal(d.length, base.samples.length);
  // The first few wait together for the start of the page.
  for (const x of d.slice(10)) assert.ok(Math.abs(x.ms - 2) < 1e-6, String(x.ms));
});

test('a clean run: no duplicates, nothing missing, and both policies the same', () => {
  const r = analyseAdapterRun(record(base));
  assert.deepEqual([r.samples, r.missing, r.duplicates.length], [base.samples.length, 0, 0]);
  assert.deepEqual(r.policies.reset, r.policies['skip-isolated']);
  assert.equal(r.policies.reset.calibrationsRejected, 0);
});

test('duplicates are listed with what the decision needs: lag, angle, isolation', () => {
  const trace = withDuplicates(base, { perS: 1, pattern: [0, 10] }, 3, 1000);
  const expected = trace.samples.filter((s) => s.lagMs);
  assert.ok(expected.length >= 6);
  const r = analyseAdapterRun(record(trace));
  assert.deepEqual(r.duplicates.map((d) => d.seq), expected.map((s) => s.seq));
  assert.ok(r.duplicates.every((d) => Math.abs(d.lagMs! - 1) < 1e-6 && d.stepDeg < 2));
  assert.deepEqual(r.duplicates.slice(0, 2).map((d) => d.isolated), [true, false], 'the second of a pair, 50 ms later, is not isolated');
});

test('the recorded inputs are judged under both policies, whichever was active', () => {
  const trace = withDuplicates(base, DUPLICATE_SCENARIOS['G0 rate x 10']!, 2, 5000);
  const { reset, 'skip-isolated': skip } = analyseAdapterRun(record(trace)).policies;
  assert.ok(reset.forcedReleases > skip.forcedReleases, `${reset.forcedReleases} ${skip.forcedReleases}`);
  assert.ok(reset.calibrationsRejected > skip.calibrationsRejected);
  assert.equal(reset.calibrations, skip.calibrations);
});

test('a hole in the numbers is reported as missing samples', () => {
  const r = analyseAdapterRun(record(base, (i) => (i.type === 'pose' && i.production!.seq >= 500 && i.production!.seq < 507 ? null : i)));
  assert.equal(r.missing, 7);
});

test('a run without native arrival times cannot be analysed', () => {
  assert.throws(() => analyseAdapterRun(record(base, (i) => { if (i.type !== 'pose') return i; const { native: _, ...rest } = i; return rest; })), /--diagnostics/);
});

test('an export through the glasses is labelled physical, one from a simulated source is not', () => {
  for (const [source, evidence] of [['viture', /^physical: .*native adapter/], ['synthetic', /^simulation/], ['replay', /^simulation/]] as const) {
    const w = new World();
    w.kind = source;
    w.run.info = { ...w.run.info, stationary: true };
    w.connect().run_(11_000);
    const files = exportFiles(w.run);
    const s = JSON.parse(files['summary.json']!);
    assert.match(s.evidence, evidence, source);
    assert.deepEqual(Object.keys(s.sessions[0].acceptance), source === 'viture' ? ['rmsJitterDeg', 'driftDegPerMin'] : []);
    assert.equal(JSON.parse(files['session.json']!).missing['reports.csv'], 'the native adapter reads no HID reports');
  }
});
