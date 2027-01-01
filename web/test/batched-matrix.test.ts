/** Fault matrix of the batched path: every fault at every offset around an 80 ms candidate, judged from the inputs alone. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { BATCH_FAULTS, batchInputs, RESUME_ORDERS, runChecked, TRANSPORTS } from '../src/replay/batched.ts';
import { faultTrace, OFFSETS_MS, STALLS_MS } from '../src/replay/faults.ts';
import { frameTimes, SCHEDULES } from '../src/replay/sampler.ts';

const trace = faultTrace();

for (const kind of BATCH_FAULTS) for (const handling of ['frame', 'arrival'] as const) for (const resume of kind === 'block' ? RESUME_ORDERS : ['tick'] as const) {
  test(`${kind} faults, handled per ${handling}${kind === 'block' ? `, ${resume} first` : ''}: no unproven commit, no output on old data`, { concurrency: true }, () => {
    const bad: string[] = [];
    let runs = 0;
    for (const rate of ['60', '120', 'variable']) for (const name of ['local', 'moderate']) for (const ms of STALLS_MS) for (const offset of OFFSETS_MS) {
      const frames = frameTimes(SCHEDULES[rate]!, 0, 8400, ++runs);
      const r = runChecked(batchInputs(trace, frames, TRANSPORTS[name]!, runs, { fault: { kind, at: 6000 + offset, ms }, handling, resume }), DEFAULT_CONFIG, trace);
      const chords = r.commits.map((c) => c.chord).join();
      if (!['G,F', 'G,C,F'].includes(chords)) r.violations.push(`sequence ${chords}`);
      if (r.violations.length) bad.push(`${rate} ${name} ${ms} ms @${offset}: ${r.violations.slice(0, 2).join('; ')}`);
    }
    assert.equal(runs, 432);
    assert.deepEqual(bad.slice(0, 8), [], `${bad.length} of ${runs} runs violate`);
  });
}
