/**
 * W0 engine: freshness, validity, neutral capture, control gate and gesture, as one pure state machine.
 *
 * It reads no clock and performs no I/O: identical inputs give identical events (replay relies on this).
 *
 * Dwell runs on an EVIDENCE CLOCK, not on callback time:
 * - a frame with authorised evidence (evidence.ts) adds the time since the previous evidence;
 * - frames without evidence add nothing, and the time they cover is never credited later;
 * - more than maxEvidenceGapMs without evidence, or without a callback, interrupts: candidate cancelled, latched
 *   output released, the key under the head blocked until the head leaves it.
 * So a frozen candidate cannot complete, whatever the display does.
 *
 * With production ids three more rules apply:
 * - the age of the newest measurement is checked on every input, ticks included: above staleMs it interrupts, even
 *   if callbacks are on time;
 * - batched delivery: every measurement arrives, so measured time counts in full however late or bunched it comes,
 *   and a missing measurement resets (the native gap_before rule). Production age replaces the 50 ms silence rule,
 *   which only makes up for what a snapshot hides;
 * - snapshot delivery: skipped measurements are normal, but time in which none was made earns nothing.
 */
import type { W0Config } from './config.ts';
import { EvidenceTracker, authorises, deviceTime, type EvidenceKind } from './evidence.ts';
import { Gesture, type GestureEvent, type GestureState } from './gesture.ts';
import { align, angleDeg, canonical, conj, meanSignAligned, mul, norm, toZyx, yawElevationDeg } from './quaternion.ts';
import { quantile } from './stats.ts';
import type { Command, EngineInput, PoseInput, Production, Quat, SourceInfo } from './types.ts';

export type NeutralEvidence = 'verified' | 'pose-change' | 'unverified';
export type Tracking = 'NO_SESSION' | 'NO_VALID_POSE' | 'VERIFIED' | 'UNVERIFIED' | 'STALE';

export interface EngineEvent {
  readonly id: number;
  readonly t: number;
  readonly session: number;
  readonly type:
    | GestureEvent['type'] | 'session_start' | 'session_end' | 'interruption' | 'neutral_capture'
    | 'calibration_reset' | 'marker' | 'panic' | 'rearm' | 'visibility' | 'pose_rejected' | 'late_callback_discarded'
    | 'duplicate_callback' | 'duplicate_sample' | 'duplicate_skipped';
  readonly state: GestureState;
  readonly chord: string | null;
  readonly activeChord: string | null;
  readonly reason: string | null;
  readonly data: Readonly<Record<string, unknown>> | null;
}

export interface Neutral {
  readonly id: number;
  readonly q0: Quat;
  readonly evidence: NeutralEvidence;
}

export interface Counters {
  poses: number;
  invalid: number;
  evidenceFrames: number;
  blindFrames: number;
  interruptions: number;
  staleSessionCallbacks: number;
  /** Snapshot sources: a second callback in one animation frame. */
  duplicateCallbacks: number;
  /** Batched sources: the same measurement delivered again. */
  duplicateSamples: number;
  /** "skip-isolated" only: samples ignored because they repeat a device timestamp. */
  duplicatesSkipped: number;
  hiddenCallbacks: number;
  oldInputs: number;
}

/** Derived values of the pose just pushed, for display and poses.csv. */
export interface PoseRecord {
  readonly valid: boolean;
  readonly flags: readonly string[];
  readonly evidenceKind: EvidenceKind;
  readonly authorised: boolean;
  readonly quat: Quat | null;
  readonly quatRel: Quat | null;
  readonly euler: readonly [number, number, number] | null;
  readonly neutralId: number | null;
}

export interface Status {
  readonly tracking: Tracking;
  readonly control: 'blocked' | 'verified' | 'experimental';
  readonly reasons: readonly string[];
  readonly quat: Quat | null;
  readonly quatRel: Quat | null;
  readonly euler: readonly [number, number, number] | null;
  readonly neutral: Neutral | null;
  readonly capturing: boolean;
  readonly state: GestureState;
  readonly active: string | null;
  readonly candidate: string | null;
  readonly progress: number | null;
  readonly counters: Counters;
}

interface Capture {
  readonly requestedT: number;
  first: number | null;
  last: number;
  lastChange: number;
  longestUnchanged: number;
  readonly quats: Quat[];
}

const INTERVAL_WINDOW = 15;

