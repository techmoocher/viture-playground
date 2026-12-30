/** Regression tests for the independent W0 review (PR #11): production age, missing measurements, batches, calibration. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { Engine, type EngineEvent } from '../src/core/engine.ts';
import { fromZyx } from '../src/core/quaternion.ts';
import type { Quat, SourceInfo } from '../src/core/types.ts';
import { YAW, source } from './helpers.ts';

const M = 5; // sample interval of the made-up device, ms
const batched: SourceInfo = { ...source(true), delivery: 'batched', sampleIntervalMs: M };
const snapshot: SourceInfo = { ...source(true), delivery: 'snapshot', sampleIntervalMs: M };

/** Pushes samples explicitly: `seq` counts measurements, times are given per sample. */
class Feed {
  readonly events: EngineEvent[] = [];
  readonly engine = new Engine({ ...DEFAULT_CONFIG, flags: { ...DEFAULT_CONFIG.flags, tauJumpDeg: 180 } }, (e) => this.events.push(e));
  seq = 0;
  made = 0; // production time of the newest sample
  constructor(info: SourceInfo) { this.engine.push({ type: 'session_start', t: 0, session: 1, source: info }); }
  pose(t: number, yaw: number, made: number, seq = ++this.seq, extra: { q?: Quat; deviceMs?: number } = {}): void {
    this.seq = seq;
    this.made = made;
    this.engine.push({
      type: 'pose', t, tFrame: t, session: 1, q: extra.q ?? fromZyx(100 + yaw, 0, 0), sdkEuler: null,
      production: { seq, tMs: made, ...(extra.deviceMs === undefined ? {} : { deviceMs: extra.deviceMs }) },
    });
  }
  /** One frame at `t` with every sample produced since the last one, up to `until`. */
  batch(t: number, yaw: number, until = t): void { while (this.made + M <= until) this.pose(t, yaw, this.made + M); }
  /** Healthy batched frames up to time `to`. Returns the time of the last frame. */
  run(from: number, to: number, yaw: number, dt = 1000 / 60): number {
    let t = from;
    while (t + dt <= to) this.batch((t += dt), yaw);
    return t;
  }
  calibrated(): number {
    const t = this.run(0, 100, 0);
    this.engine.push({ type: 'command', t, command: 'capture_neutral' });
    const end = this.run(t, 3400, 0);
    assert.ok(this.engine.status(end).neutral, 'setup: neutral accepted');
    return end;
  }
  tick(t: number): boolean { return this.engine.push({ type: 'tick', t }); }
  of(type: string): EngineEvent[] { return this.events.filter((e) => e.type === type); }
  commits(): (string | null)[] { return this.of('raw_commit').map((e) => e.chord); }
}

const captures = (f: { events: EngineEvent[] }): unknown[] => f.events.filter((e) => e.type === 'neutral_capture').map((e) => e.data!['reasons']);

// ------------------------------------------------------------------ 1. production age
test('age: output is released when the newest measurement turns 100 ms old, although callbacks are recent', () => {
  const f = new Feed(batched);
  let t = f.run(f.calibrated(), 3800, YAW.G);
  assert.equal(f.engine.status(t).active, 'G');
  // Transport delay grows to 72 ms: callbacks stay on time and no measurement passes 100 ms before the next frame.
  for (let late = 0; late <= 72; late += 4) { t += 1000 / 60; f.batch(t, YAW.G, t - late); }
  assert.equal(f.engine.status(t).active, 'G');
  const [arrived, made] = [t, f.made];
  assert.ok(arrived - made < 80);
  for (let now = arrived; now < arrived + 40; now += 1) f.tick(now); // less than the 50 ms callback limit
  const release = f.of('output_release').at(-1);
  assert.equal(release?.reason, 'stale');
  assert.ok(release.t - made > 100 && release.t - made <= 102, `released at age ${release.t - made}`);
});

