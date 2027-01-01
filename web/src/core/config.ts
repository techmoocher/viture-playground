import type { EvidencePolicy } from './types.ts';

export interface Region {
  readonly chord: string;
  readonly yawMinDeg: number;
  readonly yawMaxDeg: number;
}

/** The ca0f780 [instrument] defaults that this port covers: transitions "direct", playback "latch", cooldown 0. */
export interface GestureConfig {
  readonly regions: readonly Region[];
  readonly neutralYawDeg: number;
  readonly hysteresisDeg: number;
  readonly dwellMs: number;
  readonly dwellStabilityDeg: number;
  readonly maxElevationDeg: number;
}

export interface W0Config {
  readonly gesture: GestureConfig;
  readonly policy: EvidencePolicy;
  /**
   * A new sample with the previous sample's device timestamp (G0: about one per 10 s at 240 Hz).
   * reset: invalid, as the native default. skip-isolated: EXPERIMENTAL, ignored if it is alone and otherwise sound.
   */
  readonly duplicateTimestamp: 'reset' | 'skip-isolated';
  readonly neutral: { readonly windowMs: number; readonly tauStabDeg: number };
  readonly flags: { readonly epsZero: number; readonly tauNorm: number; readonly tauJumpDeg: number };
  readonly freshness: {
    /** Longest time without new evidence (or without a callback) before the gesture is interrupted. */
    readonly maxEvidenceGapMs: number;
    /** Production age, or callback lateness within a frame, above which input is stale (native T_stale). */
    readonly staleMs: number;
    /** "pose-change" only: evidence is ignored this long after an interruption, because its age is unknown. */
    readonly quarantineMs: number;
    /** Production time may exceed the callback interval that revealed it by one device sample (G0: 4.9 ms) + 1 ms. */
    readonly sampleSlackMs: number;
    /** Measurements are missing if an interval exceeds gapFactor x the sample interval + gapSlackMs (native k_gap). */
    readonly gapFactor: number;
    readonly gapSlackMs: number;
    /** Production times this far ahead of the callback clock mean the clocks are not on one timeline. */
    readonly futureToleranceMs: number;
    /** "skip-isolated" only: device time that must pass after a skipped duplicate before another one is isolated. */
    readonly duplicateIsolationMs: number;
  };
}

/** How often the page pushes a tick. Output can outlive a freshness limit by this much, or longer if the page is blocked. */
export const TICK_MS = 10;

/** PROVISIONAL ENGINEERING DEFAULTS, as in the native defaults.toml. None is a validated limit. */
export const DEFAULT_CONFIG: W0Config = {
  gesture: {
    regions: [
      { chord: 'C', yawMinDeg: 18, yawMaxDeg: 40 },
      { chord: 'G', yawMinDeg: 5, yawMaxDeg: 18 },
      { chord: 'Am', yawMinDeg: -18, yawMaxDeg: -5 },
      { chord: 'F', yawMinDeg: -40, yawMaxDeg: -18 },
    ],
    neutralYawDeg: 5,
    hysteresisDeg: 1.5,
    dwellMs: 80,
    dwellStabilityDeg: 2,
    maxElevationDeg: 89,
  },
  policy: 'verified-only',
  duplicateTimestamp: 'reset',
  neutral: { windowMs: 3000, tauStabDeg: 2 },
  flags: { epsZero: 1e-6, tauNorm: 1e-3, tauJumpDeg: 20 },
  freshness: { maxEvidenceGapMs: 50, staleMs: 100, quarantineMs: 250, sampleSlackMs: 6, gapFactor: 1.5, gapSlackMs: 1, futureToleranceMs: 5,
    duplicateIsolationMs: 100 },
};

export const withPolicy = (policy: EvidencePolicy): W0Config => ({ ...DEFAULT_CONFIG, policy });
