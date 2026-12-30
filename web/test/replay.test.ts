import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { dot } from '../src/core/quaternion.ts';
import { SCHEDULES, frameTimes, frameInputs, runInputs, sampleInputs } from '../src/replay/sampler.ts';
import { compare, lcsLength, windows } from '../src/replay/score.ts';
import { CATEGORIES, buildTrace } from '../src/replay/trace.ts';

const trace = buildTrace();

test('the labelled trace covers at least 200 selections in every category, reproducibly', () => {
  assert.ok(trace.selections.length >= 200);
  for (const c of CATEGORIES) assert.ok(trace.selections.filter((s) => s.category === c).length >= 20, c);
  const again = buildTrace();
  assert.deepEqual(again.selections, trace.selections);
  assert.deepEqual(again.samples.at(-1), trace.samples.at(-1));
  trace.selections.forEach((s, i) => assert.notEqual(s.target, trace.selections[i - 1]?.target));
});

test('samples look like the G0 stream: 1 ms timestamps, w >= 0 with real sign jumps, float32 values', () => {
  let flips = 0;
  trace.samples.forEach((s, i) => {
    assert.ok(Number.isInteger(s.tMs) && s.q[0] >= 0 && s.q.every((v) => v === Math.fround(v)));
    const p = trace.samples[i - 1];
    if (p) { assert.ok(s.tMs > p.tMs); if (dot(p.q, s.q) < 0) flips++; }
  });
  assert.ok(flips > 50, `${flips} sign flips`);
  const rate = ((trace.samples.length - 1) * 1000) / (trace.samples.at(-1)!.tMs - trace.samples[0]!.tMs);
  assert.ok(Math.abs(rate - 202.483) < 0.01, `${rate} Hz`);
});

test('schedules cover 30/60/90/120/144 Hz and a variable rate', () => {
  assert.deepEqual(Object.keys(SCHEDULES), ['30', '60', '90', '120', '144', 'variable']);
  for (const hz of [30, 60, 90, 120, 144]) {
    const f = frameTimes(SCHEDULES[String(hz)]!, 0, 10_000, 1);
    assert.ok(Math.abs(f.length - hz * 10) <= 2);
  }
  const v = frameTimes(SCHEDULES.variable!, 0, 60_000, 1);
  const dt = v.slice(1).map((t, i) => t - v[i]!);
  assert.ok(Math.min(...dt) < 9 && Math.max(...dt) > 35);
});

test('a frame shows the newest sample produced so far, and says when it repeats one', () => {
  const inputs = frameInputs(trace, [1000, 1001, 1100], { ids: true });
  const poses = inputs.filter((i) => i.type === 'pose');
  for (const p of poses) assert.ok(p.production!.tMs <= p.t && p.t - p.production!.tMs < 6);
  assert.equal(poses[0]!.production!.seq, poses[1]!.production!.seq);
});

test('sequence comparison separates misses from extras per selection window', () => {
  assert.equal(lcsLength(['C', 'G', 'F'], ['C', 'F', 'Am']), 2);
  const sel = [0, 100, 200].map((t, index) => ({ index, target: 'C' as const, category: 'fast' as const, tStart: t, tHold: t + 50, tEnd: t + 100 }));
  const ref = windows([{ chord: 'C', t: 60 }, { chord: 'G', t: 160 }, { chord: 'F', t: 210 }, { chord: 'C', t: 260 }], sel);
  const got = windows([{ chord: 'C', t: 75 }, { chord: 'C', t: 270 }, { chord: 'Am', t: 280 }], sel);
  const r = compare(ref, got, sel);
  assert.deepEqual([r.agree, r.misses, r.extras, r.delays], [1, 2, 1, [15]]);
});

test('identical replay gives identical logical events', () => {
  const inputs = frameInputs(trace, frameTimes(SCHEDULES.variable!, 0, 40_000, 3), { ids: true });
  assert.deepEqual(runInputs(inputs, DEFAULT_CONFIG).events, runInputs(inputs, DEFAULT_CONFIG).events);
  assert.ok(sampleInputs(trace).length > trace.samples.length);
});