const zeroCounters = (): Counters => ({
  poses: 0, invalid: 0, evidenceFrames: 0, blindFrames: 0, interruptions: 0, staleSessionCallbacks: 0,
  duplicateCallbacks: 0, duplicateSamples: 0, duplicatesSkipped: 0, hiddenCallbacks: 0, oldInputs: 0,
});

export class Engine {
  /** The last accepted pose callback's derived values; null if the last pose input was discarded. */
  last: PoseRecord | null = null;
  readonly config: W0Config;
  private readonly sink: (e: EngineEvent) => void;
  private readonly gesture: Gesture;
  private readonly tracker = new EvidenceTracker();
  private counters = zeroCounters();
  private nextEventId = 1;
  private nextNeutralId = 1;
  private markers = 0;
  private t = 0;
  private enabled = true;
  private hidden = false;

  // --- per session
  private session: number | null = null;
  private source: SourceInfo | null = null;
  /** Raw last pose of the previous session: the SDK slot still holds it when the next session starts. */
  private leftover: Quat | null = null;
  private lastRaw: Quat | null = null;
  private neutral: Neutral | null = null;
  private capture: Capture | null = null;
  private lastQ: Quat | null = null; // previous finite pose
  private lastValidQ: Quat | null = null;
  private lastValid: boolean | null = null;
  private lastFrame: number | null = null;

  // --- freshness
  private lastCallback: number | null = null;
  private readonly intervals: number[] = []; // recent callback intervals: the current frame cadence
  private lastEvidence: number | null = null; // evidence time: device time, or callback time without identity
  private lastSeq = 0; // measurement number of lastEvidence
  private newestProduced: number | null = null; // production time (page clock) of the newest valid measurement
  private aged = false; // its age has already interrupted
  private clockLost = false; // production times cannot be trusted now
  private lastSkip = -Infinity; // device time of the last skipped duplicate
  private lastEvidenceCallback: number | null = null;
  private blind = false; // a frame without evidence came since the last evidence
  private evidenceClock = 0;
  private watermark = -Infinity; // stream fault: measurements produced at or before this are not evidence
  private controlAfter = -Infinity; // operator command: earlier measurements keep the chain but cannot act
  private quarantineUntil = -Infinity;

  constructor(config: W0Config, sink: (e: EngineEvent) => void) {
    this.config = config;
    this.sink = sink;
    this.gesture = new Gesture(config.gesture, (g) => this.emit(g.type, g.reason, g.dwellMs === null ? null : { dwellMs: g.dwellMs }, g));
  }

  /** Returns false only for a tick that changed nothing; such ticks need not be recorded for replay. */
  push(i: EngineInput): boolean {
    this.t = i.t;
    switch (i.type) {
      case 'pose': this.onPose(i); return true;
      case 'tick': return this.onTick(i.t);
      case 'command': this.onCommand(i.command); return true;
      case 'visibility': this.onVisibility(i.hidden); return true;
      case 'clock':
        if (i.session !== this.session) return true;
        if (i.problem) this.interrupt(`clock_${i.problem}`, i.t);
        this.clockLost = i.problem !== null;
        return true;
      case 'session_start':
        if (this.session !== null) this.endSession('session_replaced');
        if (i.source.delivery === 'batched' && !(i.source.productionIds && i.source.sampleIntervalMs! > 0)) {
          throw new Error('a batched source needs production ids and a sample interval');
        }
        this.session = i.session;
        this.source = i.source;
        this.emit('session_start', null, { source: i.source });
        return true;
      case 'session_end':
        if (i.session === this.session) this.endSession(i.reason);
        return true;
    }
  }

  status(now: number): Status {
    const reasons = this.reasons(now);
    const productionIds = this.source?.productionIds ?? false;
    const neutral = this.neutral;
    const quatRel = neutral && this.lastValidQ ? canonical(mul(conj(neutral.q0), this.lastValidQ)) : null;
    return {
      tracking: this.session === null ? 'NO_SESSION' : !this.lastValidQ ? 'NO_VALID_POSE'
        : !productionIds ? 'UNVERIFIED' : this.evidenceCurrent(now) ? 'VERIFIED' : 'STALE',
      control: reasons.length ? 'blocked' : productionIds ? 'verified' : 'experimental',
      reasons,
      quat: this.lastValidQ,
      quatRel,
      euler: quatRel && toZyx(quatRel),
      neutral,
      capturing: this.capture !== null,
      state: this.gesture.state,
      active: this.gesture.activeChord,
      candidate: this.gesture.candidateChord,
      progress: this.gesture.progress,
      counters: { ...this.counters },
    };
  }

