import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, withPolicy } from '../src/core/config.ts';
import type { EngineEvent } from '../src/core/engine.ts';
import type { EngineInput } from '../src/core/types.ts';
import { Diagnostic, LIMITS, type RunInfo } from '../src/record/diagnostic.ts';
import { exportFiles } from '../src/record/export.ts';
import { compareEvents, importFiles, replay } from '../src/record/import.ts';
import { readZip, writeZip } from '../src/record/zip.ts';
import { batchInputs, TRANSPORTS } from '../src/replay/batched.ts';
import { frameInputs, frameTimes } from '../src/replay/sampler.ts';
import { faultTrace } from '../src/replay/faults.ts';

const RUN: RunInfo = {
  createdUtc: '2026-01-01T00:00:00.000Z', stationary: false, load: 'minimal',
  environment: { userAgent: 'test', crossOriginIsolated: true, devicePixelRatio: 1, screen: [1920, 1080] },
};
const trace = faultTrace();
const frames = frameTimes({ hz: 60 }, trace.samples[0]!.tMs, trace.samples.at(-1)!.tMs, 1);
const end = frames.at(-1)!;

function record(ids: boolean, extra: EngineInput[] = []): Diagnostic {
  const d = new Diagnostic(withPolicy('pose-change'), RUN);
  const inputs = [...frameInputs(trace, frames, { ids }), ...extra].sort((a, b) => a.t - b.t);
  for (const i of inputs) d.push(i);
  for (const t of frames) d.frame({ tFrame: t, tStart: t + 0.4, workMs: 1.5 });
  return d;
}

test('an exported recording replays to identical logical events', () => {
  for (const ids of [true, false]) {
    const d = record(ids, [
      { type: 'command', t: end - 700, command: 'marker' },
      { type: 'visibility', t: end - 500, hidden: true },
      { type: 'visibility', t: end - 400, hidden: false },
      { type: 'command', t: end - 200, command: 'panic' },
      { type: 'command', t: end - 100, command: 'rearm' },
      { type: 'session_end', t: end + 1, session: 1, reason: 'operator' },
    ]);
    assert.ok(d.events.some((e) => e.event.type === 'raw_commit'), 'the recording must contain something to compare');
    const again = importFiles(readZip(writeZip(exportFiles(d))));
    const r = replay(again);
    assert.equal(r.identical, true, r.firstDifference ?? '');
    assert.equal(r.events.length, d.events.length);
  }
});

test('replay reports the first difference when a pose was altered', () => {
  const d = record(true);
  const files = exportFiles(d);
  const commit = d.events.find((e) => e.event.type === 'raw_commit')!;
  const lines = files['poses.csv']!.split('\n');
  const at = lines.findIndex((l) => l.startsWith(`${commit.n},`));
  lines.splice(at, 1); // the frame that committed
  const r = replay(importFiles({ ...files, 'poses.csv': lines.join('\n') }));
  assert.equal(r.identical, false);
  assert.match(r.firstDifference!, /recorded .*dwell_complete/);
});

test('unusual floats survive the CSV', () => {
  const d = new Diagnostic(withPolicy('pose-change'), RUN);
  d.push({ type: 'session_start', t: 0, session: 1, source: { kind: 'synthetic', label: 'x, "y"', productionIds: false, delivery: 'snapshot', sampleIntervalMs: null, requestedHz: 240, selectedHz: 240 } });
  const qs = [[0, 0, 0, 0], [NaN, 0, Infinity, -0], [1, 1e-17, -3.0000000000000004e-5, 0.1 + 0.2]] as const;
  qs.forEach((q, k) => d.push({ type: 'pose', t: k + 1 / 3, tFrame: null, session: 1, q, sdkEuler: [1, 2, 3], production: null }));
  const poses = importFiles(exportFiles(d)).inputs.filter((i) => i.type === 'pose');
  assert.deepEqual(poses.map((p) => p.q), qs.map((q) => [...q]));
  assert.ok(Object.is(poses[1]!.q[3], -0));
  assert.deepEqual(poses.map((p) => [p.t, p.tFrame]), [[1 / 3, null], [4 / 3, null], [7 / 3, null]]);
});

test('the export names every file, its clock, and why data is missing', () => {
  const files = exportFiles(record(false));
  assert.deepEqual(Object.keys(files).sort(), ['events.jsonl', 'frames.csv', 'poses.csv', 'session.json', 'summary.json']);
  const s = JSON.parse(files['session.json']!);
  assert.equal(s.config.policy, 'pose-change');
  assert.match(s.missing['reports.csv'], /synthetic/);
  assert.match(s.missing.production_time, /none/);
  assert.match(s.clocks.poses_t, /delivery/);
  assert.equal(s.sessions[0].source.kind, 'synthetic');
});