test('age: a repeated snapshot cannot hide that its measurement passed 100 ms', () => {
  const f = new Feed(snapshot);
  let t = 0;
  const frame = (yaw: number, late = 0): void => { t += 10; f.pose(t, yaw, t - late, (t - late) / M); };
  for (let i = 0; i < 10; i++) frame(0);
  f.engine.push({ type: 'command', t, command: 'capture_neutral' });
  for (let i = 0; i < 320; i++) frame(0);
  for (let i = 0; i < 30; i++) frame(YAW.G);
  for (let late = 5; late <= 80; late += 5) frame(YAW.G, late);
  assert.equal(f.engine.status(t).active, 'G');
  const { made, seq } = f;
  for (let i = 0; i < 4; i++) { t += 10; f.pose(t, YAW.G, made, seq); }
  assert.ok(t - made > 100 && t - made < 125);
  assert.equal(f.of('output_release').at(-1)?.reason, 'stale');
});

test('age: status reports STALE and blocks control by itself, between inputs', () => {
  const f = new Feed(batched);
  const t = f.calibrated();
  f.batch(t + 80, 0, t + 5); // one sample, 75 ms old
  assert.ok(!f.engine.status(f.made + 99).reasons.includes('stale'));
  const s = f.engine.status(f.made + 101);
  assert.equal(s.tracking, 'STALE');
  assert.ok(s.reasons.includes('stale'));
});

test('age: the interruption is raised once, and data produced before it cannot act afterwards', () => {
  const f = new Feed(batched);
  const t = f.run(f.calibrated(), 3800, YAW.G);
  const before = f.engine.status(t).counters.interruptions;
  const changed = Array.from({ length: 300 }, (_, i) => f.tick(t + i)).filter(Boolean).length;
  assert.equal(changed, 1);
  assert.ok(f.engine.status(t + 300).counters.interruptions - before === 1);
  // The held-back samples arrive at once and show a move to F. All of them were produced during the silence.
  f.batch(t + 301, YAW.F, t + 299);
  assert.deepEqual(f.commits(), ['G']);
});

test('age: data that aged out between two frames is noticed at the next frame, even if no tick ran and that frame is fresh', () => {
  const f = new Feed(snapshot);
  let t = 0;
  const frame = (yaw: number, late = 0): void => { t += 10; f.pose(t, yaw, t - late, (t - late) / M); };
  for (let i = 0; i < 10; i++) frame(0);
  f.engine.push({ type: 'command', t, command: 'capture_neutral' });
  for (let i = 0; i < 320; i++) frame(0);
  for (let i = 0; i < 30; i++) frame(YAW.G);
  for (let late = 5; late <= 90; late += 5) frame(YAW.G, late);
  assert.deepEqual(f.of('output_release'), []);
  t += 10; // 110 ms after the newest measurement
  frame(YAW.G, 80);
  assert.deepEqual(f.of('output_release').map((e) => e.reason), ['stale']);
});

test('age: a repeat cannot make its measurement younger by claiming a later time', () => {
  const f = new Feed(batched);
  const t = f.run(f.calibrated(), 3800, YAW.G);
  const [seq, made] = [f.seq, f.made];
  for (let now = t + 10; now <= t + 120; now += 10) f.pose(now, YAW.G, now, seq);
  const release = f.of('output_release').at(-1);
  assert.equal(release?.reason, 'stale');
  assert.ok(release.t - made <= 111);
});

test('age: a new session does not inherit the age of the old one', () => {
  const f = new Feed(batched);
  const t = f.calibrated();
  f.engine.push({ type: 'session_end', t, session: 1, reason: 'operator' });
  f.engine.push({ type: 'session_start', t: t + 5000, session: 2, source: batched });
  assert.ok(!f.engine.status(t + 5001).reasons.includes('stale'));
  assert.equal(f.tick(t + 5001), false);
});