  // ------------------------------------------------------------------ poses
  private onPose(i: PoseInput): void {
    const { t } = i;
    const { maxEvidenceGapMs, staleMs } = this.config.freshness;
    this.last = null;
    if (i.session !== this.session) {
      if (this.counters.staleSessionCallbacks++ === 0) this.emit('late_callback_discarded', 'stale_session', { from: i.session });
      return;
    }
    if (this.hidden) { this.counters.hiddenCallbacks++; return; }
    const batched = this.source!.delivery === 'batched';
    if (!batched && i.tFrame !== null && i.tFrame === this.lastFrame) {
      if (this.counters.duplicateCallbacks++ === 0) this.emit('duplicate_callback', 'same_animation_frame');
      return;
    }
    this.lastFrame = i.tFrame;
    this.counters.poses++;

    // Time lost since the previous callback is judged BEFORE this pose is looked at.
    const prevCallback = this.lastCallback;
    if (!batched && prevCallback !== null && t - prevCallback > maxEvidenceGapMs) this.interrupt('blocked_execution', t);
    if (i.tFrame !== null && t - i.tFrame > staleMs) this.interrupt('late_callback', t);
    this.checkAge(t);
    this.lastCallback = t;
    if (prevCallback !== null) {
      this.intervals.push(t - prevCallback);
      if (this.intervals.length > INTERVAL_WINDOW) this.intervals.shift();
    }

    const { q, flags, kind } = this.validate(i);
    const valid = flags.every((f) => f === 'norm_deviation');
    const p = i.production;
    if (this.skippable(q, flags, kind, p)) {
      // Neither advances nor resets anything and is left out of a calibration: the native rule in orientation/duplicates.py.
      this.tracker.skip(p!);
      this.lastSkip = deviceTime(p!);
      if (this.lastEvidence !== null) this.lastSeq = p!.seq;
      this.counters.duplicatesSkipped++;
      this.emit('duplicate_skipped', 'isolated', { seq: p!.seq });
    } else if (!valid) {
      this.counters.invalid++;
      if (this.lastValid !== false) this.emit('pose_rejected', flags.join('|'));
      this.lastValid = false;
      // Also before the first valid pose: a calibration window must not outlive an invalid sample (native rule).
      // As native, it outdates what was measured up to it. Later samples may have been measured before it arrived here.
      if (this.lastValidQ || this.capture) this.interrupt('last_sample_invalid', p && p.tMs <= t ? p.tMs : t);
    } else {
      this.lastValid = true;
      this.lastValidQ = q;
      const stale = p !== null && t - p.tMs > staleMs;
      // One ageing interrupts once, however many late samples follow.
      if (stale && !this.aged) this.interrupt('stale', p.tMs);
      if (p && kind === 'measured') { this.newestProduced = p.tMs; this.aged = stale; }
      if (batched && kind === 'repeat' && this.counters.duplicateSamples++ === 0) this.emit('duplicate_sample', 'same_measurement', { seq: p!.seq });
      const old = p !== null && p.tMs <= this.watermark;
      if (old) this.counters.oldInputs++;
      const evident = authorises(kind, this.config.policy) && !stale && !old && t >= this.quarantineUntil;
      const usable = evident ? this.onEvidence(p, t, prevCallback) : this.onBlind(t);
      const afterCommand = p === null || p.tMs > this.controlAfter;
      if (this.capture && q && afterCommand && (p ? evident : true)) this.feedCapture(this.capture, p ? deviceTime(p) : t, q, kind);
      if (usable && q && afterCommand && this.neutral && this.reasons(t).length === 0) {
        const [yaw, elev] = yawElevationDeg(canonical(mul(conj(this.neutral.q0), q)));
        this.gesture.activate();
        this.gesture.advance(this.evidenceClock, yaw, elev);
      }
    }
    const quatRel = q && this.neutral ? canonical(mul(conj(this.neutral.q0), q)) : null;
    this.last = {
      valid, flags, evidenceKind: kind, authorised: authorises(kind, this.config.policy), quat: q, quatRel,
      euler: quatRel && toZyx(quatRel), neutralId: this.neutral?.id ?? null,
    };
  }

