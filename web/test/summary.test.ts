import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { fromZyx } from '../src/core/quaternion.ts';
import type { Quat, SourceInfo } from '../src/core/types.ts';
import { grade } from '../src/record/acceptance.ts';
import { Diagnostic, type RunInfo } from '../src/record/diagnostic.ts';
import { stationaryMetrics, summarise } from '../src/record/summary.ts';

const near = (a: number, b: number, tol: number): void => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b} ± ${tol}`);

test('jitter and drift are separated', () => {
  const rows: { t: number; q: Quat }[] = [];
  for (let t = 0; t < 120_000; t += 1000 / 60) {
    rows.push({ t, q: fromZyx(30 + (0.2 * t) / 60_000 + 0.03 * Math.SQRT2 * Math.sin(t * 0.11), 0, 0) });
  }
  const m = stationaryMetrics(rows)!;
  near(m.rmsJitterDeg, 0.03, 0.002);
  near(m.driftDegPerMin, 0.2, 0.005);
  assert.equal(stationaryMetrics(rows.slice(0, 100)), null, 'too short to separate them');
});

const source: SourceInfo = { kind: 'web-sdk', label: 't', productionIds: false, delivery: 'snapshot', sampleIntervalMs: null, requestedHz: 240, selectedHz: 240 };

function run(opts: { simulated?: boolean; stationary?: boolean; dropEvery?: number; hideAt?: number } = {}): Diagnostic {
  const info: RunInfo = {
    createdUtc: 'x', stationary: opts.stationary ?? false, load: 'minimal',
    environment: { userAgent: '', crossOriginIsolated: true, devicePixelRatio: 1, screen: [1, 1] },
  };
  const d = new Diagnostic(DEFAULT_CONFIG, info);
  d.push({ type: 'session_start', t: 0, session: 1, source: opts.simulated ? { ...source, kind: 'synthetic' } : source });
  let t = 0;
  for (let k = 1; k <= 1200; k++) {
    if (k === opts.hideAt) {
      d.push({ type: 'visibility', t, hidden: true });
      t += 5000;
      d.push({ type: 'visibility', t, hidden: false });
    }
    t += 1000 / 60;
    d.frame({ tFrame: t, tStart: t, workMs: 1 });
    if (opts.dropEvery && k % opts.dropEvery === 0) continue;
    d.push({ type: 'pose', t, tFrame: t, session: 1, q: fromZyx(Math.floor(k / 2) * 1e-4, 0, 0), sdkEuler: null, production: null });
  }
  d.push({ type: 'session_end', t, session: 1, reason: 'operator' });
  return d;
}

test('callback cadence is expressed in display periods', () => {
  const s = summarise(run()).sessions[0]!;
  near(s.display.fps, 60, 0.01);
  near(s.callbacks.perSecond, 60, 0.1);
  near(s.callbacks.p95Periods, 1, 0.001);
  assert.equal(s.callbacks.duplicates, 0);
  near(s.pose.unchangedFraction, 0.5, 0.01);
  near(s.pose.longestUnchangedMs, 1000 / 60, 0.1);
  const dropped = summarise(run({ dropEvery: 10 })).sessions[0]!;
  near(dropped.callbacks.perSecond, 54, 0.2);
  near(dropped.callbacks.p95Periods, 2, 0.01);
});

test('time spent hidden is not foreground cadence', () => {
  const s = summarise(run({ hideAt: 600 })).sessions[0]!;
  near(s.callbacks.perSecond, 60, 0.1);
  near(s.callbacks.maxMs, 1000 / 60, 0.01);
  assert.equal(s.hiddenPeriods, 1);
});

test('stationary numbers appear only for a run declared stationary', () => {
  assert.equal(summarise(run()).sessions[0]!.stationary, null);
  assert.ok(summarise(run({ stationary: true })).sessions[0]!.stationary);
});

test('acceptance grading, both directions, and nothing for missing evidence', () => {
  assert.equal(grade('callbacks60', 59.5), 'target');
  assert.equal(grade('callbacks60', 56), 'minimum');
  assert.equal(grade('callbacks60', 54.9), 'fail');
  assert.equal(grade('delayP95Ms', 20), 'target');
  assert.equal(grade('delayP95Ms', 35), 'minimum');
  assert.equal(grade('delayP95Ms', 35.1), 'fail');
  assert.equal(grade('driftDegPerMin', null), 'untested');
  assert.equal(grade('driftDegPerMin', NaN), 'untested');
});

test('a run is graded against the criterion of its own display rate', () => {
  const g = summarise(run()).sessions[0]!.acceptance;
  assert.equal(g.callbacks60!.verdict, 'target');
  assert.equal(g.callbacks120, undefined);
  assert.equal(g.rmsJitterDeg!.verdict, 'untested');
});

test('a simulation is never graded', () => {
  const s = summarise(run({ simulated: true }));
  assert.match(s.evidence, /^simulation/);
  assert.deepEqual(s.sessions[0]!.acceptance, {});
});

test('a batch is one delivery: its samples are neither duplicate callbacks nor 0 ms intervals', () => {
  const d = new Diagnostic(DEFAULT_CONFIG, { createdUtc: 'x', stationary: true, load: 'minimal', environment: { userAgent: '', crossOriginIsolated: true, devicePixelRatio: 1, screen: [1, 1] } });
  d.push({ type: 'session_start', t: 0, session: 1, source: { ...source, kind: 'synthetic', productionIds: true, delivery: 'batched', sampleIntervalMs: 5 } });
  let made = 0;
  const pose = (t: number): void => d.push({ type: 'pose', t, tFrame: t, session: 1, q: fromZyx(made * 1e-6, 0, 0), sdkEuler: null, production: { seq: made / 5, tMs: made, deviceMs: made * 1.01 } });
  for (let k = 1; k <= 1200; k++) {
    const t = k * 1000 / 60;
    d.frame({ tFrame: t, tStart: t, workMs: 1 });
    while (made + 5 <= t) { made += 5; pose(t); }
    if (k % 100 === 0) pose(t); // the newest measurement once more
  }
  const s = summarise(d).sessions[0]!;
  assert.equal(s.callbacks.duplicates, 12);
  near(s.callbacks.perSecond, 60, 0.1);
  near(s.callbacks.medianMs, 1000 / 60, 0.01);
  near(s.pose.longestUnchangedMs, 0, 0.01);
  // Drift is a slope over the device's own time: 1e-6 degrees per 1.01 ms.
  near(s.stationary!.driftDegPerMin, 0.06 / 1.01, 0.0001);
});