test('calibration: samples made before the request do not decide it, however late they arrive', () => {
  const f = new Feed(batched);
  const t = f.calibrated();
  f.tick(t + 200); // aged out
  f.engine.push({ type: 'command', t: t + 200, command: 'capture_neutral' });
  f.batch(t + 210, 0);
  f.run(t + 210, t + 3400, 0);
  assert.deepEqual(captures(f), [[], []]);
});

// ------------------------------------------------------------------ 2. missing or merely batched
/** Dwell on C, with 45 ms between two callbacks. `made` lists what was measured meanwhile. */
function hitch(measured: 'all' | 'last-only', info: SourceInfo): { f: Feed; start: number } {
  const f = new Feed(info);
  let t = f.calibrated();
  t += 10; f.batch(t, YAW.C);
  const start = t;
  if (measured === 'all') f.batch(t + 45, YAW.C);
  else f.pose(t + 45, YAW.C, f.made + 45); // consecutive number, 45 ms later: the sensor paused
  return { f, start };
}

test('dwell: samples that were only delivered together earn their full measured time', () => {
  const { f, start } = hitch('all', batched);
  f.batch(start + 45 + 17, YAW.C);
  assert.deepEqual(f.commits(), []);
  f.batch(start + 45 + 17 + 17, YAW.C); // 80 ms and more of consecutive measurements since the first sample on C
  f.batch(start + 85, YAW.C);
  assert.deepEqual(f.commits(), ['C']);
});

test('dwell: a production gap is missing data and resets, as the native gap rule does', () => {
  const { f, start } = hitch('last-only', batched);
  assert.equal(f.of('dwell_cancel').at(-1)?.reason, 'measurement_gap');
  f.run(start + 45, start + 400, YAW.C);
  assert.deepEqual(f.commits(), [], 'the key under the head stays blocked until it is left');
});

test('dwell: samples lost in between are missing data, although the newest one is fresh', () => {
  const f = new Feed(batched);
  const t = f.calibrated();
  f.batch(t + 10, YAW.C);
  f.pose(t + 40, YAW.C, f.made + 6 * M, f.seq + 6); // five samples never arrived
  assert.equal(f.of('dwell_cancel').at(-1)?.reason, 'measurement_gap');
});

test('dwell: one lost sample counts even if the interval alone looks normal', () => {
  const f = new Feed(batched);
  const t = f.calibrated();
  f.batch(t + 10, YAW.C);
  f.pose(t + 20, YAW.C, f.made + 8, f.seq + 2); // two short intervals: 8 ms is under the 8.5 ms limit
  assert.equal(f.of('dwell_cancel').at(-1)?.reason, 'measurement_gap');
  assert.equal(f.engine.status(t + 20).state, 'inactive', 'the sample that ends a gap is not used, as native');
});

test('dwell: a slower sensor earns full time inside a batch too', () => {
  const m = 9;
  const f = new Feed({ ...batched, sampleIntervalMs: m });
  let t = 0;
  const batch = (n: number, yaw: number): void => { t += n * m; while (f.made + m <= t) f.pose(t, yaw, f.made + m); };
  for (let i = 0; i < 5; i++) batch(4, 0);
  f.engine.push({ type: 'command', t, command: 'capture_neutral' });
  for (let i = 0; i < 90; i++) batch(4, 0);
  batch(4, YAW.C);
  batch(4, YAW.C);
  assert.deepEqual(f.commits(), []); // 7 intervals: 63 ms
  batch(2, YAW.C); // 9 intervals: 81 ms
  assert.deepEqual(f.commits(), ['C']);
});

test('dwell: the native tolerance of 1.5 intervals + 1 ms is not a gap', () => {
  const f = new Feed(batched);
  const t = f.calibrated();
  f.batch(t + 10, YAW.C);
  const at = f.made;
  f.pose(t + 20, YAW.C, at + 1.5 * M + 1);
  assert.deepEqual(f.of('dwell_cancel'), []);
  f.pose(t + 40, YAW.C, at + 1.5 * M + 1 + 1.5 * M + 1.01);
  assert.equal(f.of('dwell_cancel').length, 1);
});