  /** EXPERIMENTAL, off by default: a duplicate timestamp is the sample's only fault, and it stands alone. */
  private skippable(q: Quat | null, flags: readonly string[], kind: EvidenceKind, p: Production | null): boolean {
    return this.config.duplicateTimestamp === 'skip-isolated' && kind === 'duplicate' && this.lastValid === true
      && q !== null && flags.every((f) => f === 'duplicate_timestamp' || f === 'norm_deviation')
      && this.tracker.follows(p!) && angleDeg(this.lastValidQ!, q) <= this.config.flags.tauJumpDeg
      && deviceTime(p!) - this.lastSkip > this.config.freshness.duplicateIsolationMs;
  }

  /** New evidence. Returns false if it only ends a gap and must not be used itself. */
  private onEvidence(p: Production | null, t: number, prevCallback: number | null): boolean {
    this.counters.evidenceFrames++;
    const at = p ? deviceTime(p) : t;
    let usable = true;
    if (this.lastEvidence !== null) {
      const dt = at - this.lastEvidence;
      const made = p ? p.seq - this.lastSeq : 1;
      if (dt > this.config.freshness.maxEvidenceGapMs) {
        this.interrupt('evidence_gap', p ? p.tMs : t);
        usable = false;
      } else if (this.source!.delivery === 'batched') {
        if (made > 1 || this.missing(dt, 1)) {
          this.interrupt('measurement_gap', p!.tMs);
          usable = false;
        } else this.evidenceClock += dt; // consecutive measurements: all of it was measured
      } else {
        const measured = p && this.missing(dt, made) ? made * this.source!.sampleIntervalMs! : dt;
        this.evidenceClock += Math.min(measured, this.creditLimit(prevCallback === null ? 0 : t - prevCallback));
      }
    }
    if (t < this.quarantineUntil) return false;
    if (p) this.lastSeq = p.seq;
    this.lastEvidence = at;
    this.lastEvidenceCallback = t;
    this.blind = false;
    return usable;
  }

  /** True if `made` measurements cannot cover `dt` ms: the sensor paused. Unknown without a sample interval. */
  private missing(dt: number, made: number): boolean {
    const { gapFactor, gapSlackMs } = this.config.freshness;
    const m = this.source!.sampleIntervalMs;
    return m !== null && dt > (made - 1 + gapFactor) * m + gapSlackMs;
  }

  /** Snapshot delivery: the most dwell time that one frame of evidence can prove, given the time since the previous one. */
  private creditLimit(interval: number): number {
    // Without identity, one changed pose proves one new measurement, however long the hitch before it was.
    if (!this.source?.productionIds) return Math.min(interval, quantile(this.intervals, 0.5));
    // After blind frames only the last frame interval can hold new measurements.
    return this.blind ? interval : interval + this.config.freshness.sampleSlackMs;
  }

  private onBlind(t: number): false {
    // Batched: silence and repeats are judged by production age alone, because every measurement is seen in the end.
    if (!this.evidenceCapable() || this.source!.delivery === 'batched') return false;
    this.counters.blindFrames++;
    this.blind = true;
    const gap = this.config.freshness.maxEvidenceGapMs;
    if (this.lastEvidenceCallback !== null && t - this.lastEvidenceCallback > gap) this.interrupt('evidence_gap', t);
    // A capture requested while no evidence arrives at all has no last evidence to measure from.
    else if (this.capture && t - Math.max(this.capture.requestedT, this.quarantineUntil, this.lastEvidenceCallback ?? -Infinity) > gap) {
      this.finishCapture(['evidence_gap']);
    }
    return false;
  }

