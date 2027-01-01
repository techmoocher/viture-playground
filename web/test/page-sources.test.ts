import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecordingPlayer, SyntheticSource, type DemoMode } from '../src/app/sources.ts';
import { DEFAULT_CONFIG, withPolicy } from '../src/core/config.ts';
import { Diagnostic, type RunInfo } from '../src/record/diagnostic.ts';
import { exportFiles } from '../src/record/export.ts';
import { importFiles } from '../src/record/import.ts';
import { faultTrace } from '../src/replay/faults.ts';

const INFO: RunInfo = {
  createdUtc: '', stationary: false, load: 'minimal',
  environment: { userAgent: '', crossOriginIsolated: true, devicePixelRatio: 1, screen: [1, 1] },
};
const trace = faultTrace();

function play(mode: DemoMode, onFrame: (s: SyntheticSource, elapsed: number) => void = () => {}, cfg = DEFAULT_CONFIG): Diagnostic {
  const d = new Diagnostic(cfg, INFO);
  const s = new SyntheticSource(trace, mode, (i) => d.push(i));
  let t = 50_000; // a page that has been open for a while
  s.start(t);
  while (s.running) {
    t += 1000 / 60;
    s.frame(t, t);
    onFrame(s, t - 50_000);
  }
  return d;
}
const count = (d: Diagnostic, type: string): number => d.events.filter((e) => e.event.type === type).length;

test('the demo calibrates itself, commits with ids, and ends its session', () => {
  const d = play('ids');
  assert.equal(count(d, 'neutral_capture'), 1);
  assert.ok(count(d, 'raw_commit') > 0);
  assert.equal(count(d, 'session_end'), 1);
});

test('the same motion without ids is shown but never controls', () => {
  const d = play('no-ids');
  assert.equal(count(d, 'raw_commit'), 0);
  assert.equal(count(d, 'dwell_start'), 0);
  assert.ok(d.poses.some((p) => p.record?.euler));
});

test('a frozen pose interrupts, although frames continue', () => {
  const commitAt = play('ids').events.find((e) => e.event.type === 'raw_commit')!.event.t - 50_000;
  let frozen = false;
  const d = play('ids', (s, elapsed) => {
    if (!frozen && elapsed > commitAt - 40) { frozen = true; s.freeze(500); }
  });
  const first = d.events.find((e) => e.event.type === 'raw_commit')?.event.t ?? Infinity;
  assert.ok(first - 50_000 > commitAt + 400, 'no commit while frozen');
  assert.ok(d.events.some((e) => e.event.type === 'interruption' && e.event.reason === 'evidence_gap'));
});

test('the batched demo delivers every sample and commits; a delivery stall releases output and the late samples do nothing', () => {
  const d = play('batched');
  assert.equal(d.poses.length, trace.samples.length - 1); // sample 0 is the start itself
  assert.ok(count(d, 'raw_commit') > 0);
  const commitAt = d.events.find((e) => e.event.type === 'raw_commit')!.event.t - 50_000;
  let frozen = false;
  const f = play('batched', (s, elapsed) => { if (!frozen && elapsed > commitAt) { frozen = true; s.freeze(500); } });
  assert.equal(f.poses.length, d.poses.length, 'nothing is lost');
  const late = f.events.filter((e) => e.event.t > 50_000 + commitAt && e.event.t < 50_000 + commitAt + 560).map((e) => [e.event.type, e.event.reason]);
  assert.deepEqual(late.filter(([type]) => type === 'raw_commit'), []);
  assert.ok(late.some(([type, reason]) => type === 'output_release' && reason === 'stale'));
});

test('restarting gives a new session number', () => {
  const d = new Diagnostic(DEFAULT_CONFIG, INFO);
  const s = new SyntheticSource(trace, 'ids', (i) => d.push(i));
  s.start(0); s.frame(16, 16); s.stop(20, 'operator'); s.start(30);
  assert.deepEqual(d.inputs.map((r) => [r.input.type, 'session' in r.input ? r.input.session : 0]),
    [['session_start', 1], ['session_end', 1], ['session_start', 2]]);
});

test('a recording plays at its own pace and reports whether its events were reproduced', () => {
  const rec = importFiles(exportFiles(play('ids', undefined, withPolicy('pose-change'))));
  const d = new Diagnostic(rec.config, INFO);
  const p = new RecordingPlayer(rec, (i) => d.push(i));
  p.start(9000);
  p.frame(9000 + 1000);
  assert.ok(d.poses.length > 50 && d.poses.length < 65);
  assert.ok(Math.abs(p.time(9000 + 1000) - rec.inputs[0]!.t - 1000) < 1e-6);
  assert.equal(p.running, true);
  p.frame(9000 + 1e6);
  assert.equal(p.running, false);
  assert.deepEqual(p.result(d.events.map((e) => e.event)), { identical: true, rounded: 0, firstDifference: null });
});
