import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withPolicy } from '../src/core/config.ts';
import { angleDeg, fromZyx } from '../src/core/quaternion.ts';
import { FRAME, Rig } from './helpers.ts';

const results = (r: Rig) => r.ofType('neutral_capture').map((e) => e.data as Record<string, unknown>);

test('a still 3 s window is accepted and centres the relative pose', () => {
  const r = new Rig(true).connect().calibrate();
  const [rec] = results(r);
  assert.equal(rec!.accepted, true);
  assert.equal(rec!.evidence, 'verified');
  assert.ok((rec!.spanMs as number) <= 3000 && (rec!.spanMs as number) > 2900);
  assert.ok(angleDeg(r.engine.status(r.t).neutral!.q0, fromZyx(100, 0, 0)) < 1e-9);
});

test('deviation above 2 degrees is rejected, just below is accepted', () => {
  for (const [amp, ok] of [[2.2, false], [1.9, true]] as const) {
    const r = new Rig(true).connect(); r.noiseDeg = amp;
    r.calibrate();
    assert.equal(results(r)[0]!.accepted, ok, `amplitude ${amp}`);
    if (!ok) assert.deepEqual(results(r)[0]!.reasons, ['dispersion_exceeds_tau_stab']);
  }
});

const interruptions: [string, (r: Rig) => void, string][] = [
  ['hidden tab', (r) => { r.hidden(true); r.hidden(false); }, 'hidden'],
  ['blocked execution', (r) => { r.t += 200; }, 'blocked_execution'],
  ['sensor stall', (r) => { r.sensorLive = false; r.hold(0, 200); r.sensorLive = true; }, 'evidence_gap'],
  ['unplug', (r) => { r.disconnect(); r.connect(); }, 'device_unplugged'],
  ['reset', (r) => r.command('reset_calibration'), 'calibration_reset'],
  ['invalid pose', (r) => { r.t += FRAME; r.engine.push({ type: 'pose', t: r.t, tFrame: r.t, session: 1, q: [0, 0, 0, 0], sdkEuler: null, production: { seq: 1e6, tMs: r.t } }); }, 'last_sample_invalid'],
];
for (const [name, act, reason] of interruptions) {
  test(`window interrupted by ${name} is rejected with its reason`, () => {
    const r = new Rig(true).connect();
    r.command('capture_neutral');
    r.hold(0, 1500);
    act(r);
    r.hold(0, 3500);
    assert.deepEqual(results(r).map((x) => [x.accepted, x.reasons]), [[false, [reason]]]);
    assert.equal(r.engine.status(r.t).neutral, null);
  });
}

test('without production identity a capture is accepted for display but labelled unverified', () => {
  const r = new Rig(false).connect().calibrate();
  assert.equal(results(r)[0]!.accepted, true);
  assert.equal(results(r)[0]!.evidence, 'unverified');
  assert.ok((results(r)[0]!.longestUnchangedMs as number) > 2900);
  assert.equal(r.engine.status(r.t).control, 'blocked');
});

test('the experimental policy rejects a capture made of an unchanging pose', () => {
  const r = new Rig(false, withPolicy('pose-change')).connect().calibrate();
  assert.deepEqual(results(r)[0]!.reasons, ['evidence_gap']);
});

test('a capture without a stream, or during another capture, is refused', () => {
  const r = new Rig(true);
  r.command('capture_neutral');
  r.connect(); r.command('capture_neutral'); r.hold(0, 100); r.command('capture_neutral');
  assert.deepEqual(results(r).map((x) => x.reasons), [['no_session'], ['capture_in_progress']]);
});

test('a new neutral releases the latched output', () => {
  const r = new Rig(true).connect().calibrate();
  r.hold(13, 300);
  r.command('capture_neutral');
  assert.deepEqual(r.releases(), ['neutral_capture']);
});

test('at 30 fps a command between a measurement and its callback does not break the evidence chain', () => {
  for (const policy of ['verified-only', 'pose-change'] as const) {
    const r = new Rig(policy === 'verified-only', withPolicy(policy)).connect(); r.noiseDeg = 0.01;
    r.hold(0, 500, 1000 / 30);
    // Measured, then N pressed, then delivered: the pose is older than the command but the stream is healthy.
    r.t += 1000 / 30; r.measure();
    r.t += 4; r.command('capture_neutral'); r.t += 1; r.deliver();
    r.hold(0, 3300, 1000 / 30);
    assert.deepEqual(results(r).map((x) => x.reasons), [[]], policy);
    assert.deepEqual(r.ofType('interruption'), []);
  }
});

test('a pose measured before the request is not part of the window', () => {
  const r = new Rig(true).connect();
  r.hold(20, 200);
  r.t += FRAME; r.measure();
  r.command('capture_neutral');
  r.yaw = 0; r.t += 1; r.deliver(); // still shows the 20 deg pose
  r.hold(0, 3300);
  assert.equal(results(r)[0]!.accepted, true, JSON.stringify(results(r)[0]));
});