  private validate(i: PoseInput): { q: Quat | null; flags: string[]; kind: EvidenceKind } {
    const cfg = this.config.flags;
    const flags: string[] = [];
    const kind = this.tracker.classify(i.q, i.production);
    if (this.source?.productionIds && !i.production) flags.push('missing_production');
    if (kind === 'regressed') flags.push('production_regressed');
    if (kind === 'duplicate') flags.push('duplicate_timestamp');
    if (i.production && !(i.production.tMs <= i.t + this.config.freshness.futureToleranceMs)) flags.push('production_in_future');
    const trusted = flags.length === 0; // so far only the sample's identity was judged
    if (!i.production && this.leftover) {
      if (i.q.every((v, k) => v === this.leftover![k])) flags.push('leftover_pose');
      else this.leftover = null;
    }
    this.lastRaw = i.q;
    if (!i.q.every(Number.isFinite)) return { q: null, flags: ['nonfinite', ...flags], kind };
    const n = norm(i.q);
    if (n < cfg.epsZero) return { q: null, flags: ['zero_norm', ...flags], kind };
    if (Math.abs(n - 1) > cfg.tauNorm) flags.push('norm_deviation');
    let q: Quat = [i.q[0] / n, i.q[1] / n, i.q[2] / n, i.q[3] / n];
    // A leftover pose or one without a usable identity is not the head's position: nothing is compared with it.
    if (!trusted || flags.includes('leftover_pose')) return { q, flags, kind };
    if (this.lastQ) {
      q = align(q, this.lastQ);
      const jump = (from: Quat | null): boolean => !from || angleDeg(from, q) > cfg.tauJumpDeg;
      if (jump(this.lastQ) && jump(this.lastValidQ)) flags.push('angular_jump');
    }
    this.lastQ = q;
    return { q, flags, kind };
  }

  // ------------------------------------------------------------------ other inputs
  private onTick(t: number): boolean {
    if (this.hidden || this.session === null) return false;
    const { maxEvidenceGapMs: gap, staleMs } = this.config.freshness;
    let changed = this.checkAge(t);
    if (this.source!.delivery === 'snapshot' && this.lastCallback !== null && t - this.lastCallback > gap) {
      this.interrupt('callback_gap', t);
      this.lastCallback = null; // reported once; the next callback starts a new interval
      changed = true;
    }
    if (this.capture?.first === null && t - this.capture.requestedT > staleMs) {
      this.finishCapture(['no_samples']);
      changed = true;
    }
    return changed;
  }

  /** Production age of the newest measurement, whatever callbacks do. Interrupts once per ageing. */
  private checkAge(t: number): boolean {
    if (this.aged || !this.tooOld(t)) return false;
    this.aged = true;
    this.interrupt('stale', t);
    return true;
  }

  private tooOld(t: number): boolean {
    return this.newestProduced !== null && t - this.newestProduced > this.config.freshness.staleMs;
  }

  private onVisibility(hidden: boolean): void {
    if (hidden === this.hidden) return;
    this.emit('visibility', hidden ? 'hidden' : 'visible');
    // Both edges interrupt: whatever was queued while hidden is older than the resume.
    this.interrupt(hidden ? 'hidden' : 'resumed', this.t);
    this.hidden = hidden;
    this.lastCallback = null;
  }

  private onCommand(command: Command): void {
    switch (command) {
      case 'marker': this.emit('marker', null, { n: ++this.markers }); return;
      case 'panic':
        this.enabled = false;
        this.emit('panic', null);
        this.cancelControl('panic');
        return;
      case 'rearm':
        if (this.enabled) return;
        this.enabled = true;
        this.controlAfter = this.t;
        this.emit('rearm', null);
        return;
      case 'reset_calibration':
        this.neutral = null;
        if (this.capture) this.finishCapture(['calibration_reset']);
        this.emit('calibration_reset', null);
        this.cancelControl('calibration_reset');
        return;
      case 'capture_neutral': {
        const refusal = this.session === null ? 'no_session' : this.capture ? 'capture_in_progress' : null;
        if (refusal) { this.emit('neutral_capture', refusal, { accepted: false, reasons: [refusal] }); return; }
        this.cancelControl('neutral_capture');
        this.capture = { requestedT: this.t, first: null, last: 0, lastChange: 0, longestUnchanged: 0, quats: [] };
      }
    }
  }

  private endSession(reason: string): void {
    this.interrupt(reason, this.t);
    this.emit('session_end', reason, { counters: { ...this.counters } });
    this.leftover = this.lastRaw;
    this.session = this.source = this.neutral = this.last = null;
    this.lastQ = this.lastValidQ = this.lastValid = this.lastFrame = this.lastCallback = this.newestProduced = null;
    this.aged = this.clockLost = false;
    this.lastSkip = -Infinity;
    this.watermark = this.controlAfter = this.quarantineUntil = -Infinity;
    this.tracker.reset();
    this.intervals.length = 0;
    this.counters = zeroCounters();
  }