test('dwell: in a snapshot stream the sequence number separates skipped samples from a paused sensor', () => {
  const commitAt = (paused: boolean): number => {
    const f = new Feed(snapshot);
    let [t, seq] = [0, 0];
    const frame = (yaw: number, made = 10 / M): void => { t += 10; f.pose(t, yaw, t, (seq += made)); };
    for (let i = 0; i < 10; i++) frame(0);
    f.engine.push({ type: 'command', t, command: 'capture_neutral' });
    for (let i = 0; i < 320; i++) frame(0);
    frame(YAW.C);
    const start = t;
    t += 30; frame(YAW.C, paused ? 1 : 40 / M); // 40 ms later: one new measurement, or eight
    while (!f.commits().length && t < start + 300) frame(YAW.C);
    return t - start;
  };
  assert.equal(commitAt(false), 80);
  assert.ok(commitAt(true) >= 110, `${commitAt(true)} ms`);
});

test('dwell runs on device time, so a corrected clock mapping neither adds dwell nor looks like a step back', () => {
  const f = new Feed(batched);
  const t = f.calibrated();
  let device = f.made;
  // The page-time estimate moves back 3 ms while the device clock runs on.
  for (let i = 1; i <= 16; i++) { device += M; f.pose(t + i * M + 4, YAW.C, t + i * M - (i >= 8 ? 3 : 0), ++f.seq, { deviceMs: device }); }
  assert.equal(f.engine.status(t + 84).counters.invalid, 0);
  assert.deepEqual(f.commits(), []); // 75 ms of device time since the first sample on C
  f.pose(t + 17 * M + 4, YAW.C, t + 17 * M - 3, ++f.seq, { deviceMs: device + M });
  assert.deepEqual(f.commits(), ['C']);
});

test('dwell: 80 ms of silence followed by every sample made meanwhile is late, not missing', () => {
  const f = new Feed(batched);
  const t = f.run(f.calibrated(), 3800, YAW.G);
  for (let now = t + 5; now <= t + 80; now += 5) f.tick(now);
  f.batch(t + 80, YAW.G);
  assert.deepEqual(f.of('output_release'), []);
  assert.equal(f.engine.status(t + 80).active, 'G');
});

test('dwell: once the newest measurement passed 100 ms, the samples delivered late cannot commit', () => {
  const f = new Feed(batched);
  const t = f.run(f.calibrated(), 3800, YAW.G);
  f.batch(t + 130, YAW.F); // no tick ran: the page was blocked
  assert.deepEqual(f.commits(), ['G']);
  assert.deepEqual(f.of('output_release').map((e) => e.reason), ['stale']);
  assert.equal(f.engine.status(t + 130).counters.interruptions, 1, 'one ageing, however many late samples follow');
  f.run(t + 130, t + 600, YAW.F);
  assert.deepEqual(f.commits(), ['G'], 'and the key under the head stays blocked');
});

// ------------------------------------------------------------------ 3. duplicates
test('duplicates: batched samples share an animation frame and are all used', () => {
  const f = new Feed(batched);
  const t = f.calibrated();
  const c = f.engine.status(t).counters;
  assert.equal(c.duplicateCallbacks, 0);
  assert.equal(c.evidenceFrames, f.seq);
});

test('duplicates: a batched sample sent twice is ignored once per copy', () => {
  const f = new Feed(batched);
  let t = f.calibrated();
  for (let i = 0; i < 12; i++) { t += 10; f.batch(t, YAW.C); f.pose(t, YAW.C, f.made, f.seq); }
  assert.deepEqual(f.commits(), ['C']);
  assert.equal(f.engine.status(t).counters.duplicateSamples, 12);
  assert.equal(f.of('duplicate_sample').length, 1, 'logged once');
  assert.equal(f.engine.status(t).active, 'C');
});

