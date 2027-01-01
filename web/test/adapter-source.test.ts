/** The page's side of the native adapter, against a simulated adapter whose true times are known. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CLOCK } from '../src/live/clock-map.ts';
import { exportFiles } from '../src/record/export.ts';
import { importFiles, replay } from '../src/record/import.ts';
import { World } from './fake-adapter.ts';

const sessions = (w: World): string[] => w.inputs.flatMap((i) => (i.type === 'session_start' ? ['start'] : i.type === 'session_end' ? [i.reason] : []));
const clocks = (w: World): string[] => w.inputs.flatMap((i) => (i.type === 'clock' ? [i.problem ?? 'ok'] : []));
/** No sample may look fresher than it is; nor older than the permitted uncertainty. */
function honest(w: World, from = 0): void {
  for (const { input, truth } of w.poses.slice(from)) {
    const error = truth - input.production!.tMs;
    assert.ok(error >= -0.002 && error <= CLOCK.maxUncertaintyMs, `error ${error} ms at ${input.t}`);
  }
}

test('offset, drift, delay and jitter never make data look fresher than it is', () => {
  for (const driftPpm of [-150, 0, 150]) for (const [up, down, jitter] of [[0.2, 0.2, 0], [0.1, 3, 1], [3, 0.1, 1]] as const) {
    const w = new World();
    Object.assign(w, { driftPpm, up, down, jitter });
    w.connect().run_(8000);
    assert.deepEqual(sessions(w), ['start'], `${driftPpm} ${up} ${down}`);
    assert.ok(w.poses.length > 1500);
    honest(w);
  }
});

test('a session starts with the stream only once the clocks are known to 5 ms', () => {
  const w = new World();
  w.up = w.down = 4;
  w.connect().run_(2000);
  assert.equal(w.inputs.length, 0);
  w.up = w.down = 1;
  w.run_(200);
  const start = w.inputs[0]!;
  assert.ok(start.type === 'session_start');
  assert.deepEqual(start.source, { kind: 'native-adapter', label: 'Native adapter, synthetic', physical: false, productionIds: true, delivery: 'batched', sampleIntervalMs: 5, requestedHz: 240, selectedHz: 240 });
});

test('samples are handed over on arrival, exactly once, in order, with device time and number intact', () => {
  const w = new World().connect();
  w.run_(1000);
  const p = w.poses.map((x) => x.input.production!);
  p.forEach((x, i) => { if (i) { assert.equal(x.seq, p[i - 1]!.seq + 1); assert.equal(x.deviceMs! - p[i - 1]!.deviceMs!, 5); } });
  assert.ok(w.poses.every((x) => x.input.tFrame === null && x.input.t - x.truth < 1.2));
});

test('every delivered sample is acknowledged, used or not', () => {
  const w = new World();
  w.answers = false; // never synchronised
  w.connect().run_(1000);
  assert.equal(w.poses.length, 0);
  assert.ok(w.acked >= w.rows - 1 && w.acked > 190);
});

test('no more answers: control is blocked when the synchronisation expires, and resumes in the same session', () => {
  const w = new World().holding();
  assert.equal(w.active, 'G');
  w.answers = false;
  w.run_(CLOCK.expiryMs - CLOCK.pingMs - 100);
  assert.equal(w.active, 'G', 'not before');
  w.run_(CLOCK.pingMs + 200);
  assert.equal(w.active, null);
  assert.deepEqual(w.events('output_release'), ['clock_expired']);
  assert.ok(w.reasons().includes('clock_unsynchronised'));
  const before = w.poses.length;
  w.run_(1000);
  assert.equal(w.poses.length, before, 'no sample is used meanwhile');
  w.answers = true;
  w.run_(500);
  assert.deepEqual(clocks(w), ['expired', 'ok']);
  assert.deepEqual(sessions(w), ['start']);
  assert.deepEqual(w.reasons(), [], 'neutral is kept: the head did not change its reference');
  assert.equal(w.active, null, 'the key under the head stays blocked until the head leaves it');
  w.yaw = 31;
  w.run_(200);
  assert.equal(w.active, 'C');
  honest(w);
});

test('the synchronisation expires even if no message arrives at all', () => {
  const w = new World().holding();
  w.answers = w.sensor = false;
  w.run_(CLOCK.expiryMs + 100);
  assert.deepEqual(clocks(w), ['expired']);
});

test('an answer to a ping that was never sent proves nothing', () => {
  const w = new World().holding();
  w.send({ type: 'pong', t0: w.page() + 50, host: w.ns(w.host()) });
  w.run_(20);
  assert.deepEqual(sessions(w), ['start']);
  assert.equal(w.active, 'G');
});

test('a connection that was replaced can neither deliver nor end anything', () => {
  const w = new World().holding();
  const old = w.socket!;
  w.source.stop('operator');
  w.connect().run_(300);
  const n = w.inputs.length;
  old.onmessage!({ data: JSON.stringify({ type: 'stream_end', reason: 'late' }) });
  old.onclose!({ code: 1000, reason: '' });
  assert.equal(w.inputs.length, n);
  assert.equal(w.source.state, 'streaming');
});