  // ------------------------------------------------------------------ interruption
  /** The stream cannot be trusted across this moment. */
  private interrupt(reason: string, watermark: number): void {
    if (this.session === null) return;
    this.counters.interruptions++;
    if (this.gesture.state !== 'inactive' || this.capture) this.emit('interruption', reason);
    if (this.capture) this.finishCapture([reason]);
    this.gesture.interrupt(reason);
    this.watermark = Math.max(this.watermark, watermark);
    if (!this.source?.productionIds) this.quarantineUntil = this.t + this.config.freshness.quarantineMs;
    this.lastEvidence = this.lastEvidenceCallback = null;
    this.blind = false;
  }

  /** An operator action, not a stream fault: the evidence chain itself stays intact. */
  private cancelControl(reason: string): void {
    this.gesture.interrupt(reason);
    this.controlAfter = this.t;
  }

  // ------------------------------------------------------------------ neutral capture
  private feedCapture(c: Capture, at: number, q: Quat, kind: EvidenceKind): void {
    const { windowMs, tauStabDeg } = this.config.neutral;
    if (c.first === null) c.first = c.lastChange = at;
    if (at - c.first > windowMs) {
      const q0 = meanSignAligned(c.quats);
      const dev = c.quats.map((x) => angleDeg(x, q0));
      const max = dev.reduce((a, b) => Math.max(a, b), 0);
      this.finishCapture(max > tauStabDeg ? ['dispersion_exceeds_tau_stab'] : [], {
        q0, dispersionMaxDeg: max, dispersionRmsDeg: Math.sqrt(dev.reduce((a, b) => a + b * b, 0) / dev.length),
      });
      return;
    }
    if (kind === 'measured' || kind === 'changed') c.lastChange = at;
    c.longestUnchanged = Math.max(c.longestUnchanged, at - c.lastChange);
    c.last = at;
    c.quats.push(q);
  }

  private finishCapture(reasons: string[], result: { q0: Quat; dispersionMaxDeg: number; dispersionRmsDeg: number } | null = null): void {
    const c = this.capture!;
    this.capture = null;
    const accepted = reasons.length === 0 && result !== null;
    const evidence: NeutralEvidence = this.source?.productionIds ? 'verified'
      : c.longestUnchanged <= this.config.freshness.maxEvidenceGapMs ? 'pose-change' : 'unverified';
    if (accepted) this.neutral = { id: this.nextNeutralId++, q0: result.q0, evidence };
    this.emit('neutral_capture', accepted ? 'accepted' : reasons.join('|'), {
      accepted, reasons, evidence, neutralId: accepted ? this.neutral!.id : null, samples: c.quats.length,
      spanMs: c.first === null ? 0 : c.last - c.first, longestUnchangedMs: c.longestUnchanged, ...result,
    });
  }

  // ------------------------------------------------------------------ gate
  private evidenceCapable(): boolean {
    return (this.source?.productionIds ?? false) || this.config.policy === 'pose-change';
  }

  private evidenceCurrent(now: number): boolean {
    if (this.clockLost || this.tooOld(now) || this.lastEvidenceCallback === null) return false;
    return this.source?.delivery === 'batched' || now - this.lastEvidenceCallback <= this.config.freshness.maxEvidenceGapMs;
  }

  /** Why control is blocked right now; empty means usable. */
  private reasons(now: number): string[] {
    const r: string[] = [];
    if (!this.enabled) r.push('disabled');
    if (this.session === null) return [...r, 'no_session'];
    if (this.hidden) r.push('hidden');
    if (!this.lastValidQ) r.push('no_valid_pose');
    if (this.lastValid === false) r.push('last_sample_invalid');
    if (this.clockLost) r.push('clock_unsynchronised');
    if (!this.evidenceCapable()) r.push('evidence_unverified');
    else if (now < this.quarantineUntil) r.push('quarantine');
    else if (this.tooOld(now)) r.push('stale');
    else if (!this.evidenceCurrent(now)) r.push('no_current_evidence');
    if (this.capture) r.push('neutral_capture');
    else if (!this.neutral) r.push('no_neutral');
    return r;
  }

  private emit(type: EngineEvent['type'], reason: string | null, data: Record<string, unknown> | null = null, g?: GestureEvent): void {
    this.sink({
      id: this.nextEventId++, t: this.t, session: this.session ?? 0, type,
      state: g?.state ?? this.gesture?.state ?? 'inactive', chord: g?.chord ?? null,
      activeChord: g?.activeChord ?? this.gesture?.activeChord ?? null, reason, data,
    });
  }
}
