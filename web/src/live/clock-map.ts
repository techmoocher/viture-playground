/**
 * Maps the adapter's host clock to the page clock, with a proven bound on the error.
 *
 * A ping leaves the page at t0, the adapter answers with its host time h, the answer is here at t3: the true offset lies in
 * [t0 - h, t3 - h]. Every message also proves that its offset is at most (time received - time sent). The ranges are
 * intersected and widened with time for drift. The LOWER end is used: an error makes data look older, never fresher.
 */
export const CLOCK = {
  /** A wider range is no synchronisation. Includes the timer resolution and drift, so nothing can add more to the reported age. */
  maxUncertaintyMs: 5,
  /** Time since the last precise answer, after which the clocks no longer count as synchronised. */
  expiryMs: 3000,
  pingMs: 1000,
  /** Time without any check by the page (10 ms timer, every message) that suggests sleep or a blocked page. */
  checkGapMs: 250,
  /** The native gate's drift allowance, for each end of the range. */
  driftPpm: 200,
  /** performance.now() may be coarsened to 0.1 ms. */
  resolutionMs: 0.1,
} as const;

export type ClockProblem = 'not_synchronised' | 'revalidating' | 'expired' | 'too_uncertain';

/** True if the range that this answer proves, timer resolution included, is within the limit. */
export const precise = (t0: number, t3: number): boolean => t3 - t0 + 2 * CLOCK.resolutionMs <= CLOCK.maxUncertaintyMs;

export class ClockMap {
  private base: bigint | null = null; // host time 0 of the offsets: keeps them exact in a double
  private lo = -Infinity;
  private hi = Infinity;
  private at = 0; // page time of lo and hi
  private proven: number | null = null; // when the ping of the last precise answer left
  private trustFrom = -Infinity;
  private distrusted = false;

  /** "step": the answer contradicts what was known, so one of the clocks jumped. */
  pong(t0: number, host: bigint, t3: number): 'ok' | 'step' {
    if (t0 < this.trustFrom) return 'ok'; // left before the clocks came into doubt: proves nothing now
    this.base ??= host;
    const h = this.ms(host);
    const ok = this.narrow(t0 - h, t3 - h, t3);
    if (ok && precise(t0, t3)) {
      this.proven = t0;
      this.distrusted = false;
    }
    return ok ? 'ok' : 'step';
  }

  /** A message sent at host time `sent` is being handled at page time `t`. */
  received(sent: bigint, t: number): 'ok' | 'step' {
    return this.base === null || this.narrow(-Infinity, t - this.ms(sent), t) ? 'ok' : 'step';
  }

  /** Until a ping that leaves from now on is answered, the mapping counts as unproven. */
  distrust(t: number): void {
    this.trustFrom = t;
    this.distrusted = true;
  }

  problem(t: number): ClockProblem | null {
    if (this.proven === null) return 'not_synchronised';
    if (this.distrusted) return 'revalidating';
    if (t - this.proven > CLOCK.expiryMs) return 'expired';
    return this.uncertaintyMs(t) > CLOCK.maxUncertaintyMs ? 'too_uncertain' : null;
  }

  uncertaintyMs(t: number): number { return this.hi - this.lo + 2 * this.drift(t); }

  /** Page time of a host time: the earliest that is possible. */
  toPage(host: bigint, t: number): number { return this.ms(host) + this.lo - this.drift(t); }

  private ms(host: bigint): number { return Number(host - this.base!) / 1e6; }
  private drift(t: number): number { return (Math.abs(t - this.at) * CLOCK.driftPpm) / 1e6; }

  private narrow(lo: number, hi: number, t: number): boolean {
    const d = this.drift(t);
    this.lo = Math.max(this.lo - d, lo - CLOCK.resolutionMs);
    this.hi = Math.min(this.hi + d, hi + CLOCK.resolutionMs);
    this.at = t;
    return this.lo <= this.hi;
  }
}