test('the engine: a clock problem belongs to its session and ends with it', () => {
  const w = new World().holding();
  const session = w.poses.at(-1)!.input.session;
  w.run.push({ type: 'clock', t: w.page(), session: session - 1, problem: 'expired' });
  assert.equal(w.active, 'G', 'a late report of an earlier session is ignored');
  w.run.push({ type: 'clock', t: w.page(), session, problem: 'expired' });
  assert.equal(w.active, null);
  w.stream(2);
  w.run_(100);
  assert.ok(!w.reasons().includes('clock_unsynchronised'));
});

test('answers that became slow do not keep the synchronisation alive', () => {
  const w = new World().holding();
  w.up = w.down = 4;
  w.run_(CLOCK.expiryMs + 200);
  assert.deepEqual(clocks(w), ['expired']);
  assert.equal(w.active, null);
});

test('an answer that is precise only without the timer resolution counts as none: the next ping follows after 100 ms', () => {
  const w = new World();
  w.up = w.down = 2.45; // delivered in steps of 0.5 ms: 5 ms, so 5.2 ms with the resolution
  w.connect().run_(1000);
  assert.equal(w.inputs.length, 0);
  const pings = w.sent.filter((m) => m['type'] === 'ping').length;
  assert.ok(pings >= 8 && pings <= 11, String(pings));
});

test('sleep with both clocks running: blocked until a new answer confirms the clocks, then the same session', () => {
  const w = new World().holding();
  w.sleep(60_000, { page: true, host: true });
  const before = w.poses.length;
  w.answers = false;
  w.run_(300);
  assert.equal(w.active, null);
  assert.equal(w.poses.length, before, 'nothing is used before the confirmation');
  w.answers = true;
  w.run_(500);
  assert.deepEqual(clocks(w), ['revalidating', 'ok']);
  assert.deepEqual(sessions(w), ['start']);
  honest(w);
});

for (const [name, clock] of Object.entries({ 'the host clock stopped': { page: true, host: false }, 'the page clock stopped': { page: false, host: true } })) {
  test(`sleep during which ${name}: the session ends, and a new one needs a new neutral`, () => {
    const w = new World().holding();
    const before = w.poses.length;
    w.sleep(60_000, clock);
    w.run_(1000);
    assert.deepEqual(sessions(w), ['start', 'clock_step', 'start']);
    assert.equal(w.active, null);
    assert.ok(w.reasons().includes('no_neutral'));
    // If the page clock stood still, a message that was under way looks fresh, and nothing on the page can tell. It is one
    // message at most: the next one, sent after the sleep, shows the step.
    const unseen = w.poses.slice(before).filter((p) => p.input.production!.tMs > p.truth + 1).length;
    assert.ok(unseen <= (clock.page ? 0 : 1), String(unseen));
    honest(w, before + unseen);
  });
}

test('a page clock that jumps back is noticed with the next message, before any sample is used', () => {
  const w = new World().holding();
  w.pageAhead -= 50;
  const at = w.t;
  w.run_(6);
  assert.deepEqual(sessions(w), ['start', 'clock_step']);
  assert.ok(w.t - at <= 6);
  w.run_(500);
  honest(w);
});

test('a page clock that jumps ahead makes data look older, never fresher, and ends the session at the next answer', () => {
  const w = new World().holding();
  w.pageAhead += 50;
  w.run_(CLOCK.pingMs + 100);
  assert.deepEqual(sessions(w), ['start', 'clock_step', 'start']);
  for (const { input, truth } of w.poses) assert.ok(input.production!.tMs <= truth + 0.002);
});

test('a blocked page: nothing from the backlog acts, and the stream recovers', () => {
  const w = new World().holding();
  w.yaw = 31;
  w.blocked = true;
  w.run_(500);
  w.blocked = false;
  w.run_(5);
  assert.equal(w.active, null);
  assert.deepEqual(w.events('raw_commit').length, 1, 'C was held in the backlog for 500 ms and must not sound');
  w.run_(300);
  assert.deepEqual(w.reasons(), []);
  assert.deepEqual(sessions(w), ['start']);
  honest(w);
});

test('a closed connection ends the session at once; so does the end of the stream', () => {
  const w = new World().holding();
  w.drop();
  assert.equal(w.active, null);
  assert.equal(w.source.state, 'idle');
  assert.deepEqual(sessions(w), ['start', 'adapter_disconnected']);

  const v = new World().holding();
  v.sensor = false;
  v.send({ type: 'stream_end', reason: 'usb_device_removed' });
  v.run_(1);
  assert.deepEqual(sessions(v), ['start', 'usb_device_removed']);
  v.stream(2);
  v.sensor = true;
  v.run_(100);
  assert.deepEqual(sessions(v), ['start', 'usb_device_removed', 'start']);
  assert.ok(v.reasons().includes('no_neutral'));
});

test('a refusal is shown with the adapter\'s reason', () => {
  const w = new World().connect();
  w.drop(4001, 'wrong token');
  assert.ok(w.notes.some((n) => n.includes('wrong token')));
});

