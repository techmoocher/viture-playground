import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_CONFIG, type W0Config } from '../src/core/config.ts';
import { Engine, type EngineEvent } from '../src/core/engine.ts';
import { fromZyx } from '../src/core/quaternion.ts';
import type { Quat } from '../src/core/types.ts';
import { batchInputs, runChecked, TRANSPORTS } from '../src/replay/batched.ts';
import { calibrationFailures, DUPLICATE_SCENARIOS, G0_DUPLICATES_PER_S, withDuplicates } from '../src/replay/duplicates.ts';
import { frameTimes } from '../src/replay/sampler.ts';
import { buildTrace } from '../src/replay/trace.ts';
import { DUPLICATE_TRACE, STRESS_TRACE, evaluateDuplicates, loadNativeReference, traceHash } from '../tools/evaluate.ts';
import { source, YAW } from './helpers.ts';

const ref = JSON.parse(readFileSync(new URL('./fixtures/native-duplicates.json', import.meta.url), 'utf8')) as {
  traceSha256: string; reset: [number, string][]; skip: [number, string][];
  stressSha256: string; stressNeutralAppliesFromSeq: number; stressInvalid: number; stressSkipped: number[]; stressCommits: [number, string][];
};
const SKIP: W0Config = { ...DEFAULT_CONFIG, duplicateTimestamp: 'skip-isolated' };
const trace = buildTrace();

/** Calibrated, holding G at 5 ms per sample; then `script` pushes [device step, yaw, options]. */
function hold(cfg: W0Config, script: (push: (stepMs: number, yaw?: number, x?: { q?: Quat; seqStep?: number }) => void, engine: Engine) => void): { events: EngineEvent[]; engine: Engine } {
  const events: EngineEvent[] = [];
  const engine = new Engine(cfg, (e) => events.push(e));
  engine.push({ type: 'session_start', t: 0, session: 1, source: { ...source(true), delivery: 'batched' } });
  let [seq, at, wall] = [0, 0, 0];
  const push = (stepMs: number, yaw: number = YAW.G, x: { q?: Quat; seqStep?: number } = {}): void => {
    at += stepMs;
    wall = Math.max(wall + 1, at);
    engine.push({ type: 'pose', t: wall, tFrame: null, session: 1, q: x.q ?? fromZyx(100 + yaw, 0, 0), sdkEuler: null, production: { seq: (seq += x.seqStep ?? 1), tMs: at } });
  };
  push(5, 0);
  engine.push({ type: 'command', t: wall, command: 'capture_neutral' });
  for (let i = 0; i < 610; i++) push(5, 0);
  for (let i = 0; i < 40; i++) push(5, 0.3 * i);
  for (let i = 0; i < 40; i++) push(5);
  assert.equal(engine.status(wall).active, 'G', 'setup');
  events.length = 0;
  script(push, engine);
  return { events, engine };
}
const releases = (r: { events: EngineEvent[] }): (string | null)[] => r.events.filter((e) => e.type === 'output_release').map((e) => e.reason);

test('the production default stays "reset"', () => {
  assert.equal(DEFAULT_CONFIG.duplicateTimestamp, 'reset');
  const r = hold(DEFAULT_CONFIG, (push) => { push(0); push(5); });
  assert.deepEqual(releases(r), ['last_sample_invalid']);
});

test('skip: an isolated duplicate changes nothing, and the next sample continues normally', () => {
  const r = hold(SKIP, (push) => { push(0); for (let i = 0; i < 30; i++) push(5); });
  assert.deepEqual(releases(r), []);
  assert.deepEqual(r.events.map((e) => e.type), ['duplicate_skipped']);
  assert.equal(r.engine.status(0).counters.duplicatesSkipped, 1);
});

test('skip: a duplicate earns no dwell and costs none', () => {
  const dwell = (duplicate: boolean): number => {
    let n = 0;
    hold(SKIP, (push, engine) => {
      push(5, YAW.C);
      if (duplicate) push(0, YAW.C);
      while (engine.status(0).active !== 'C' && n < 100) { push(5, YAW.C); n++; }
    });
    return n;
  };
  assert.equal(dwell(true), dwell(false));
});

for (const [name, script] of Object.entries<Parameters<typeof hold>[1]>({
  'two at once': (push) => { push(0); push(0); },
  'two within 100 ms': (push) => { push(0); for (let i = 0; i < 15; i++) push(5); push(0); },
  'backward timestamp': (push) => push(-5),
  'a sample lost before it': (push) => push(0, YAW.G, { seqStep: 2 }),
  'a pose that jumped': (push) => push(0, YAW.G + 40),
  'a broken quaternion': (push) => push(0, 0, { q: [Number.NaN, 0, 0, 0] }),
  'right after an invalid sample': (push) => { push(5, 0, { q: [0, 0, 0, 0] }); push(0); },
})) {
  test(`skip: ${name} still resets`, () => {
    const r = hold(SKIP, script);
    assert.deepEqual(releases(r), ['last_sample_invalid']);
    assert.equal(r.engine.status(0).counters.duplicatesSkipped, name.startsWith('two') ? 1 : 0);
  });
}

