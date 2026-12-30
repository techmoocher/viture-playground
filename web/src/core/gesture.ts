/**
 * Port of GestureFSM (ca0f780, src/headmusic/instrument/fsm.py) for transitions = "direct", playback = "latch".
 *
 * `d` is the EVIDENCE CLOCK in ms: it advances only with proven new measurements (engine.ts), where the native FSM
 * uses device time. The FSM itself is unchanged, which test/native-reference.test.ts checks against the Python FSM.
 */
import type { GestureConfig, Region } from './config.ts';

export type GestureState = 'inactive' | 'unarmed' | 'neutral' | 'aiming' | 'dwell_armed' | 'engaged';

export interface GestureEvent {
  readonly type:
    | 'state_change' | 'aim_enter' | 'aim_exit' | 'engaged_enter' | 'return_neutral'
    | 'dwell_start' | 'dwell_restart' | 'dwell_cancel' | 'dwell_complete' | 'raw_commit' | 'output_release';
  readonly state: GestureState;
  readonly chord: string | null;
  readonly activeChord: string | null;
  readonly reason: string | null;
  readonly dwellMs: number | null;
}

/** Evidence time is a running sum of ms; this absorbs its rounding so 80 ms of evidence counts as 80 ms. */
const EPS_MS = 1e-6;

export class Gesture {
  state: GestureState = 'inactive';
  progress: number | null = null;
  private region: number | null = null;
  private selected: number | null = null;
  private blocked: number | null = null;
  private blockPending = true;
  private dwellStart = 0;
  private dwellAnchor = 0;
  private readonly cfg: GestureConfig;
  private readonly emit: (e: GestureEvent) => void;

  constructor(cfg: GestureConfig, emit: (e: GestureEvent) => void) {
    this.cfg = cfg;
    this.emit = emit;
  }

  /** The last confirmed chord: the latched output. */
  get activeChord(): string | null { return this.chordOf(this.selected); }
  get candidateChord(): string | null { return this.state === 'dwell_armed' ? this.chordOf(this.region) : null; }

  /** Control became usable: the key under the head is blocked until the head leaves it. */
  activate(): void {
    if (this.state === 'inactive') this.setState('unarmed', 'tracking_usable');
  }

  /** Cancel the candidate and release the latched output. Re-arming needs leaving the key under the head. */
  interrupt(reason: string): void {
    if (this.state === 'dwell_armed') this.ev('dwell_cancel', this.chordOf(this.region), reason);
    const released = this.activeChord;
    this.region = this.selected = this.blocked = this.progress = null;
    this.blockPending = true;
    if (released !== null) this.ev('output_release', released, reason);
    this.setState('inactive', reason);
  }

  advance(d: number, yaw: number, elev: number): void {
    const { regions, hysteresisDeg: h } = this.cfg;
    const eligible = Math.abs(elev) <= this.cfg.maxElevationDeg;
    const stays = (i: number | null): boolean => i !== null && eligible && inside(regions[i]!, yaw, h);

    if (this.blockPending) {
      this.blockPending = false;
      const i = regions.findIndex((_, k) => stays(k));
      this.blocked = i < 0 ? null : i;
    }
    if (this.blocked !== null) {
      if (stays(this.blocked)) {
        this.region = this.progress = null;
        this.setState('unarmed', 'blocked_region');
        return;
      }
      this.blocked = null;
    }

    if (this.state === 'engaged') {
      if (stays(this.region)) return;
      this.leaveRegion();
    }

    if (this.state === 'dwell_armed') {
      const elapsed = d - this.dwellStart;
      const chord = this.chordOf(this.region);
      if (stays(this.region)) {
        const stab = this.cfg.dwellStabilityDeg;
        if (stab > 0 && Math.abs(yaw - this.dwellAnchor) > stab) {
          this.startDwell(d, yaw);
          this.ev('dwell_restart', chord, 'unstable', elapsed);
          return;
        }
        this.progress = Math.min(1, elapsed / this.cfg.dwellMs);
        if (elapsed >= this.cfg.dwellMs - EPS_MS) this.commit(elapsed);
        return;
      }
      this.ev('dwell_cancel', chord, 'left_region', elapsed);
      this.leaveRegion();
    }

    this.progress = null;
    if (this.region !== null && !stays(this.region)) this.leaveRegion();
    if (this.region === null && eligible) {
      const i = regions.findIndex((r) => inside(r, yaw, 0));
      if (i >= 0) {
        this.region = i;
        this.ev('aim_enter', this.chordOf(i), null);
      }
    }
    if (this.region === null) {
      const n = this.cfg.neutralYawDeg;
      const inNeutral = eligible && Math.abs(yaw) <= (this.state === 'neutral' ? n + h : n);
      if (!inNeutral) this.setState('aiming', 'between_regions');
      else if (this.state !== 'neutral') {
        this.setState('neutral', 'rest');
        this.ev('return_neutral', null, null);
      }
      return;
    }
    if (this.region === this.selected) {
      this.setState('engaged', 'selected_region');
      this.ev('engaged_enter', this.chordOf(this.region), 'no_retrigger');
      return;
    }
    this.startDwell(d, yaw);
    this.setState('dwell_armed', 'dwell_start');
    this.ev('dwell_start', this.chordOf(this.region), null, 0);
  }

  private startDwell(d: number, yaw: number): void {
    this.dwellStart = d;
    this.dwellAnchor = yaw;
    this.progress = 0;
  }

  private commit(elapsed: number): void {
    const chord = this.chordOf(this.region);
    this.ev('dwell_complete', chord, null, elapsed);
    this.ev('raw_commit', chord, null, elapsed); // activeChord on this event is the chord being replaced
    this.selected = this.region;
    this.progress = null;
    this.setState('engaged', 'committed');
  }

  private leaveRegion(): void {
    this.ev('aim_exit', this.chordOf(this.region), null);
    this.region = this.progress = null;
    this.setState('aiming', 'left_region');
  }

  private chordOf(i: number | null): string | null { return i === null ? null : this.cfg.regions[i]!.chord; }

  private setState(next: GestureState, reason: string): void {
    if (next === this.state) return;
    this.state = next;
    this.ev('state_change', this.chordOf(this.region), reason);
  }

  private ev(type: GestureEvent['type'], chord: string | null, reason: string | null, dwellMs: number | null = null): void {
    this.emit({ type, state: this.state, chord, activeChord: this.activeChord, reason, dwellMs });
  }
}

const inside = (r: Region, yaw: number, h: number): boolean => r.yawMinDeg - h <= yaw && yaw <= r.yawMaxDeg + h;
