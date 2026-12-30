import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, withPolicy } from '../src/core/config.ts';
import { Engine } from '../src/core/engine.ts';
import { fromZyx } from '../src/core/quaternion.ts';
import { FRAME, Rig, YAW, source } from './helpers.ts';

/** Latched on G with a candidate pending on C. */
function latchedWithCandidate(rig = new Rig(true)): Rig {
  rig.connect().calibrate();
  rig.hold(YAW.G, 300);
  assert.deepEqual(rig.commits(), ['G']);
  rig.yaw = YAW.C;
  rig.frame(); rig.frame();
  assert.equal(rig.engine.status(rig.t).candidate, 'C');
  return rig;
}

const interruptions: [string, (r: Rig) => void, string][] = [
  ['hidden tab', (r) => { r.hidden(true); r.t += 2000; r.hidden(false); }, 'hidden'],
  ['blocked main thread', (r) => { r.t += 400; }, 'blocked_execution'],
  ['callbacks stop, watchdog tick', (r) => { r.t += 60; r.tick(); }, 'callback_gap'],
  ['late callback', (r) => r.frame(FRAME, { lateMs: 150 }), 'late_callback'],
  ['panic', (r) => { r.command('panic'); r.command('rearm'); }, 'panic'],
  ['calibration reset', (r) => { r.command('reset_calibration'); r.calibrate(); r.yaw = YAW.C; }, 'calibration_reset'],
];
for (const [name, act, reason] of interruptions) {
  test(`${name}: cancels the candidate, releases the latch once, and does not reactivate the key under the head`, () => {
    const r = latchedWithCandidate();
    act(r);
    r.hold(YAW.C, 1500);
    if (name !== 'calibration reset') assert.deepEqual(r.commits(), ['G']);
    assert.deepEqual(r.releases().slice(0, 1), [reason]);
    assert.equal(r.releases().length, 1);
    r.hold(YAW.F, 300);
    assert.equal(r.commits().at(-1), 'F', 'control works again after leaving the key');
  });
}

test('panic needs an explicit re-arm: nothing else re-enables control', () => {
  const r = latchedWithCandidate();
  r.command('panic');
  r.hidden(true); r.hidden(false);
  r.calibrate();
  r.hold(YAW.F, 500); r.hold(YAW.G, 500);
  r.disconnect(); r.connect().calibrate(); r.hold(YAW.F, 500);
  assert.deepEqual(r.commits(), ['G']);
  assert.ok(r.engine.status(r.t).reasons.includes('disabled'));
  r.command('rearm');
  r.hold(YAW.F, 500);
  assert.deepEqual(r.commits(), ['G'], 'the key under the head at re-arm stays blocked');
  r.hold(YAW.C, 500);
  assert.deepEqual(r.commits(), ['G', 'C']);
});

test('unplug releases output and reconnect requires recalibration', () => {
  const r = latchedWithCandidate();
  r.disconnect();
  assert.deepEqual(r.releases(), ['device_unplugged']);
  assert.equal(r.engine.status(r.t).neutral, null);
  r.connect(); r.hold(YAW.F, 500); r.hold(YAW.G, 500);
  assert.deepEqual(r.commits(), ['G']);
  assert.ok(r.engine.status(r.t).reasons.includes('no_neutral'));
  r.calibrate(); r.hold(YAW.F, 300);
  assert.deepEqual(r.commits(), ['G', 'F']);
});

test('callbacks from an earlier session are discarded and change nothing', () => {
  const r = latchedWithCandidate();
  r.disconnect(); r.connect().calibrate();
  const before = r.engine.status(r.t);
  r.yaw = YAW.F;
  for (let i = 0; i < 20; i++) r.engine.push({ type: 'pose', t: r.t, tFrame: r.t, session: 1, q: fromZyx(100 + YAW.F, 0, 0), sdkEuler: null, production: { seq: 9e6 + i, tMs: r.t } });
  assert.deepEqual(r.engine.status(r.t), { ...before, counters: { ...before.counters, staleSessionCallbacks: 20 } });
  assert.deepEqual(r.commits(), ['G']);
});

test('a second callback in the same animation frame is counted and ignored (duplicate SDK loop)', () => {
  const r = new Rig(true).connect().calibrate();
  r.yaw = YAW.C;
  for (let i = 0; i < 20; i++) { r.frame(); r.deliver(); }
  assert.deepEqual(r.commits(), ['C']);
  assert.equal(r.engine.status(r.t).counters.duplicateCallbacks, 20);
});