test('reports are exported once observed, without payload', () => {
  const d = record(false);
  d.report({ session: 1, tArrival: 10, tEvent: 9.5, role: 'imu_interface', reportId: 0, byteLength: 64 });
  const files = exportFiles(d);
  assert.equal(files['reports.csv'], 'session,t_arrival_ms,t_event_ms,role,report_id,byte_length\n1,10,9.5,imu_interface,0,64\n');
  assert.equal(JSON.parse(files['session.json']!).missing['reports.csv'], undefined);
});

test('a full table stops growing, is marked truncated, and refuses replay', () => {
  const d = new Diagnostic(withPolicy('pose-change'), RUN, { ...LIMITS, poses: 10 });
  for (const i of frameInputs(trace, frames.slice(0, 50), { ids: true })) d.push(i);
  assert.equal(d.poses.length, 10);
  const files = exportFiles(d);
  assert.deepEqual(JSON.parse(files['session.json']!).truncated, { poses: 40 });
  assert.throws(() => replay(importFiles(files)), /truncated/);
});

test('zip: damaged content is refused', () => {
  const z = writeZip({ 'a.txt': 'hello', 'b.json': '{"é":1}' });
  assert.deepEqual(readZip(z), { 'a.txt': 'hello', 'b.json': '{"é":1}' });
  const bad = z.slice();
  bad[30 + 5] = 120; // first content byte of a.txt
  assert.throws(() => readZip(bad), /a\.txt.*checksum/);
  assert.throws(() => readZip(new TextEncoder().encode('not a zip')), /not a zip/);
});

test('a batched recording replays exactly, device timestamps included', () => {
  const d = new Diagnostic(DEFAULT_CONFIG, RUN);
  // The page-time estimate wanders by 2 ms against the device clock, so a lost device timestamp would change the dwell.
  for (const i of batchInputs(trace, frames, TRANSPORTS.local!, 1)) {
    d.push(i.type !== 'pose' ? i : { ...i, production: { ...i.production!, tMs: i.production!.tMs - 1 + Math.sin(i.t / 90), deviceMs: i.production!.tMs + 5e6 } });
  }
  assert.ok(d.events.some((e) => e.event.type === 'raw_commit'));
  const again = importFiles(exportFiles(d));
  assert.deepEqual(again.inputs, [...d.poses, ...d.inputs].sort((a, b) => a.n - b.n).map((r) => r.input));
  assert.equal(replay(again).identical, true);
});

test('recordings of earlier formats are refused: rules or columns have changed since', () => {
  const files = exportFiles(record(true));
  for (const n of [1, 2]) {
    const old = files['session.json']!.replace('headmusic-w0-web/3', `headmusic-w0-web/${n}`);
    assert.throws(() => importFiles({ ...files, 'session.json': old }), /unsupported recording format/);
  }
});

test('replay in another browser version: rounding of a derived number is no difference, anything else is', () => {
  // Engines may round atan2 and asin differently: Chromium 159 recorded ...2260, V8 14.2 replays ...22597.
  const event = (max: number, change: object = {}): EngineEvent => ({
    id: 2, t: 4115.114999998361, session: 1, type: 'neutral_capture', state: 'inactive', chord: null, activeChord: null, reason: 'accepted',
    data: { accepted: true, samples: 608, q0: [0.04, 0, 0, 0.99], dispersionMaxDeg: max }, ...change,
  }) as EngineEvent;
  const recorded = [event(0.00361597987413226)];
  assert.deepEqual(compareEvents(recorded, recorded), { identical: true, rounded: 0, firstDifference: null });
  assert.deepEqual(compareEvents(recorded, [event(0.0036159798741322597)]), { identical: true, rounded: 1, firstDifference: null });
  for (const other of [
    event(0.00361598), event(0.0036159798741322597, { t: 4115.1149999983615 }), event(0.0036159798741322597, { chord: 'C' }),
    event(0, { data: { accepted: true, samples: 609, q0: [0.04, 0, 0, 0.99], dispersionMaxDeg: 0.00361597987413226 } }),
    event(0, { data: { accepted: false, samples: 608, q0: [0.04, 0, 0, 0.99], dispersionMaxDeg: 0.00361597987413226 } }),
    event(0, { data: { accepted: true, samples: 608, q0: [0.04, 0, 0], dispersionMaxDeg: 0.00361597987413226 } }),
    event(0, { data: { accepted: true, samples: 608, q0: [0.04, 0, 0, 0.99] } }),
    event(0, { data: { accepted: true, samples: 608, q0: [0.04, 0, 0, 0.99], dispersionMaxDeg: 0.00361597987413226, more: 1 } }),
  ]) {
    const r = compareEvents(recorded, [other]);
    assert.equal(r.identical, false, JSON.stringify(other));
    assert.match(r.firstDifference!, /^event 1: /);
  }
  assert.equal(compareEvents(recorded, []).identical, false);
  assert.equal(compareEvents([], recorded).identical, false);
});