test('skip: a skipped sample that is delivered again is a repeat, not a second duplicate', () => {
  assert.deepEqual(releases(hold(SKIP, (push) => { push(0); push(0, YAW.G, { seqStep: 0 }); push(5); })), []);
});

test('skip: a gap next to a duplicate is still a gap', () => {
  assert.deepEqual(releases(hold(SKIP, (push) => { push(0); push(12); })), ['measurement_gap']);
});

test('skip: duplicates do not renew the age of the data', () => {
  const r = hold(SKIP, (push, engine) => { push(0); engine.push({ type: 'tick', t: 1e6 }); });
  assert.deepEqual(releases(r), ['stale']);
});

test('the generator reproduces what G0 saw: rate, same timestamp, own number, different value, normal neighbours', () => {
  const t = withDuplicates(trace, DUPLICATE_SCENARIOS['G0 rate']!, 1, 1000);
  const at = t.samples.flatMap((s, i) => (i && s.tMs === t.samples[i - 1]!.tMs ? [i] : []));
  const seconds = (trace.samples.at(-1)!.tMs - 1000) / 1000;
  assert.ok(Math.abs(at.length / seconds - G0_DUPLICATES_PER_S) < 3 * Math.sqrt(G0_DUPLICATES_PER_S / seconds));
  for (const i of at) {
    assert.notDeepEqual(t.samples[i]!.q, t.samples[i - 1]!.q);
    assert.equal(t.samples[i]!.lagMs, 1);
    for (const step of [t.samples[i - 1]!.tMs - t.samples[i - 2]!.tMs, t.samples[i + 1]!.tMs - t.samples[i]!.tMs]) assert.ok(step === 4 || step === 5);
  }
  t.samples.forEach((s, i) => assert.equal(s.seq, i));
});

test('both policies decide exactly like the native code with its matching setting', () => {
  assert.equal(traceHash(DUPLICATE_TRACE), ref.traceSha256);
  const frames = frameTimes({ hz: 60 }, 1000, trace.samples.at(-1)!.tMs + 20, 1);
  for (const [cfg, native] of [[DEFAULT_CONFIG, ref.reset], [SKIP, ref.skip]] as const) {
    const run = runChecked(batchInputs(DUPLICATE_TRACE, frames, TRANSPORTS.none!, 1, { handling: 'arrival' }), cfg, DUPLICATE_TRACE);
    assert.deepEqual(run.commits.map((c) => [c.dataMs, c.chord]), native);
  }
  assert.notDeepEqual(ref.reset, ref.skip);
});

interface Step { n?: number; ms?: number; yaw?: number; q?: (number | null)[]; lost?: number }
interface Case { name: string; steps: Step[]; skipped: number[]; invalid: number[]; accepted: boolean }
const CASES = (JSON.parse(readFileSync(new URL('../../tests/data/isolated_duplicates.json', import.meta.url), 'utf8')) as { cases: Case[] }).cases;

for (const c of CASES) {
  test(`as the native filter: ${c.name}`, () => {
    const events: EngineEvent[] = [];
    const engine = new Engine({ ...SKIP, neutral: { ...SKIP.neutral, windowMs: 100 } }, (e) => events.push(e));
    engine.push({ type: 'session_start', t: 0, session: 1, source: { ...source(true), delivery: 'batched' } });
    engine.push({ type: 'command', t: 0, command: 'capture_neutral' });
    let [seq, ms] = [0, 0];
    const invalid: number[] = [];
    for (const s of c.steps) {
      for (let i = 0; i < (s.n ?? 1); i++) {
        ms += s.ms ?? 5;
        seq += s.lost ?? 0;
        const q = (s.q?.map((v) => v ?? Number.NaN) ?? fromZyx(s.yaw ?? 0, 0, 0)) as unknown as Quat;
        engine.push({ type: 'pose', t: ms + 1, tFrame: null, session: 1, q, sdkEuler: null, production: { seq, tMs: ms } });
        if (!engine.last!.valid) invalid.push(seq);
        seq++;
      }
    }
    const skipped = events.filter((e) => e.type === 'duplicate_skipped').map((e) => e.data!['seq'] as number);
    assert.deepEqual(skipped, c.skipped);
    assert.deepEqual(invalid.filter((n) => !skipped.includes(n)), c.invalid);
    assert.equal(events.find((e) => e.type === 'neutral_capture')?.reason === 'accepted', c.accepted);
  });
}

