/** summary.json: descriptive numbers per stream session. Callback timing describes delivery, never sensor timing. */
import { angleDeg, conj, meanSignAligned, mul, toRotvecDeg } from '../core/quaternion.ts';
import { quantile } from '../core/stats.ts';
import type { PoseInput, Quat, SourceInfo } from '../core/types.ts';
import { deviceTime } from '../core/evidence.ts';
import { grade, type CriterionId, type Verdict } from './acceptance.ts';
import type { Diagnostic } from './diagnostic.ts';

export interface StationaryMetrics {
  readonly spanS: number;
  readonly rmsJitterDeg: number;
  readonly driftDegPerMin: number;
  readonly driftComponentsDegPerMin: readonly [number, number, number];
  readonly maxExcursionDeg: number;
}

export interface SessionSummary {
  readonly session: number;
  readonly source: SourceInfo;
  readonly endReason: string | null;
  readonly foregroundS: number;
  readonly hiddenPeriods: number;
  readonly display: { readonly fps: number; readonly frames: number; readonly workP95Ms: number };
  readonly callbacks: {
    readonly count: number; readonly duplicates: number; readonly perSecond: number; readonly medianMs: number;
    readonly p95Ms: number; readonly p99Ms: number; readonly maxMs: number; readonly p95Periods: number; readonly p99Periods: number;
  };
  readonly pose: { readonly invalid: number; readonly unchangedFraction: number; readonly longestUnchangedMs: number };
  readonly reports: Readonly<Record<string, { count: number; perSecond: number; medianMs: number; p99Ms: number; maxMs: number }>> | null;
  readonly commits: number;
  readonly interruptions: Readonly<Record<string, number>>;
  readonly neutralAccepted: number;
  readonly stationary: StationaryMetrics | null;
  readonly acceptance: Readonly<Partial<Record<CriterionId, { value: number | null; verdict: Verdict }>>>;
}

export interface Summary {
  readonly evidence: string;
  readonly sessions: readonly SessionSummary[];
  readonly pageErrors: number;
}

const max = (v: readonly number[]): number => v.reduce((a, b) => Math.max(a, b), -Infinity);
const diffs = (t: readonly number[]): number[] => t.slice(1).map((x, i) => x - t[i]!);

/**
 * As docs/quality-and-metrics.md: reference = mean of the first 5 s; v = rotation vector to it in degrees; jitter = RMS
 * of v minus its centred 1 s moving average; drift = length of the least-squares slope of v. Times are device times if
 * the source supplies them, else callback times.
 */
export function stationaryMetrics(rows: readonly { readonly t: number; readonly q: Quat }[]): StationaryMetrics | null {
  const t0 = rows[0]?.t ?? 0;
  const span = (rows.at(-1)?.t ?? 0) - t0;
  if (span < 10_000) return null;
  const ref = meanSignAligned(rows.filter((r) => r.t - t0 <= 5000).map((r) => r.q));
  const t = rows.map((r) => r.t - t0);
  const v = rows.map((r) => toRotvecDeg(mul(conj(ref), r.q)));
  const n = rows.length;
  let sq = 0;
  let [lo, hi] = [0, 0];
  const sum = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    while (hi < n && t[hi]! <= t[i]! + 500) { for (let k = 0; k < 3; k++) sum[k]! += v[hi]![k]!; hi++; }
    while (t[lo]! < t[i]! - 500) { for (let k = 0; k < 3; k++) sum[k]! -= v[lo]![k]!; lo++; }
    for (let k = 0; k < 3; k++) sq += (v[i]![k]! - sum[k]! / (hi - lo)) ** 2;
  }
  const mt = t.reduce((a, b) => a + b, 0) / n;
  const stt = t.reduce((a, b) => a + (b - mt) ** 2, 0);
  const slope = (k: number): number => (t.reduce((a, b, i) => a + (b - mt) * v[i]![k]!, 0) / stt) * 60_000;
  const drift = [slope(0), slope(1), slope(2)] as const;
  return {
    spanS: span / 1000, rmsJitterDeg: Math.sqrt(sq / n), driftDegPerMin: Math.hypot(...drift), driftComponentsDegPerMin: drift,
    maxExcursionDeg: rows.reduce((a, r) => Math.max(a, angleDeg(ref, r.q)), 0),
  };
}

