/** The simulated main thread: what a blocked page really does, which the first simulator got wrong. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, TICK_MS } from '../src/core/config.ts';
import { batchInputs, RESUME_ORDERS, runChecked, TRANSPORTS } from '../src/replay/batched.ts';
import { faultTrace } from '../src/replay/faults.ts';
import { frameTimes } from '../src/replay/sampler.ts';

const trace = faultTrace();
const ms = 20;
// 50 ms frames, and a block between two of them: the first simulator ignored it.
const slow = frameTimes({ hz: 20 }, 0, 8400, 1);
const at = slow.find((t) => t > 6000)! + 15;

for (const handling of ['frame', 'arrival'] as const) for (const resume of RESUME_ORDERS) {
  test(`block, ${handling}, ${resume} first: nothing runs during it, and everything overdue runs right at its end`, () => {
    assert.ok(!slow.some((t) => t >= at && t < at + ms), 'setup');
    const inputs = batchInputs(trace, slow, TRANSPORTS.local!, 1, { fault: { kind: 'block', at, ms }, handling, resume });
    assert.deepEqual(inputs.filter((i) => i.t >= at && i.t < at + ms), []);
    const after = inputs.filter((i) => i.t === at + ms);
    assert.equal(after.filter((i) => i.type === 'tick').length, 1, 'overdue timer firings are merged');
    if (handling === 'arrival') {
      assert.ok(after.filter((i) => i.type === 'pose').length >= 3, 'waiting messages run one after the other');
      assert.equal(after[0]!.type, resume === 'message' ? 'pose' : 'tick');
    }
  });
}

test('block: an overdue frame runs at its end, not at the next regular frame', () => {
  const frames = frameTimes({ hz: 60 }, 0, 8400, 1);
  const inputs = batchInputs(trace, frames, TRANSPORTS.local!, 1, { fault: { kind: 'block', at, ms: 250 }, handling: 'frame', resume: 'frame' });
  const poses = inputs.filter((i) => i.type === 'pose' && i.t === at + 250);
  assert.ok(poses.length > 40, 'the whole backlog is handed over');
});

test('time never runs backwards, and no sample is lost by blocking', () => {
  const frames = frameTimes({ variableMs: [7, 40] }, 0, 8400, 1);
  for (const handling of ['frame', 'arrival'] as const) for (const resume of RESUME_ORDERS) {
    const inputs = batchInputs(trace, frames, TRANSPORTS.moderate!, 1, { fault: { kind: 'block', at, ms: 500 }, handling, resume });
    inputs.forEach((i, k) => assert.ok(!k || i.t >= inputs[k - 1]!.t));
    const seqs = inputs.flatMap((i) => (i.type === 'pose' ? [i.production!.seq] : []));
    seqs.forEach((s, k) => assert.ok(!k || s === seqs[k - 1]! + 1));
  }
});

test('output outlives the age limit by one timer interval, or by the block itself: no rule can act on a blocked page', () => {
  const frames = frameTimes({ hz: 60 }, 0, 8400, 1);
  const overrun = (kind: 'transport' | 'block', stall: number): number =>
    runChecked(batchInputs(trace, frames, TRANSPORTS.local!, 1, { fault: { kind, at: 6300, ms: stall }, handling: 'arrival' }), DEFAULT_CONFIG, trace).overrunMs;
  assert.ok(overrun('transport', 500) <= TICK_MS);
  assert.ok(Math.abs(overrun('block', 500) - 400) < 10);
});
