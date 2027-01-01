/**
 * The page's source and engine against the real adapter process over a real WebSocket, with each failure forced. No glasses.
 * Skipped if Python, NumPy or websockets is missing. Timing bounds are wide: other tests run at the same time.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { batchInputs, runChecked, TRANSPORTS } from '../src/replay/batched.ts';
import { faultTrace } from '../src/replay/faults.ts';
import { frameTimes, pauseSensor } from '../src/replay/sampler.ts';
import { adapterProblem, type Fault, type Result } from '../tools/bridge-client.ts';
import { traceBytes } from '../tools/evaluate.ts';

const skip = adapterProblem() ?? false;
const dir = mkdtempSync(join(tmpdir(), 'headmusic-e2e-'));
after(() => rmSync(dir, { recursive: true }));
const trace = faultTrace();
const HOLDING = 5300; // G sounds
const files = { clean: join(dir, 'clean.bin'), gap: join(dir, 'gap.bin') };
writeFileSync(files.clean, traceBytes(trace));
writeFileSync(files.gap, traceBytes({ ...trace, samples: pauseSensor(trace, HOLDING, 500) }));

const play = async (file: string, fault?: Fault): Promise<Result> => {
  const client = fileURLToPath(new URL('../tools/bridge-client.ts', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [client, JSON.stringify({ trace: file, fault, at: HOLDING })], { timeout: 40_000 });
  const r = JSON.parse(stdout) as Result;
  assert.ok(r.mappingErrorMs.min >= -0.01 && r.mappingErrorMs.max <= 5.01 && r.maxUncertaintyMs <= 5, `mapping error ${JSON.stringify(r.mappingErrorMs)}`);
  assert.ok(r.replayIdentical);
  return r;
};
const chords = (r: Result): string => r.commits.map((c) => c[1]).join();

test('real adapter', { skip, concurrency: true }, async (t) => {
  const cases: Record<string, () => Promise<void>> = {
    'undisturbed: every sample arrives once, and the commits are those of the direct run': async () => {
      const r = await play(files.clean);
      const direct = runChecked(batchInputs(trace, frameTimes({ hz: 60 }, 0, trace.samples.at(-1)!.tMs + 20, 1), TRANSPORTS.none!, 1, { handling: 'arrival' }), DEFAULT_CONFIG, trace);
      assert.deepEqual(r.commits, direct.commits.map((c) => [c.dataMs, c.chord]));
      assert.deepEqual([r.received, r.missing, r.dropped, r.disagreements, r.clockLosses], [trace.samples.length, 0, 0, 0, 0]);
      assert.deepEqual(r.releases, [['source_finished', r.releases[0]![1]]]);
    },
    'adapter killed: released as soon as the socket closes': async () => {
      const r = await play(files.clean, { kind: 'kill' });
      assert.deepEqual(r.releases.map((x) => x[0]), ['adapter_disconnected']);
      assert.ok(r.releases[0]![1] < 90);
    },
    'adapter hangs with the socket open: released by age, then recovers': async () => {
      const r = await play(files.clean, { kind: 'hang', ms: 500 });
      assert.equal(r.releases[0]![0], 'stale');
      assert.ok(r.releases[0]![1] > 100 && r.releases[0]![1] < 180, String(r.releases[0]![1]));
      assert.match(chords(r), /^G,(C,)?F$/);
    },
    'adapter hangs for longer than the synchronisation lasts: the clock is lost too': async () => {
      const r = await play(files.clean, { kind: 'hang', ms: 4500 });
      assert.equal(r.releases[0]![0], 'stale');
      assert.ok(r.clockLosses >= 1);
      assert.match(chords(r), /^G(,C)?(,F)?$/);
    },
    'connection stalls for 60 ms: delay only': async () => {
      const r = await play(files.clean, { kind: 'stall', ms: 60 });
      assert.equal(r.missing, 0);
      assert.equal(chords(r), 'G,C,F');
      assert.ok(r.delayMs.max > 50);
    },
    'connection stalls for 300 ms: released by age, and the backlog does not act': async () => {
      const r = await play(files.clean, { kind: 'stall', ms: 300 });
      assert.equal(r.releases[0]![0], 'stale');
      assert.ok(r.releases[0]![1] < 180);
      assert.match(chords(r), /^G,(C,)?F$/);
    },
    'page blocked for 2 s: the adapter drops the oldest, the page sees the hole': async () => {
      const r = await play(files.clean, { kind: 'block', ms: 2000 });
      assert.ok(r.dropped > 100 && r.missing >= r.dropped, `${r.dropped} ${r.missing}`);
      assert.ok(r.received + r.dropped === trace.samples.length);
      assert.match(chords(r), /^G(,C)?,F$/);
    },
    'sensor pauses for 500 ms: released by age': async () => {
      const r = await play(files.gap);
      assert.equal(r.releases[0]![0], 'stale');
      assert.ok(r.releases[0]![1] > 100 && r.releases[0]![1] < 180);
      assert.match(chords(r), /^G,(C,)?F$/);
    },
  };
  await Promise.all(Object.entries(cases).map(([name, f]) =>
    t.test(name, { skip: process.platform === 'win32' && name.includes('hangs') && 'Windows cannot freeze a process with a signal' }, f)));
});