export function summarise(d: Diagnostic): Summary {
  const starts = d.inputs.flatMap(({ input: i }) => (i.type === 'session_start' ? [i] : []));
  const lastT = Math.max(d.poses.at(-1)?.input.t ?? 0, d.inputs.at(-1)?.input.t ?? 0);
  const sessions = starts.map((s, i): SessionSummary => {
    const ends = d.inputs.flatMap(({ input: e }) => (e.type === 'session_end' && e.session === s.session ? [e] : []));
    const from = s.t;
    const to = Math.min(ends[0]?.t ?? lastT, starts[i + 1]?.t ?? Infinity);
    const within = (t: number): boolean => t >= from && t <= to;

    const edges = d.inputs.flatMap(({ input: e }) => (e.type === 'visibility' && within(e.t) ? [e] : []));
    // An interval that contains a visibility change says nothing about foreground cadence.
    const foreground = (times: readonly number[]): number[] =>
      times.slice(1).flatMap((t, k) => (edges.some((e) => e.t >= times[k]! && e.t <= t) ? [] : [t - times[k]!]));

    const frames = d.frames.filter((f) => within(f.tFrame));
    const frameMs = foreground(frames.map((f) => f.tFrame));
    const period = quantile(frameMs, 0.5);
    const poses = d.poses.filter((p) => p.input.session === s.session && within(p.input.t));
    const accepted = poses.filter((p) => p.record !== null);
    // One batch is one delivery. For a snapshot source two callbacks at one time are two callbacks.
    const batched = s.source.delivery === 'batched';
    const callbackMs = foreground(accepted.map((p) => p.input.t).filter((t, k, all) => !batched || t !== all[k - 1]));
    const foregroundMs = callbackMs.reduce((a, b) => a + b, 0);
    const perSecond = (callbackMs.length / foregroundMs) * 1000;

    let [unchanged, run, longest] = [0, 0, 0];
    accepted.forEach((p, k) => {
      const prev = accepted[k - 1];
      if (!prev) return;
      const same = p.input.q.every((x, j) => Object.is(x, prev.input.q[j]));
      if (same) unchanged++;
      run = same ? run + measuredAt(p.input) - measuredAt(prev.input) : 0;
      longest = Math.max(longest, run);
    });

    const events = d.events.filter((e) => e.event.session === s.session).map((e) => e.event);
    const interruptions: Record<string, number> = {};
    for (const e of events) if (e.type === 'interruption') interruptions[e.reason!] = (interruptions[e.reason!] ?? 0) + 1;

    const reportRows = d.reports.filter((r) => r.session === s.session);
    const reports = Object.fromEntries([...new Set(reportRows.map((r) => r.role))].map((role) => {
      const t = reportRows.filter((r) => r.role === role).map((r) => r.tArrival);
      const ms = diffs(t);
      return [role, { count: t.length, perSecond: (ms.length / (t.at(-1)! - t[0]!)) * 1000, medianMs: quantile(ms, 0.5), p99Ms: quantile(ms, 0.99), maxMs: max(ms) }];
    }));

    const stationary = d.info.stationary ? stationaryMetrics(accepted.flatMap((p) => (p.record!.valid && p.record!.evidenceKind !== 'repeat' ? [{ t: measuredAt(p.input), q: p.input.q }] : []))) : null;
    const [p95, p99] = [quantile(callbackMs, 0.95), quantile(callbackMs, 0.99)];
    const fps = 1000 / period;
    const still = { rmsJitterDeg: stationary?.rmsJitterDeg ?? null, driftDegPerMin: stationary?.driftDegPerMin ?? null };
    // Only the glasses can meet or miss a criterion. A simulation cannot. The adapter has no callback per display frame.
    const measured: Partial<Record<CriterionId, number | null>> = s.source.physical ? still : s.source.kind !== 'web-sdk' ? {} : {
      ...(Math.abs(fps - 60) < 3 ? { callbacks60: perSecond } : Math.abs(fps - 120) < 6 ? { callbacks120: perSecond } : {}),
      intervalP95: p95 / period, intervalP99: p99 / period, ...still,
    };
    return {
      session: s.session, source: s.source, endReason: ends[0]?.reason ?? null, foregroundS: foregroundMs / 1000,
      hiddenPeriods: edges.filter((e) => e.hidden).length,
      display: { fps, frames: frames.length, workP95Ms: quantile(frames.map((f) => f.workMs), 0.95) },
      callbacks: {
        count: accepted.length, duplicates: batched ? accepted.filter((p) => p.record!.evidenceKind === 'repeat').length : countDuplicates(poses), perSecond, medianMs: quantile(callbackMs, 0.5),
        p95Ms: p95, p99Ms: p99, maxMs: max(callbackMs), p95Periods: p95 / period, p99Periods: p99 / period,
      },
      pose: {
        invalid: accepted.filter((p) => !p.record!.valid).length,
        unchangedFraction: unchanged / Math.max(1, accepted.length - 1), longestUnchangedMs: longest,
      },
      reports: reportRows.length ? reports : null,
      commits: events.filter((e) => e.type === 'raw_commit').length,
      interruptions,
      neutralAccepted: events.filter((e) => e.type === 'neutral_capture' && e.data?.['accepted'] === true).length,
      stationary,
      acceptance: Object.fromEntries(Object.entries(measured).map(([k, value]) => [k, { value, verdict: grade(k as CriterionId, value) }])),
    };
  });
  const kinds = new Set(starts.map((s) => s.source.kind));
  return {
    evidence: kinds.has('web-sdk') ? 'physical: callback delivery only; sensor freshness is unverified'
      : starts.some((s) => s.source.physical) ? 'physical: timestamped samples through the native adapter; a delay that all samples share, and the display path, are not covered'
      : 'simulation: says nothing about the glasses, the SDK or the display path',
    sessions,
    pageErrors: d.notes.filter((n) => n.text.startsWith('error')).length,
  };
}

const measuredAt = (i: PoseInput): number => (i.production ? deviceTime(i.production) : i.t);

/** Snapshot sources: two callbacks of one session in one animation frame: a second SDK loop. */
const countDuplicates = (poses: Diagnostic['poses']): number =>
  poses.filter((p, i) => i > 0 && p.input.tFrame !== null && p.input.tFrame === poses[i - 1]!.input.tFrame).length;
