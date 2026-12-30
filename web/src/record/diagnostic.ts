/** One run: an engine plus everything needed to export and replay it. No DOM, no clock. */
import type { W0Config } from '../core/config.ts';
import { Engine, type EngineEvent, type PoseRecord } from '../core/engine.ts';
import type { EngineInput, PoseInput } from '../core/types.ts';
import type { ReportRow } from '../live/hid-monitor.ts';

export type Load = 'minimal' | 'normal' | 'heavy';

export interface RunInfo {
  readonly createdUtc: string;
  /** Declared by the operator: the glasses lie untouched on a rigid support. */
  readonly stationary: boolean;
  readonly load: Load;
  /** Nothing here identifies a device or a person. */
  readonly environment: {
    readonly userAgent: string;
    readonly crossOriginIsolated: boolean;
    readonly devicePixelRatio: number;
    readonly screen: readonly [number, number];
  };
}

/** One animation frame of the page: its timestamp, when its work started, and how long that work took. */
export interface FrameRow { readonly tFrame: number; readonly tStart: number; readonly workMs: number }
/** `n` is the position in the one input sequence shared by poses and other inputs. */
export interface PoseRow { readonly n: number; readonly input: PoseInput; readonly record: PoseRecord | null }
export interface InputRow { readonly n: number; readonly input: Exclude<EngineInput, PoseInput> }
export interface EventRow { readonly n: number; readonly event: EngineEvent }
/** Something the page did or caught outside the engine, such as a refused connection. */
export interface NoteRow { readonly n: number; readonly t: number; readonly text: string }

type Table = 'poses' | 'frames' | 'reports' | 'events' | 'inputs' | 'notes';
export type Limits = Readonly<Record<Table, number>>;
/** 30 min at 144 Hz is 260,000 poses. Beyond a limit rows are counted, not stored. */
export const LIMITS: Limits = { poses: 600_000, frames: 600_000, reports: 2_000_000, events: 200_000, inputs: 50_000, notes: 5_000 };

export class Diagnostic {
  readonly engine: Engine;
  readonly config: W0Config;
  info: RunInfo;
  readonly poses: PoseRow[] = [];
  readonly inputs: InputRow[] = [];
  readonly events: EventRow[] = [];
  readonly frames: FrameRow[] = [];
  readonly reports: ReportRow[] = [];
  readonly notes: NoteRow[] = [];
  readonly truncated: Partial<Record<Table, number>> = {};
  private n = 0;
  private readonly limits: Limits;

  constructor(config: W0Config, info: RunInfo, limits: Limits = LIMITS) {
    this.config = config;
    this.info = info;
    this.limits = limits;
    this.engine = new Engine(config, (event) => this.add('events', this.events, { n: this.n, event }));
  }

  push(input: EngineInput): void {
    if (!this.engine.push(input)) return;
    if (input.type === 'pose') this.add('poses', this.poses, { n: this.n, input, record: this.engine.last });
    else this.add('inputs', this.inputs, { n: this.n, input });
    this.n++;
  }

  frame(r: FrameRow): void { this.add('frames', this.frames, r); }
  report(r: ReportRow): void { this.add('reports', this.reports, r); }
  note(t: number, text: string): void { this.add('notes', this.notes, { n: this.n, t, text }); }

  /** True once there is anything that a new run would throw away. */
  get started(): boolean { return this.poses.length + this.inputs.length > 0; }

  private add<T>(table: Table, rows: T[], row: T): void {
    if (rows.length < this.limits[table]) rows.push(row);
    else this.truncated[table] = (this.truncated[table] ?? 0) + 1;
  }
}
