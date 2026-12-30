import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { BATCH_FAULTS, TRANSPORTS, arrivals, batchInputs, runChecked } from '../src/replay/batched.ts';
import { OFFSETS_MS, STALLS_MS, faultTrace } from '../src/replay/faults.ts';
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

test('with no delay and a callback per sample, the batched path commits exactly like native', () => {
  const inputs = batchInputs(trace, trace.samples.map((s) => s.tMs), TRANSPORTS.none!, 1);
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

for (const kind of BATCH_FAULTS) {
  test(`batched, ${kind} faults: no commit without 80 ms of consecutive data, no output on data older than 100 ms`, () => {
    const bad: string[] = [];
    let runs = 0;
    for (const rate of ['60', '120', 'variable']) for (const name of ['local', 'moderate']) for (const ms of STALLS_MS) for (const offset of OFFSETS_MS) {
      runs++;
      const inputs = batchInputs(small, framesOf(rate, runs), TRANSPORTS[name]!, runs, { kind, at: 6000 + offset, ms });
      const r = runChecked(inputs, DEFAULT_CONFIG, small);
      const chords = r.commits.map((c) => c.chord).join();
      if (!['G,F', 'G,C,F'].includes(chords)) r.violations.push(`sequence ${chords}`);
      if (r.violations.length) bad.push(`${rate} ${name} ${ms} ms @${offset}: ${r.violations.join('; ')}`);
    }
    assert.equal(runs, 432);
    assert.deepEqual(bad.slice(0, 8), [], `${bad.length} of ${runs} runs violate`);
  });
}

test('long transport stalls release output and recover, and never commit on old data', () => {
  const r = evaluateBatched(trace, native, SCHEDULES['60']!, TRANSPORTS.outages!, DEFAULT_CONFIG, 2);
  assert.equal(r.violations, 0);
  assert.ok(r.interruptions > 10);
  assert.ok(r.commits > 200);
});

test('the checker itself notices a commit on too little data and output on old data', () => {
  const inputs = batchInputs(small, framesOf('60', 1), TRANSPORTS.local!, 1, { kind: 'transport', at: 5300, ms: 500 });
  const lax = { ...DEFAULT_CONFIG, freshness: { ...DEFAULT_CONFIG.freshness, staleMs: 1000 } };
  assert.match(runChecked(inputs, lax, small).violations.join(), /output .* old/);
  const quick = { ...DEFAULT_CONFIG, gesture: { ...DEFAULT_CONFIG.gesture, dwellMs: 30 } };
  assert.match(runChecked(inputs, quick, small).violations.join(), /committed on/);
});
