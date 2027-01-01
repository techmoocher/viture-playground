import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { TRANSPORTS, arrivals, batchInputs, runChecked } from '../src/replay/batched.ts';
import { faultTrace } from '../src/replay/faults.ts';
import { SCHEDULES, frameTimes, runInputs } from '../src/replay/sampler.ts';
import { buildTrace } from '../src/replay/trace.ts';
import { evaluateBatched, loadNativeReference } from '../tools/evaluate.ts';

const trace = buildTrace();
const native = loadNativeReference();
const small = faultTrace();
const framesOf = (rate: string, seed: number): number[] => frameTimes(SCHEDULES[rate]!, 0, 8400, seed);

test('the provider delivers every sample once, in order, never before it was made plus the base delay', () => {
  for (const [name, transport] of Object.entries(TRANSPORTS)) {
    const at = arrivals(trace.samples, transport, 1);
    at.forEach((a, i) => {
      assert.ok(a >= trace.samples[i]!.tMs + transport.baseMs, name);
      if (i) assert.ok(a >= at[i - 1]!, `${name}: an ordered channel`);
    });
    const last = at.at(-1)!;
    const poses = batchInputs(trace, frameTimes(SCHEDULES.variable!, 1000, last + 50, 2), transport, 1).filter((i) => i.type === 'pose');
    assert.deepEqual(poses.map((p) => p.production!.seq), trace.samples.map((s) => s.seq), name);
    assert.ok(new Set(poses.map((p) => p.t)).size < poses.length / 2, 'several samples share a frame');
  }
});

test('with no delay and handling on arrival, the batched path commits exactly like native', () => {
  const inputs = batchInputs(trace, frameTimes({ hz: 60 }, 1000, trace.samples.at(-1)!.tMs + 20, 1), TRANSPORTS.none!, 1, { handling: 'arrival' });
  assert.deepEqual(runInputs(inputs, DEFAULT_CONFIG).commits, native.commits);
});

for (const rate of ['60', '120', 'variable']) {
  test(`batched at ${rate}: the same decisions as native for every ordinary transport`, () => {
    for (const name of ['none', 'local', 'moderate', 'hiccups']) {
      const r = evaluateBatched(trace, native, SCHEDULES[rate]!, TRANSPORTS[name]!, DEFAULT_CONFIG, 2);
      assert.equal(r.native.agreement, 1, `${name}: ${r.native.misses} missed, ${r.native.extras} extra`);
      assert.equal(r.violations, 0);
    }
  });
}

test('long transport stalls release output and recover, and never commit on old data', () => {
  const r = evaluateBatched(trace, native, SCHEDULES['60']!, TRANSPORTS.outages!, DEFAULT_CONFIG, 2);
  assert.equal(r.violations, 0);
  assert.ok(r.interruptions > 10);
  assert.ok(r.commits > 200);
});

test('the checker itself notices a commit on too little data and output on old data', () => {
  const inputs = batchInputs(small, framesOf('60', 1), TRANSPORTS.local!, 1, { fault: { kind: 'transport', at: 5300, ms: 500 } });
  const lax = { ...DEFAULT_CONFIG, freshness: { ...DEFAULT_CONFIG.freshness, staleMs: 1000 } };
  assert.match(runChecked(inputs, lax, small).violations.join(), /output .* old/);
  const quick = { ...DEFAULT_CONFIG, gesture: { ...DEFAULT_CONFIG.gesture, dwellMs: 30 } };
  assert.match(runChecked(inputs, quick, small).violations.join(), /committed on/);
});
