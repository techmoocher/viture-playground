import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, withPolicy } from '../src/core/config.ts';
import { FAULT_KINDS, OFFSETS_MS, STALLS_MS, faultTrace, runFault } from '../src/replay/faults.ts';
import { SCHEDULES } from '../src/replay/sampler.ts';

const trace = faultTrace();
const modes = [
  ['production identity', DEFAULT_CONFIG, true],
  ['experimental pose-change', withPolicy('pose-change'), false],
] as const;

for (const [mode, cfg, ids] of modes) for (const kind of FAULT_KINDS) {
  test(`${mode}, ${kind} stalls: no stale commit, duplicate or reactivation at any rate, length or offset`, () => {
    const bad: string[] = [];
    let runs = 0;
    for (const [rate, schedule] of Object.entries(SCHEDULES)) for (const ms of STALLS_MS) for (const offset of OFFSETS_MS) for (const seed of [1, 2]) {
      runs++;
      const r = runFault(trace, schedule, seed, kind, ms, offset, cfg, ids);
      if (r.violations.length) bad.push(`${rate} Hz ${ms} ms @${offset} seed ${seed}: ${r.violations.join('; ')}`);
    }
    assert.equal(runs, 864);
    assert.deepEqual(bad.slice(0, 12), [], `${bad.length} of ${runs} runs violate`);
  });
}

test('without a fault the same motion commits G, C, F at every rate', () => {
  for (const [rate, schedule] of Object.entries(SCHEDULES)) for (const [mode, cfg, ids] of modes) {
    assert.deepEqual(runFault(trace, schedule, 1, 'sensor', 0, 0, cfg, ids).commits, ['G', 'C', 'F'], `${mode} ${rate}`);
  }
});