test('skip isolated: on every spacing around 100 ms, both sides skip the same samples, calibrate alike and commit alike', () => {
  assert.equal(traceHash(STRESS_TRACE), ref.stressSha256);
  const frames = frameTimes({ hz: 60 }, 1000, trace.samples.at(-1)!.tMs + 20, 1);
  const inputs = batchInputs(STRESS_TRACE, frames, TRANSPORTS.none!, 1, { handling: 'arrival' });
  const run = runChecked(inputs, SKIP, STRESS_TRACE);
  assert.deepEqual(run.events.filter((e) => e.type === 'duplicate_skipped').map((e) => e.data!['seq']), ref.stressSkipped);
  assert.ok(ref.stressSkipped[0]! < ref.stressNeutralAppliesFromSeq, 'the first one lies inside the calibration');
  const capture = run.events.find((e) => e.type === 'neutral_capture')!;
  assert.equal(capture.reason, 'accepted');
  const closing = STRESS_TRACE.samples.find((s) => s.tMs === capture.t)!;
  assert.equal(closing.seq, ref.stressNeutralAppliesFromSeq);
  assert.deepEqual(run.commits.map((c) => [c.dataMs, c.chord]), ref.stressCommits);
  const duplicates = STRESS_TRACE.samples.length - trace.samples.length;
  assert.equal(ref.stressSkipped.length + ref.stressInvalid, duplicates);
  assert.ok(ref.stressInvalid > 100 && ref.stressSkipped.length > 200);
});

test('measured: reset releases held chords and fails calibrations at the G0 rate; skipping isolated ones does not', () => {
  const g0 = DUPLICATE_SCENARIOS['G0 rate']!;
  const expected = 1 - Math.exp(-3 * G0_DUPLICATES_PER_S);
  assert.ok(Math.abs(calibrationFailures(trace, g0, DEFAULT_CONFIG, 400) - expected) < 0.08);
  assert.ok(calibrationFailures(trace, g0, SKIP, 400) < 0.03); // two close together remain possible
  const [reset, skip] = [DEFAULT_CONFIG, SKIP].map((cfg) => evaluateDuplicates(trace, loadNativeReference(), g0, cfg, 2));
  assert.ok(reset!.releasesPerMin > 2 && reset!.interruptedHolds > 0);
  assert.ok(skip!.releasesPerMin < 0.3);
  assert.ok(skip!.agreement > reset!.agreement);
  assert.equal(reset!.violations + skip!.violations, 0);
});

test('the transport delay never changes a commit: late or bunched samples after a duplicate count from the next one on', () => {
  const clean = buildTrace(1, 8);
  for (const seed of [1, 2, 3]) {
    const many = withDuplicates(clean, DUPLICATE_SCENARIOS['G0 rate x 10']!, seed, 5000);
    const frames = frameTimes({ hz: 60 }, 1000, many.samples.at(-1)!.tMs + 200, 1);
    const commits = (transport: string, handling: 'arrival' | 'frame'): unknown =>
      runChecked(batchInputs(many, frames, TRANSPORTS[transport]!, 1, { handling }), DEFAULT_CONFIG, many).commits.map((c) => [c.dataMs, c.chord]);
    const direct = commits('none', 'arrival'); // as native: the parity test above
    for (const transport of ['none', 'local', 'moderate', 'hiccups']) {
      for (const handling of ['arrival', 'frame'] as const) assert.deepEqual(commits(transport, handling), direct, `seed ${seed}, ${transport}, ${handling}`);
    }
  }
});

test('an invalid sample outdates only what was measured up to it, not what was measured before it arrived', () => {
  for (const [name, bad] of Object.entries({
    duplicate: { q: null, seq: 200, tMs: 995 }, 'not finite': { q: [Number.NaN, 0, 0, 0], seq: 200, tMs: 1000 },
    'from the future': { q: null, seq: 200, tMs: 2000 }, // its own time cannot be trusted: everything up to its arrival is outdated
  })) {
    const events: EngineEvent[] = [];
    const engine = new Engine({ ...DEFAULT_CONFIG, neutral: { ...DEFAULT_CONFIG.neutral, windowMs: 100 } }, (e) => events.push(e));
    const pose = (t: number, seq: number, tMs: number, q: unknown = fromZyx(0, 0, 0)): boolean =>
      engine.push({ type: 'pose', t, tFrame: null, session: 1, q: q as Quat, sdkEuler: null, production: { seq, tMs } });
    engine.push({ type: 'session_start', t: 0, session: 1, source: { ...source(true), delivery: 'batched' } });
    engine.push({ type: 'command', t: 0, command: 'capture_neutral' });
    for (let k = 0; k < 200; k++) pose(5 * k + 1, k, 5 * k);
    const late = 1030; // everything below arrives in one message, 15 to 30 ms after it was measured
    pose(late, bad.seq, bad.tMs, bad.q ?? undefined);
    assert.equal(engine.last!.valid, false, name);
    const before = events.length;
    pose(late, 201, 1005);
    assert.deepEqual(events.slice(before).map((e) => e.reason), name === 'from the future' ? [] : ['tracking_usable', 'rest', null], name);
  }
});