test('the operator\'s stop closes the connection and nothing that is still under way is used', () => {
  const w = new World().holding();
  w.source.stop('operator');
  assert.notEqual(w.closed, null);
  const n = w.inputs.length;
  w.run_(100);
  assert.equal(w.inputs.length, n);
  assert.deepEqual(sessions(w), ['start', 'operator']);
});

const row = [0, '5', '5', 1, 0, 0, 0];
for (const [name, text] of Object.entries({
  'not JSON': 'x', 'not an object': '[]', 'unknown type': '{"type":"chord"}', 'another version': '{"type":"welcome","version":2,"source":"synthetic","diagnostics":false}',
  'a number for a time': JSON.stringify({ type: 'samples', sent: 5, rows: [row] }), 'a short row': JSON.stringify({ type: 'samples', sent: '5', rows: [row.slice(1)] }),
  'text in a quaternion': JSON.stringify({ type: 'samples', sent: '5', rows: [[...row.slice(0, 6), '0']] }),
  'no interval': JSON.stringify({ type: 'stream_start', connection: 1, requested_hz: 240, selected_hz: 240, sample_interval_ms: 0 }),
})) {
  test(`malformed message (${name}): the connection is closed and the session ends`, () => {
    const w = new World().holding();
    w.raw(text);
    assert.notEqual(w.closed, null);
    assert.deepEqual(sessions(w), ['start', 'protocol_error']);
    assert.equal(w.active, null);
  });
}

test('a non-finite number arrives as null and is rejected as an invalid pose', () => {
  const w = new World().holding();
  w.decorate = (m) => { (m['rows'] as unknown[][])[0]![4] = null; return m; };
  w.run_(6);
  assert.deepEqual(w.events('output_release'), ['last_sample_invalid']);
});

test('diagnostics are compared with the page\'s own verdict, and control never depends on them', () => {
  const plain = new World().holding();
  const w = new World();
  let n = 0;
  w.decorate = (m) => {
    const seq = (m['rows'] as number[][])[0]![0]!;
    // The native side claims every 100th sample is invalid. The page does not agree and carries on.
    return { ...m, rx: [(m['rows'] as string[][])[0]![2]], flags: seq % 100 === 50 ? (n++, { [seq]: ['ts_backward'] }) : seq % 100 === 60 ? { [seq]: ['gap_before'] } : {} };
  };
  w.holding();
  assert.equal(w.active, 'G');
  assert.deepEqual(w.run.events.map((e) => e.event), plain.run.events.map((e) => e.event));
  const d = w.source.diagnostics;
  assert.ok(n > 5 && d.nativeInvalid >= n - 1 && d.nativeInvalid <= n && d.disagreements === d.nativeInvalid);
  assert.ok(d.delays.length > 700 && Math.max(...d.delays) < 1.5 && Math.min(...d.delays) > 0);
});

test('with diagnostics, each pose keeps its native arrival time exactly, through export and import, and control is the same', () => {
  const plain = new World().holding();
  const w = new World();
  const sent = new Map<number, { rx: string; produced: string }>();
  w.decorate = (m) => {
    const [seq, , produced] = (m['rows'] as [number, string, string][])[0]!;
    const rx = String(BigInt(produced) + 300_001n); // beyond the exact range of a JavaScript number, and not a whole microsecond
    assert.ok(BigInt(rx) > BigInt(Number.MAX_SAFE_INTEGER));
    sent.set(seq, { rx, produced });
    return { ...m, rx: [rx], flags: {} };
  };
  w.holding();
  const files = exportFiles(w.run);
  const poses = importFiles(files).inputs.filter((i) => i.type === 'pose');
  assert.ok(poses.length > 700);
  for (const p of poses) {
    const s = sent.get(p.production!.seq)!;
    assert.deepEqual([p.native!.arrivalNs, p.native!.producedNs], [BigInt(s.rx), BigInt(s.produced)]);
  }
  // The arrival on the page clock follows from the two host times.
  const [header, first] = files['poses.csv']!.split('\n').map((l) => l.split(','));
  const col = (name: string): string => first![header!.indexOf(name)]!;
  assert.equal(col('native_arrival_ns'), sent.get(Number(col('production_seq')))!.rx);
  assert.match(JSON.parse(files['session.json']!).clocks.native, /host clock/);
  assert.deepEqual(w.run.events, plain.run.events);
  assert.equal(replay(importFiles(files)).identical, true);
});

test('without diagnostics the export says why the native arrival times are missing', () => {
  const files = exportFiles(new World().holding().run);
  assert.match(JSON.parse(files['session.json']!).missing.native_arrival, /--diagnostics/);
  assert.ok(importFiles(files).inputs.every((i) => i.type !== 'pose' || i.native === undefined));
});

test('a run with a lost and recovered clock replays exactly from its export', () => {
  const w = new World().holding();
  w.answers = false;
  w.run_(4000);
  w.answers = true;
  w.run_(500);
  w.source.stop('operator');
  const r = replay(importFiles(exportFiles(w.run)));
  assert.equal(r.firstDifference, null);
  assert.ok(r.events.some((e) => e.reason === 'clock_expired'));
});
