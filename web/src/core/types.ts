/** Shared types. Conventions follow docs/conventions.md: Hamilton quaternions, scalar first (w, x, y, z), NWU frames. */
export type Quat = readonly [number, number, number, number];

/**
 * Identity of the measurement behind a pose, supplied BY THE SOURCE with a documented pairing guarantee.
 * VITURE Web SDK 2.4.2 supplies none, so its poses always carry `null`. Callback time and raw-IMU timestamps must
 * never be put here.
 */
export interface Production {
  /** Counts measurements: +1 for each one made, whether or not it reached the page. */
  readonly seq: number;
  /** Estimated production time on the page's callback clock. Decides age and what an interruption has outdated. */
  readonly tMs: number;
  /**
   * The device's own timestamp, if tMs was mapped from another clock. Decides order, gaps and dwell, which must not
   * change when the mapping is corrected. Defaults to tMs.
   */
  readonly deviceMs?: number;
}

/** Host times of a sample in the native process, exact. Recorded as diagnostics only: no rule reads them. */
export interface NativeTimes {
  /** When the SDK callback delivered it there. */
  readonly arrivalNs: bigint;
  /** The estimated production time that `Production.tMs` was mapped from. */
  readonly producedNs: bigint;
}

/**
 * snapshot: at most one pose per animation frame, the newest; the ones in between are skipped by design.
 * batched:  every measurement is delivered, several per frame; a missing one is lost data.
 */
export type Delivery = 'snapshot' | 'batched';

/** Which evidence may drive control. "pose-change" is an experimental diagnostic option, never a default. */
export type EvidencePolicy = 'verified-only' | 'pose-change';

export interface SourceInfo {
  readonly kind: 'web-sdk' | 'native-adapter' | 'synthetic' | 'recording';
  readonly label: string;
  /** Native adapter: true if its samples come from connected glasses, not from a simulation or a recorded session. */
  readonly physical?: boolean;
  /** True only if the source documents a per-pose production identity. */
  readonly productionIds: boolean;
  readonly delivery: Delivery;
  /** Measured time between two measurements (native m = 1000 / r_ref), if known. Required for "batched". */
  readonly sampleIntervalMs: number | null;
  readonly requestedHz: number | null;
  readonly selectedHz: number | null;
}

export type Command = 'capture_neutral' | 'reset_calibration' | 'marker' | 'panic' | 'rearm';

/** Everything the engine reacts to. The engine reads no clock, so the same inputs always give the same events. */
export type EngineInput =
  | { readonly type: 'session_start'; readonly t: number; readonly session: number; readonly source: SourceInfo }
  | { readonly type: 'session_end'; readonly t: number; readonly session: number; readonly reason: string }
  | {
      readonly type: 'pose';
      /** Callback time (performance.now timeline, ms). Proves delivery only. */
      readonly t: number;
      readonly session: number;
      /** Animation-frame timestamp the callback ran in, if known. */
      readonly tFrame: number | null;
      readonly q: Quat;
      /** SDK roll, pitch, yaw as delivered (recorded, never used). */
      readonly sdkEuler: readonly [number, number, number] | null;
      readonly production: Production | null;
      readonly native?: NativeTimes;
    }
  /** The source's clock mapping was lost (a problem) or proven again (null). Sources on the page clock never send it. */
  | { readonly type: 'clock'; readonly t: number; readonly session: number; readonly problem: string | null }
  | { readonly type: 'visibility'; readonly t: number; readonly hidden: boolean }
  | { readonly type: 'command'; readonly t: number; readonly command: Command }
  | { readonly type: 'tick'; readonly t: number };

export type PoseInput = Extract<EngineInput, { type: 'pose' }>;
