/** Turns a native-rate trace into what a page would see: one snapshot per animation frame, optionally with faults. */
import type { W0Config } from '../core/config.ts';
import { Engine, type EngineEvent } from '../core/engine.ts';
import type { Delivery, EngineInput, SourceInfo } from '../core/types.ts';
import { prng, type Sample, type Trace } from './trace.ts';

export type Schedule = { readonly hz: number } | { readonly variableMs: readonly [number, number] };

export const SCHEDULES: Readonly<Record<string, Schedule>> = {
  30: { hz: 30 }, 60: { hz: 60 }, 90: { hz: 90 }, 120: { hz: 120 }, 144: { hz: 144 }, variable: { variableMs: [1000 / 144, 40] },
};

/**
 * sensor: the glasses stop measuring; frames continue.
 * sdk:    measurements (and HID traffic) continue, but the SDK slot is not updated; frames continue.
 * block:  the main thread is blocked: no frames. The first callbacks afterwards still show queued, older poses.
 */
export interface Fault { readonly kind: 'sensor' | 'sdk' | 'block'; readonly at: number; readonly ms: number }

export interface Commit { readonly chord: string; readonly t: number }

export function frameTimes(s: Schedule, from: number, to: number, seed: number): number[] {
  const rand = prng(seed);
  const out: number[] = [];
  const first = from + rand() * 16;
  if ('hz' in s) for (let k = 0, t = first; t <= to; t = first + (++k * 1000) / s.hz) out.push(t);
  else for (let t = first; t <= to; t += s.variableMs[0] + rand() * (s.variableMs[1] - s.variableMs[0])) out.push(t);
  return out;
}

/** Mean interval of a trace: the `m` that the native gap rule uses. */
export const sampleInterval = ({ samples }: Trace): number => (samples.at(-1)!.tMs - samples[0]!.tMs) / (samples.length - 1);

export const syntheticSource = (trace: Trace, ids: boolean, delivery: Delivery = 'snapshot'): SourceInfo => ({
  kind: 'synthetic', label: delivery === 'batched' ? 'labelled trace, full samples' : 'labelled trace', productionIds: ids, delivery,
  sampleIntervalMs: ids ? sampleInterval(trace) : null, requestedHz: 240, selectedHz: 240,
});

/** Samples that a paused sensor would have made. The ones after the pause are numbered without a hole. */
export const pauseSensor = (trace: Trace, at: number, ms: number): Sample[] =>
  trace.samples.filter((s) => s.tMs < at || s.tMs >= at + ms).map((s, seq) => ({ ...s, seq }));

export function frameInputs(trace: Trace, frames: readonly number[], opts: { ids: boolean; fault?: Fault }): EngineInput[] {
  const { ids, fault } = opts;
  const samples = fault?.kind === 'sensor' ? pauseSensor(trace, fault.at, fault.ms) : trace.samples;
  const end = fault ? fault.at + fault.ms : 0;
  let k = -1;
  /** The newest sample produced by time t. */
  const newest = (t: number): Sample | undefined => {
    while (k + 1 < samples.length && samples[k + 1]!.tMs <= t) k++;
    return samples[k];
  };
  const inputs: EngineInput[] = [{ type: 'session_start', t: frames[0] ?? 0, session: 1, source: syntheticSource(trace, ids) }];
  let captured = false;
  let flushed = 0;
  for (const t of frames) {
    let shown = t;
    if (fault?.kind === 'sdk' && t >= fault.at && t < end) shown = fault.at;
    if (fault?.kind === 'block' && t >= fault.at) {
      if (t < end) continue;
      // The HID queue drains over the first frames after the block, oldest first.
      if (flushed < 2) shown = fault.at + (fault.ms * flushed++) / 2;
    }
    if (!captured && t >= trace.captureAtMs) {
      captured = true;
      inputs.push({ type: 'command', t, command: 'capture_neutral' });
    }
    const s = newest(shown);
    if (s) inputs.push(pose(s, t, ids));
  }
  return inputs;
}

/** Every native sample as its own callback, at its own production time: the port-parity condition. */
export function sampleInputs(trace: Trace): EngineInput[] {
  return frameInputs(trace, trace.samples.map((s) => s.tMs), { ids: true });
}

const pose = (s: Sample, t: number, ids: boolean): EngineInput =>
  ({ type: 'pose', t, tFrame: t, session: 1, q: s.q, sdkEuler: null, production: ids ? { seq: s.seq, tMs: s.tMs } : null });

export function runInputs(inputs: readonly EngineInput[], cfg: W0Config): { events: EngineEvent[]; commits: Commit[]; engine: Engine } {
  const events: EngineEvent[] = [];
  const engine = new Engine(cfg, (e) => events.push(e));
  for (const i of inputs) engine.push(i);
  return { events, engine, commits: events.filter((e) => e.type === 'raw_commit').map((e) => ({ chord: e.chord!, t: e.t })) };
}
