/** Shared types. Conventions follow docs/conventions.md: Hamilton quaternions, scalar first (w, x, y, z), NWU frames. */
export type Quat = readonly [number, number, number, number];

/**
 * Identity of the measurement behind a pose, supplied BY THE SOURCE with a documented pairing guarantee.
 * tMs is the production time on the same timeline as the callback clock. VITURE Web SDK 2.4.2 supplies neither,
 * so its poses always carry `null`. Callback time and raw-IMU timestamps must never be put here.
 */
export interface Production {
  readonly seq: number;
  readonly tMs: number;
}

/** Which evidence may drive control. "pose-change" is an experimental diagnostic option, never a default. */
export type EvidencePolicy = 'verified-only' | 'pose-change';

export interface SourceInfo {
  readonly kind: 'web-sdk' | 'synthetic' | 'recording';
  readonly label: string;
  /** True only if the source documents a per-pose production identity. */
  readonly productionIds: boolean;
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
    }
  | { readonly type: 'visibility'; readonly t: number; readonly hidden: boolean }
  | { readonly type: 'command'; readonly t: number; readonly command: Command }
  | { readonly type: 'tick'; readonly t: number };

export type PoseInput = Extract<EngineInput, { type: 'pose' }>;
