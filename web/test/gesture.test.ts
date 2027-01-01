import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { Gesture, type GestureEvent } from '../src/core/gesture.ts';

const YAW = { C: 31, G: 13, Am: -13, F: -31 } as const;

function driver() {
  const events: GestureEvent[] = [];
  const g = new Gesture(DEFAULT_CONFIG.gesture, (e) => events.push(e));
  let t = 0;
  const d = {
    g, events,
    at(yaw: number, elev = 0): void { t += 5; g.advance(t, yaw, elev); },
    hold(yaw: number, ms: number): void { for (let i = 0; i < ms / 5; i++) d.at(yaw); },
    move(a: number, b: number, ms: number): void { const n = Math.max(1, ms / 5); for (let i = 1; i <= n; i++) d.at(a + ((b - a) * i) / n); },
    commits: (): (string | null)[] => events.filter((e) => e.type === 'raw_commit').map((e) => e.chord),
    releases: (): (string | null)[] => events.filter((e) => e.type === 'output_release').map((e) => e.reason),
  };
  g.activate();
  d.hold(0, 50);
  return d;
}

test('default profile is the ca0f780 direct latched profile', () => {
  const c = DEFAULT_CONFIG.gesture;
  assert.deepEqual([c.dwellMs, c.dwellStabilityDeg, c.neutralYawDeg, c.hysteresisDeg], [80, 2, 5, 1.5]);
  assert.deepEqual(c.regions.map((r) => [r.chord, r.yawMinDeg, r.yawMaxDeg]),
    [['C', 18, 40], ['G', 5, 18], ['Am', -18, -5], ['F', -40, -18]]);
});

test('a hold commits once after 80 ms and never re-triggers', () => {
  const d = driver();
  d.hold(YAW.C, 80);
  assert.deepEqual(d.commits(), []);
  d.at(YAW.C);
  assert.deepEqual(d.commits(), ['C']);
  d.hold(YAW.C, 3000);
  assert.deepEqual(d.commits(), ['C']);
});

test('latch: the active chord survives neutral, and the next chord needs no neutral visit', () => {
  const d = driver();
  d.hold(YAW.G, 200); d.hold(0, 1000);
  assert.equal(d.g.activeChord, 'G');
  d.hold(YAW.C, 200); d.move(YAW.C, YAW.F, 250); d.hold(YAW.F, 200);
  assert.deepEqual(d.commits(), ['G', 'C', 'F']);
  assert.deepEqual(d.releases(), []);
});

test('a fast crossing stays silent and a slow crossing activates crossed keys (known native limitation)', () => {
  const fast = driver();
  fast.hold(YAW.F, 200); fast.move(YAW.F, YAW.C, (62 / 60) * 1000); fast.hold(YAW.C, 200);
  assert.deepEqual(fast.commits(), ['F', 'C']);
  const slow = driver();
  slow.hold(YAW.F, 200); slow.move(YAW.F, YAW.C, (62 / 10) * 1000); slow.hold(YAW.C, 200);
  assert.deepEqual(slow.commits(), ['F', 'Am', 'G', 'C']);
});

test('moving more than 2 degrees restarts the dwell', () => {
  const d = driver();
  d.hold(22, 60); d.hold(24.5, 60);
  assert.deepEqual(d.commits(), []);
  assert.ok(d.events.some((e) => e.type === 'dwell_restart'));
  d.hold(24.5, 40);
  assert.deepEqual(d.commits(), ['C']);
});

test('1.5 degree hysteresis keeps the current key at a shared edge', () => {
  const d = driver();
  d.hold(19, 200);
  for (let i = 0; i < 200; i++) d.at(18 + 1.4 * Math.sin(i / 5));
  assert.deepEqual(d.commits(), ['C']);
  d.hold(16.4, 200);
  assert.deepEqual(d.commits(), ['C', 'G']);
});

test('an interruption cancels the candidate, releases the latch and blocks the key under the head until it is left', () => {
  const d = driver();
  d.hold(YAW.G, 200); d.hold(YAW.C, 60);
  d.g.interrupt('evidence_gap');
  d.g.activate();
  assert.equal(d.g.activeChord, null);
  assert.deepEqual(d.releases(), ['evidence_gap']);
  assert.ok(d.events.some((e) => e.type === 'dwell_cancel' && e.reason === 'evidence_gap'));
  d.hold(YAW.C, 2000);
  assert.deepEqual(d.commits(), ['G'], 'no reactivation while resting on the same key');
  assert.equal(d.g.state, 'unarmed');
  d.hold(YAW.G, 200);
  assert.deepEqual(d.commits(), ['G', 'G']);
});

test('a repeated interruption releases only once', () => {
  const d = driver();
  d.hold(YAW.G, 200);
  d.g.interrupt('hidden'); d.g.interrupt('hidden'); d.g.interrupt('disconnect');
  assert.deepEqual(d.releases(), ['hidden']);
  assert.equal(d.g.state, 'inactive');
});