test('after blocked execution, queued measurements made before the resume cannot arm or commit', () => {
  const r = latchedWithCandidate();
  const resume = r.t + 400;
  const queued = (i: number): number => r.t + 5 + i * 5; // all produced during the block
  for (let i = 0; i < 60; i++) {
    const t = resume + i * 0.5;
    r.engine.push({ type: 'pose', t, tFrame: t, session: 1, q: fromZyx(100 + (i < 5 ? 0 : YAW.F), 0, 0), sdkEuler: null, production: { seq: 1e6 + i, tMs: queued(i) } });
  }
  assert.deepEqual(r.commits(), ['G']);
  assert.ok(r.engine.status(resume + 30).counters.oldInputs >= 59);
});

test('experimental policy quarantines input after an interruption, because its age is unknown', () => {
  const r = new Rig(false, withPolicy('pose-change')); r.noiseDeg = 0.01;
  latchedWithCandidate(r);
  r.t += 300;
  r.yaw = YAW.F;
  r.frame(); // resume: quarantine starts
  for (let i = 0; i < 12; i++) r.frame(); // 200 ms
  assert.deepEqual(r.commits(), ['G']);
  assert.ok(r.engine.status(r.t).reasons.includes('quarantine'));
});

test('initial invalid poses are rejected without ever becoming usable', () => {
  const r = new Rig(true).connect();
  const bad = [[0, 0, 0, 0], [NaN, 0, 0, 0], [Infinity, 0, 0, 0]] as const;
  bad.forEach((q, i) => r.engine.push({ type: 'pose', t: r.t + i * 10, tFrame: r.t + i * 10, session: 1, q, sdkEuler: null, production: { seq: i, tMs: r.t + i * 10 } }));
  const s = r.engine.status(r.t + 20);
  assert.equal(s.counters.invalid, 3);
  assert.equal(s.tracking, 'NO_VALID_POSE');
  assert.equal(s.quat, null);
});

test('one invalid pose mid-gesture releases output like the native gate', () => {
  const r = latchedWithCandidate();
  r.t += FRAME;
  r.engine.push({ type: 'pose', t: r.t, tFrame: r.t, session: 1, q: [NaN, 0, 0, 0], sdkEuler: null, production: { seq: 1e7, tMs: r.t } });
  assert.deepEqual(r.releases(), ['last_sample_invalid']);
});

test('SDK sign flips do not disturb a gesture', () => {
  const r = new Rig(true).connect().calibrate();
  const flip = (r.engine.push.bind(r.engine));
  let n = 0;
  r.engine.push = (i) => flip(i.type === 'pose' && n++ % 2 ? { ...i, q: [-i.q[0], -i.q[1], -i.q[2], -i.q[3]] } : i);
  r.hold(YAW.G, 300); r.hold(YAW.F, 300);
  assert.deepEqual(r.commits(), ['G', 'F']);
  assert.equal(r.engine.status(r.t).counters.invalid, 0);
});

test('late production age beyond 100 ms is stale even though callbacks are on time', () => {
  const r = latchedWithCandidate();
  r.t += FRAME;
  r.engine.push({ type: 'pose', t: r.t, tFrame: r.t, session: 1, q: fromZyx(100 + YAW.C, 0, 0), sdkEuler: null, production: { seq: 1e6, tMs: r.t - 1 } });
  for (let i = 1; i < 30; i++) {
    r.t += FRAME;
    r.engine.push({ type: 'pose', t: r.t, tFrame: r.t, session: 1, q: fromZyx(100 + YAW.C, 0, 0), sdkEuler: null, production: { seq: 1e6 + i, tMs: r.t - 1 - Math.min(150, i * 12) } });
  }
  assert.deepEqual(r.commits().slice(1).length <= 1, true);
  assert.equal(r.engine.status(r.t).tracking, 'STALE');
  assert.equal(r.engine.status(r.t).active, null);
});

test('starting a session while one is open ends the first', () => {
  const r = latchedWithCandidate();
  r.engine.push({ type: 'session_start', t: r.t, session: 2, source: source(true) });
  assert.deepEqual(r.releases(), ['session_replaced']);
  assert.equal(r.engine.status(r.t).neutral, null);
});

test('a jump above 20 degrees between poses rejects one pose, then follows the new orientation', () => {
  const e = new Engine(DEFAULT_CONFIG, () => {});
  e.push({ type: 'session_start', t: 0, session: 1, source: source(true) });
  const valid = [0, 0.1, 25, 25.1, 0.1].map((yaw, k) => {
    e.push({ type: 'pose', t: k * 10, tFrame: k * 10, session: 1, q: fromZyx(yaw, 0, 0), sdkEuler: null, production: { seq: k, tMs: k * 10 } });
    return e.last!.valid;
  });
  assert.deepEqual(valid, [true, true, false, true, false]);
});
