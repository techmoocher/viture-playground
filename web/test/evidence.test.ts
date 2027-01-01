import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EvidenceTracker, authorises } from '../src/core/evidence.ts';
import type { Quat } from '../src/core/types.ts';

const A: Quat = [1, 0, 0, 0];
const B: Quat = [0.9999, 0.0141, 0, 0];

test('without production identity the first snapshot is never evidence, only a change is', () => {
  // The SDK slot may still hold zeros or the previous session's last pose when the first callback fires.
  const e = new EvidenceTracker();
  assert.equal(e.classify(A, null), 'first');
  assert.equal(e.classify(A, null), 'unchanged');
  assert.equal(e.classify(B, null), 'changed');
  assert.equal(e.classify(B, null), 'unchanged');
});

test('an exact sign flip is the same rotation, so it is not a change', () => {
  const e = new EvidenceTracker();
  e.classify(B, null);
  assert.equal(e.classify([-B[0], -B[1], -B[2], -B[3]], null), 'unchanged');
});

test('with production identity a held pose is still measured, and a repeat is not', () => {
  const e = new EvidenceTracker();
  assert.equal(e.classify(A, { seq: 5, tMs: 100 }), 'measured');
  assert.equal(e.classify(A, { seq: 8, tMs: 115 }), 'measured');
  assert.equal(e.classify(A, { seq: 8, tMs: 115 }), 'repeat');
  assert.equal(e.classify(A, { seq: 7, tMs: 110 }), 'regressed');
  assert.equal(e.classify(A, { seq: 9, tMs: 115 }), 'duplicate', 'a new seq with the same device time: invalid, but told apart');
  assert.equal(e.classify(A, { seq: 10, tMs: 114 }), 'regressed');
});

test('only production identity authorises control by default; a changed pose needs the experimental policy', () => {
  assert.equal(authorises('measured', 'verified-only'), true);
  assert.equal(authorises('changed', 'verified-only'), false);
  assert.equal(authorises('changed', 'pose-change'), true);
  for (const k of ['first', 'unchanged', 'repeat', 'duplicate', 'regressed'] as const) {
    assert.equal(authorises(k, 'verified-only'), false);
    assert.equal(authorises(k, 'pose-change'), false);
  }
});
