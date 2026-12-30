/**
 * Compares the web engine with the REAL Python GestureFSM (ca0f780), run by scripts/w0_native_reference.py on the
 * same trace. The fixture stores the trace hash, so a changed trace cannot be compared with old native results.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, withPolicy } from '../src/core/config.ts';
import { SCHEDULES } from '../src/replay/sampler.ts';
import { PHASES, evaluate, loadNativeReference, traceHash } from '../tools/evaluate.ts';
import { sampleInputs, runInputs } from '../src/replay/sampler.ts';
import { buildTrace } from '../src/replay/trace.ts';

const trace = buildTrace();
const native = loadNativeReference();

test('the native reference was produced from exactly this trace, by the reference revision', () => {
  assert.equal(native.traceSha256, traceHash(trace));
  assert.equal(native.revision, 'ca0f78094f23e56abea54e07461a6a55ed31dae3');
});

test('at the native sample rate the port commits the same chords on the same samples as the Python FSM', () => {
  const web = runInputs(sampleInputs(trace), DEFAULT_CONFIG).commits;
  assert.ok(native.commits.length > 200);
  assert.deepEqual(web, native.commits);
});

/**
 * Regression bounds, not the acceptance verdict: tools/report.ts compares the same numbers with the issue's
 * limits and prints pass or fail. At 60 Hz the p95 delay sits at the 35 ms limit, so it is bounded a little above.
 */
const BOUNDS: Record<string, { agreement: number; median: number; p95: number }> = {
  30: { agreement: 0.9, median: 35, p95: 75 },
  60: { agreement: 0.95, median: 15, p95: 40 },
  90: { agreement: 0.97, median: 15, p95: 32 },
  120: { agreement: 0.97, median: 10, p95: 25 },
  144: { agreement: 0.97, median: 10, p95: 20 },
  variable: { agreement: 0.93, median: 30, p95: 80 },
};
for (const [name, schedule] of Object.entries(SCHEDULES)) {
  test(`frame-paced at ${name}: agreement with native and added delay stay within bounds`, () => {
    const r = evaluate(trace, native, schedule, DEFAULT_CONFIG, true);
    const b = BOUNDS[name]!;
    assert.equal(r.native.windows, trace.selections.length * PHASES);
    assert.ok(r.native.agreement >= b.agreement, `agreement ${r.native.agreement}`);
    assert.ok(r.delayMedian <= b.median && r.delayP95 <= b.p95, `delay ${r.delayMedian} / ${r.delayP95}`);
  });
}

test('a stream without production identity commits nothing under the default policy', () => {
  const r = evaluate(trace, native, SCHEDULES['60']!, DEFAULT_CONFIG, false);
  assert.equal(r.commits, 0);
});

test('the experimental pose-change policy is evaluated separately on the same trace', () => {
  const r = evaluate(trace, native, SCHEDULES['60']!, withPolicy('pose-change'), false);
  assert.ok(r.commits > 200);
});