test('duplicates: a second callback in one frame is still a duplicate for a snapshot source', () => {
  const f = new Feed(snapshot);
  f.pose(10, 0, 5); f.pose(10, 0, 10);
  assert.equal(f.engine.status(10).counters.duplicateCallbacks, 1);
});

test('duplicates: two samples with one device timestamp reset the gesture, as the native default', () => {
  const f = new Feed(batched);
  const t = f.run(f.calibrated(), 3800, YAW.G);
  f.pose(t + 5, YAW.G, f.made); // new number, same device time (G0: about one per 10 s)
  assert.deepEqual(f.of('output_release').map((e) => e.reason), ['last_sample_invalid']);
});

test('a batched source must promise production ids and a sample interval', () => {
  const start = (s: SourceInfo) => () => new Feed(s);
  assert.throws(start({ ...batched, productionIds: false }), /batched/);
  assert.throws(start({ ...batched, sampleIntervalMs: null }), /batched/);
});

// ------------------------------------------------------------------ 4. calibration with initial invalid samples

test('calibration: an invalid sample rejects the window even if no valid pose came before it', () => {
  const f = new Feed(batched);
  f.engine.push({ type: 'command', t: 1, command: 'capture_neutral' });
  f.pose(5, 0, 5, 1, { q: [0, 0, 0, 0] });
  assert.deepEqual(captures(f), [['last_sample_invalid']]);
  assert.equal(f.engine.status(5).capturing, false);
  f.run(5, 3600, 0);
  assert.equal(f.engine.status(3600).neutral, null, 'no neutral appears without a new request');
  f.engine.push({ type: 'command', t: 3600, command: 'capture_neutral' });
  f.run(3600, 7000, 0);
  assert.deepEqual(captures(f), [['last_sample_invalid'], []]);
});

test('calibration: a request without any sample is refused instead of waiting for ever', () => {
  const f = new Feed(batched);
  f.engine.push({ type: 'command', t: 10, command: 'capture_neutral' });
  for (let t = 10; t <= 120; t += 10) f.tick(t);
  assert.deepEqual(captures(f), [['no_samples']]);
});

test('validity: a pose without a usable identity is not what the next one is compared with', () => {
  const events: EngineEvent[] = [];
  const e = new Engine(DEFAULT_CONFIG, (x) => events.push(x));
  e.push({ type: 'session_start', t: 0, session: 1, source: batched });
  const pose = (t: number, yaw: number, seq: number | null): void =>
    void e.push({ type: 'pose', t, tFrame: t, session: 1, q: fromZyx(yaw, 0, 0), sdkEuler: null, production: seq === null ? null : { seq, tMs: t } });
  pose(5, 90, null);
  assert.deepEqual(e.last!.flags, ['missing_production']);
  pose(10, 0, 1);
  assert.deepEqual(e.last!.flags, []);
});

test('calibration: a leftover pose neither calibrates nor makes the first real pose look like a jump', () => {
  const events: EngineEvent[] = [];
  const e = new Engine(DEFAULT_CONFIG, (x) => events.push(x)); // real 20 degree jump rule
  const info = source(false);
  const pose = (t: number, session: number, yaw: number): void =>
    void e.push({ type: 'pose', t, tFrame: t, session, q: fromZyx(yaw, 0, 0), sdkEuler: null, production: null });
  e.push({ type: 'session_start', t: 0, session: 1, source: info });
  pose(10, 1, 0);
  e.push({ type: 'session_end', t: 20, session: 1, reason: 'operator' });
  e.push({ type: 'session_start', t: 30, session: 2, source: info });
  e.push({ type: 'command', t: 31, command: 'capture_neutral' });
  pose(40, 2, 0); // the old slot
  assert.deepEqual(captures({ events }), [['last_sample_invalid']]);
  pose(50, 2, 90);
  assert.deepEqual(e.last!.flags, []);
  assert.equal(e.last!.valid, true);
});
