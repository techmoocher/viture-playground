/**
 * What one pose snapshot proves about the sensor.
 *
 * The Web SDK re-reads one shared-memory slot every animation frame. A callback therefore proves delivery only:
 * - a CHANGED value proves the slot was written since the previous frame (not when the pose was measured);
 * - an UNCHANGED value proves nothing: a held pose, a stalled sensor and a stalled SDK look identical.
 * Only a source that supplies a production identity can tell a held pose from a frozen one.
 */
import type { EvidencePolicy, Production, Quat } from './types.ts';

export type EvidenceKind =
  | 'measured' // production identity advanced: a new measurement, even if the pose is identical
  | 'repeat' // same production identity as before: nothing new
  | 'duplicate' // a new measurement number with the previous device timestamp: invalid, but see duplicateTimestamp
  | 'regressed' // production identity went backwards or is inconsistent: invalid
  | 'first' // first snapshot of a session without identity: may be zeros or a leftover pose
  | 'changed' // no identity, value differs from the previous snapshot
  | 'unchanged'; // no identity, value identical: held or frozen, indistinguishable

/** Device time of a measurement: order, gaps and dwell. */
export const deviceTime = (p: Production): number => p.deviceMs ?? p.tMs;

export class EvidenceTracker {
  private prevQ: Quat | null = null;
  private prevP: Production | null = null;

  reset(): void {
    this.prevQ = null;
    this.prevP = null;
  }

  /** True if `p` is numbered directly after the last measurement. */
  follows(p: Production): boolean { return this.prevP !== null && p.seq === this.prevP.seq + 1; }

  /** Passes over a duplicate: the next sample is compared with the same device time, but follows this number. */
  skip(p: Production): void { this.prevP = { ...this.prevP!, seq: p.seq }; }

  classify(q: Quat, production: Production | null): EvidenceKind {
    if (production) {
      const p = this.prevP;
      if (p && production.seq === p.seq) return 'repeat';
      if (p && production.seq > p.seq && deviceTime(production) === deviceTime(p)) return 'duplicate';
      if (p && (production.seq < p.seq || deviceTime(production) < deviceTime(p))) return 'regressed';
      this.prevP = production;
      return 'measured';
    }
    const prev = this.prevQ;
    this.prevQ = q;
    if (!prev) return 'first';
    return sameRotationBits(prev, q) ? 'unchanged' : 'changed';
  }
}

/** Bitwise equality up to an overall sign: q and -q are one rotation, so a flip alone is not a new pose. */
function sameRotationBits(a: Quat, b: Quat): boolean {
  return a.every((v, i) => v === b[i]) || a.every((v, i) => v === -b[i]!);
}

export function authorises(kind: EvidenceKind, policy: EvidencePolicy): boolean {
  return kind === 'measured' || (kind === 'changed' && policy === 'pose-change');
}
