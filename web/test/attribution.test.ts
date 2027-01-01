/** Which sample decided a commit: by the recorded input index, never by time. Poses of one message share their arrival time. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import type { EngineInput } from '../src/core/types.ts';
import { decidingPoses } from '../src/record/attribution.ts';
import { Diagnostic, LIMITS, type RunInfo } from '../src/record/diagnostic.ts';
import { exportFiles } from '../src/record/export.ts';
import { importFiles } from '../src/record/import.ts';
import { batchInputs, runChecked, TRANSPORTS } from '../src/replay/batched.ts';
import { faultTrace } from '../src/replay/faults.ts';
import { frameTimes } from '../src/replay/sampler.ts';

const INFO: RunInfo = { createdUtc: '2026-01-01T00:00:00.000Z', stationary: false, load: 'minimal', environment: { userAgent: 'test', crossOriginIsolated: true, devicePixelRatio: 1, screen: [1, 1] } };
const trace = faultTrace();
const frames = frameTimes({ hz: 30 }, 0, trace.samples.at(-1)!.tMs + 50, 1);
const direct = runChecked(batchInputs(trace, frames, TRANSPORTS.none!, 1, { handling: 'arrival' }), DEFAULT_CONFIG, trace).commits;

function record(inputs: readonly EngineInput[], limits = LIMITS): Diagnostic {
  const d = new Diagnostic(DEFAULT_CONFIG, INFO, limits);
  for (const i of inputs) d.push(i);
  return d;
}
/** All samples of up to 33 ms share one arrival time, as in one message after a busy main thread. */
const bunched = batchInputs(trace, frames, TRANSPORTS.none!, 1, { handling: 'frame' });

test('several poses with one arrival time: the one that completed the dwell is named, not the last of them', () => {
  const d = record(bunched);
  const got = decidingPoses(importFiles(exportFiles(d)));
  assert.deepEqual(got.map((c) => [c.pose.production!.tMs, c.chord]), direct.map((c) => [c.dataMs, c.chord]));
  // The case is real only if later poses of the same moment followed the deciding one.
  const later = got.filter((c) => d.poses.some((p) => p.input.t === c.pose.t && p.input.production!.seq > c.pose.production!.seq));
  assert.ok(later.length >= 1, 'no commit was decided in the middle of a batch: the test proves nothing');
});

test('the deciding pose may be the first, a middle or the last one of a batch', () => {
  const at = direct[0]!.dataMs; // production time of the sample that decides
  const position = (before: number, after: number): number => {
    const inputs = batchInputs(trace, frames, TRANSPORTS.none!, 1, { handling: 'arrival' })
      .filter((i) => i.type !== 'tick')
      // Everything around the deciding sample arrives in one moment; what is later keeps its order.
      .map((i) => (i.type === 'pose' && i.production!.tMs >= at - before && i.production!.tMs <= at + after ? { ...i, t: at + after } : i));
    const [first] = decidingPoses(importFiles(exportFiles(record(inputs))));
    const batch = inputs.filter((i) => i.type === 'pose' && i.t === first!.pose.t);
    assert.equal(first!.pose.production!.tMs, at);
    return batch.findIndex((i) => i.type === 'pose' && i.production!.seq === first!.pose.production!.seq) - batch.length;
  };
  assert.equal(position(0, 0), -1, 'alone');
  assert.ok(position(20, 0) === -1, 'last');
  assert.ok(position(20, 20) < -1, 'middle');
  assert.ok(position(0, 20) < -1, 'first');
});

test('inputs of another kind at the same moment do not take the place of a pose', () => {
  const inputs = bunched.flatMap((i): EngineInput[] => (i.type === 'pose' ? [i, { type: 'command', t: i.t, command: 'marker' }] : [i]));
  assert.deepEqual(decidingPoses(importFiles(exportFiles(record(inputs)))).map((c) => c.pose.production!.tMs), direct.map((c) => c.dataMs));
});

test('a commit whose pose was not stored is an error, not a guess', () => {
  const d = record(bunched, { ...LIMITS, poses: 700 });
  assert.ok(d.events.some((e) => e.event.type === 'raw_commit'));
  assert.throws(() => decidingPoses(importFiles(exportFiles(d))), /not recorded/);
});
