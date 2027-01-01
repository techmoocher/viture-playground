import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, withPolicy } from '../src/core/config.ts';
import { fromZyx } from '../src/core/quaternion.ts';
import { FRAME, Rig, YAW } from './helpers.ts';

/** Enter C, run 40 ms into the 80 ms candidate, then apply `fault`, and keep rendering for a second. */
function candidate(rig: Rig, fault: (r: Rig) => void): Rig {
  rig.connect().calibrate();
  rig.hold(YAW.neutral, 200);
  rig.yaw = YAW.C;
  for (let i = 0; i < 3; i++) rig.frame(); // candidate starts on the first of these, so ~33-40 ms have run
  fault(rig);
  for (let i = 0; i < 60; i++) rig.frame();
  return rig;
}
const healthy = (): void => {};
const freezeSensor = (r: Rig): void => { r.sensorLive = false; };
const freezeSdk = (r: Rig): void => { r.sdkLive = false; };

test('hardest case: identical quaternions, a verified hold commits once and a frozen candidate never commits', () => {
  const held = candidate(new Rig(true), healthy);
  const frozen = candidate(new Rig(true), freezeSensor);
  assert.deepEqual(held.delivered, frozen.delivered, 'the two inputs must be identical frame by frame');
  assert.deepEqual(held.commits(), ['C']);
  assert.deepEqual(frozen.commits(), []);
  assert.ok(frozen.ofType('dwell_cancel').some((e) => e.reason === 'evidence_gap'));
});

test('SDK slot frozen while the sensor (and HID traffic) continues: never commits', () => {
  const r = candidate(new Rig(true), freezeSdk);
  assert.equal(r.sensorLive, true);
  assert.deepEqual(r.commits(), []);
});

test('a frozen candidate is cancelled before the 100 ms stale timeout, which alone would be too late for 80 ms', () => {
  const r = candidate(new Rig(true), freezeSensor);
  const start = r.ofType('dwell_start').at(-1)!;
  const cancel = r.ofType('dwell_cancel').at(-1)!;
  assert.ok(cancel.t - start.t < 100 + FRAME, `cancelled after ${cancel.t - start.t} ms`);
  assert.ok(DEFAULT_CONFIG.freshness.maxEvidenceGapMs < DEFAULT_CONFIG.gesture.dwellMs);
});

test('without production identity the two cases are indistinguishable: UNVERIFIED, control blocked, display alive', () => {
  const held = candidate(new Rig(false), healthy);
  const frozen = candidate(new Rig(false), freezeSensor);
  assert.deepEqual(held.events, frozen.events, 'same inputs, same decisions: the page cannot tell them apart');
  for (const r of [held, frozen]) {
    assert.deepEqual(r.commits(), []);
    const s = r.engine.status(r.t);
    assert.equal(s.tracking, 'UNVERIFIED');
    assert.equal(s.control, 'blocked');
    assert.ok(s.reasons.includes('evidence_unverified'));
    assert.ok(Math.abs(s.euler![0] - YAW.C) < 1e-6, 'diagnostic orientation stays available');
  }
});

test('experimental pose-change policy: bit-identical holds and freezes both stay blocked', () => {
  for (const fault of [healthy, freezeSensor, freezeSdk]) {
    const r = candidate(new Rig(false, withPolicy('pose-change')), fault);
    assert.deepEqual(r.commits(), []);
  }
});

test('experimental pose-change policy: a live noisy hold commits once, the same hold frozen never does', () => {
  const live = new Rig(false, withPolicy('pose-change')); live.noiseDeg = 0.01;
  const frozen = new Rig(false, withPolicy('pose-change')); frozen.noiseDeg = 0.01;
  assert.deepEqual(candidate(live, healthy).commits(), ['C']);
  assert.equal(live.engine.status(live.t).tracking, 'UNVERIFIED', 'a change is not proof of measurement age');
  assert.equal(live.engine.status(live.t).control, 'experimental');
  assert.deepEqual(candidate(frozen, freezeSensor).commits(), []);
});

test('a stall inside the dwell earns no dwell time, even when it is short enough to survive', () => {
  // 33 ms without measurements mid-candidate: total time on key passes 80 ms, evidence-backed time does not.
  const r = new Rig(true).connect().calibrate();
  r.yaw = YAW.C;
  for (let i = 0; i < 3; i++) r.frame();
  r.sensorLive = false; r.frame(); r.sensorLive = true;
  const clean = new Rig(true).connect().calibrate();
  clean.yaw = YAW.C;
  for (let i = 0; i < 4; i++) clean.frame();
  for (let i = 0; i < 10; i++) { r.frame(); clean.frame(); }
  assert.deepEqual([r.commits(), clean.commits()], [['C'], ['C']]);
  const delay = r.ofType('raw_commit')[0]!.t - clean.ofType('raw_commit')[0]!.t;
  assert.ok(delay >= FRAME - 1e-6, `commit must slip by the blind time, slipped ${delay} ms`);
});

test('a source that promises production identity but omits it is not trusted', () => {
  const r = new Rig(true).connect();
  r.engine.push({ type: 'pose', t: r.t, tFrame: r.t, session: 1, q: [1, 0, 0, 0], sdkEuler: null, production: null });
  assert.ok(r.engine.status(r.t).reasons.includes('last_sample_invalid'));
});

test('production time ahead of the callback clock is rejected: the clocks are not on one timeline', () => {
  const r = new Rig(true).connect();
  r.engine.push({ type: 'pose', t: 2000, tFrame: 2000, session: 1, q: [1, 0, 0, 0], sdkEuler: null, production: { seq: 1, tMs: 2500 } });
  assert.ok(r.engine.status(2000).reasons.includes('last_sample_invalid'));
});

test('without identity, one changed pose after a hitch does not earn dwell time for the whole hitch', () => {
  const commitAt = (hitch: boolean): number => {
    const r = new Rig(false, withPolicy('pose-change')).connect(); r.noiseDeg = 0.01;
    r.calibrate(); r.hold(YAW.neutral, 500);
    r.yaw = YAW.C; r.frame();
    const start = r.t;
    if (hitch) r.frame(3 * FRAME - 1); else { r.frame(); r.frame(); r.frame(FRAME - 1); }
    for (let i = 0; i < 12; i++) r.frame();
    assert.deepEqual(r.commits(), ['C']);
    return r.ofType('raw_commit')[0]!.t - start;
  };
  assert.ok(commitAt(true) - commitAt(false) > 1.5 * FRAME, `${commitAt(true)} vs ${commitAt(false)}`);
});

test('production time is not credited beyond the callback interval that revealed it', () => {
  // The slot froze between two frames without a visibly repeated pose: 48 ms of production arrive in a 17 ms frame.
  const r = new Rig(true).connect().calibrate();
  const push = (t: number, tMs: number, yaw: number): void => r.engine.push({ type: 'pose', t, tFrame: t, session: 1, q: fromZyx(100 + yaw, 0, 0), sdkEuler: null, production: { seq: tMs, tMs } }) as unknown as void;
  const t0 = r.t;
  push(t0 + 17, t0 + 10, YAW.C);
  push(t0 + 34, t0 + 11, YAW.C);
  push(t0 + 51, t0 + 50, YAW.C); // +39 ms of production in 17 ms
  push(t0 + 68, t0 + 67, YAW.C);
  push(t0 + 91, t0 + 90.5, YAW.C); // 80.5 ms of production since the start, but only ~64 ms revealed on time
  assert.deepEqual(r.commits(), []);
  push(t0 + 108, t0 + 107.5, YAW.C);
  assert.deepEqual(r.commits(), ['C']);
});
