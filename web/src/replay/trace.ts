/**
 * Labelled synthetic trace at the native sample rate. SYNTHETIC: it exercises the logic; it is not evidence about
 * people or about the device. Rate, timestamp resolution and the w >= 0 sign rule follow the G0 bench report.
 */
import { fromZyx, neg } from '../core/quaternion.ts';
import type { Quat } from '../core/types.ts';

export const CATEGORIES = ['fast', 'medium', 'slow', 'boundary', 'tilted', 'hold', 'brief'] as const;
export type Category = (typeof CATEGORIES)[number];
export type Chord = 'C' | 'G' | 'Am' | 'F';

export interface Sample {
  readonly seq: number;
  readonly tMs: number;
  readonly q: Quat;
  /** How much later than its timestamp says the sample was handed over (duplicates only). */
  readonly lagMs?: number;
}

/** One labelled selection: the head leaves at tStart, rests on `target` from tHold, and leaves again at tEnd. */
export interface Selection {
  readonly index: number;
  readonly target: Chord;
  readonly category: Category;
  readonly tStart: number;
  readonly tHold: number;
  readonly tEnd: number;
}

export interface Trace {
  readonly samples: readonly Sample[];
  readonly selections: readonly Selection[];
  readonly captureAtMs: number;
}

const RATE_HZ = 202.483; // G0 R2, 240 Hz requested
const T0 = 1000;
/** Heading at neutral. Near 180 deg, w is near 0, so head turns make the SDK-style sign jump, as in G0. */
const BASE_YAW = 175;
const CENTRE: Record<Chord, number> = { C: 31, G: 12, Am: -12, F: -31 };
/** Just inside the edge shared with the neighbouring key; the oscillation crosses the edge within the hysteresis. */
const NEAR_EDGE: Record<Chord, number> = { C: 18.6, G: 17.4, Am: -17.4, F: -18.6 };

export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Segment { t0: number; t1: number; from: Pose; to: Pose; wobbleDeg: number }
interface Pose { yaw: number; pitch: number; roll: number }

export function buildTrace(seed = 1, perCategory = 35): Trace {
  const rand = prng(seed);
  const between = (a: number, b: number): number => a + (b - a) * rand();
  const chords = Object.keys(CENTRE) as Chord[];

  const segments: Segment[] = [];
  const selections: Selection[] = [];
  const rest: Pose = { yaw: 0, pitch: 0, roll: 0 };
  let t = T0;
  let pose = rest;
  const go = (to: Pose, ms: number, wobbleDeg = 0): void => {
    segments.push({ t0: t, t1: t + ms, from: pose, to, wobbleDeg });
    t += ms;
    pose = to;
  };
  go(rest, 4000); // neutral capture happens in here

  const order = shuffle(CATEGORIES.flatMap((c) => Array<Category>(perCategory).fill(c)), rand);
  let previous: Chord | null = null;
  order.forEach((category, index) => {
    const options = chords.filter((c) => c !== previous);
    const target = options[Math.floor(rand() * options.length)]!;
    previous = target;
    const tilted = category === 'tilted';
    const to: Pose = {
      yaw: category === 'boundary' ? NEAR_EDGE[target] : CENTRE[target] + between(-2, 2),
      pitch: tilted ? between(-15, 15) : 0,
      roll: tilted ? between(-10, 10) : 0,
    };
    const speed = { fast: [60, 240], medium: [25, 60], slow: [8, 25], boundary: [60, 120], tilted: [40, 120], hold: [40, 120], brief: [60, 240] }[category];
    const holdMs = { fast: [400, 800], medium: [400, 800], slow: [400, 800], boundary: [1000, 2000], tilted: [400, 800], hold: [2000, 3000], brief: [110, 160] }[category];
    const tStart = t;
    go(to, (1000 * Math.abs(to.yaw - pose.yaw)) / between(speed[0]!, speed[1]!));
    const tHold = t;
    go(to, between(holdMs[0]!, holdMs[1]!), category === 'boundary' ? 1.2 : 0.15);
    selections.push({ index, target, category, tStart, tHold, tEnd: t });
  });
  go(pose, 500);

  const samples: Sample[] = [];
  let k = 0;
  for (let seq = 0; ; seq++) {
    const at = T0 + (seq * 1000) / RATE_HZ;
    if (at > t) break;
    while (k < segments.length - 1 && at >= segments[k]!.t1) k++;
    samples.push({ seq, tMs: Math.floor(at), q: sdkQuat(poseAt(segments[k]!, at), at) });
  }
  return { samples, selections, captureAtMs: T0 + 500 };
}

function poseAt(s: Segment, t: number): Pose {
  const u = Math.min(1, (t - s.t0) / (s.t1 - s.t0));
  const mix = (a: number, b: number): number => a + (b - a) * u;
  const wobble = s.wobbleDeg * Math.sin((2 * Math.PI * 1.5 * (t - s.t0)) / 1000);
  return { yaw: mix(s.from.yaw, s.to.yaw) + wobble, pitch: mix(s.from.pitch, s.to.pitch), roll: mix(s.from.roll, s.to.roll) };
}

/** Adds the slow, correlated wander G0 measured (order 0.003 deg), then the SDK's w >= 0 rule and float32. */
function sdkQuat(p: Pose, t: number): Quat {
  const wander = 0.002 * Math.sin(t / 170) + 0.0015 * Math.sin(t / 61);
  const q = fromZyx(BASE_YAW + p.yaw + wander, p.pitch, p.roll);
  const [w, x, y, z] = q[0] >= 0 ? q : neg(q);
  return [Math.fround(w), Math.fround(x), Math.fround(y), Math.fround(z)];
}

function shuffle<T>(xs: T[], rand: () => number): T[] {
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [xs[i], xs[j]] = [xs[j]!, xs[i]!];
  }
  return xs;
}
