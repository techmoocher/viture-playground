/**
 * What an exported run through the native adapter shows: delivery, delay, duplicate timestamps, and what each duplicate policy
 * would have done with exactly this stream. Needs the native arrival times (`headmusic bridge --diagnostics`).
 */
import type { W0Config } from '../core/config.ts';
import { Engine, type EngineEvent } from '../core/engine.ts';
import { deviceTime } from '../core/evidence.ts';
import { angleDeg } from '../core/quaternion.ts';
import type { EngineInput, PoseInput, SourceInfo } from '../core/types.ts';
import type { Recording } from './import.ts';

type Policy = W0Config['duplicateTimestamp'];

/** From the SDK callback to the page's handler, for each pose, as the page can bound it: too long by at most the clock uncertainty. */
export function arrivalDelays(inputs: readonly EngineInput[]): { t: number; ms: number }[] {
  return inputs.flatMap((i) => (i.type === 'pose' && i.native
    ? [{ t: i.t, ms: i.t - i.production!.tMs - Number(i.native.arrivalNs - i.native.producedNs) / 1e6 }] : []));
}

export interface DuplicateRecord {
  readonly session: number;
  readonly seq: number;
  /** Arrival after the sample whose timestamp it repeats. */
  readonly lagMs: number;
  readonly stepDeg: number;
  /** "skip-isolated" would pass over it. */
  readonly isolated: boolean;
}

export interface PolicyResult {
  /** Sounding chords that an invalid sample silenced, with the commands of this run. */
  readonly forcedReleases: number;
  /** Neutral captures started every second of the run, and how many an invalid sample ended. */
  readonly calibrations: number;
  readonly calibrationsRejected: number;
}

export interface AdapterRun {
  readonly samples: number;
  readonly seconds: number;
  /** Holes in the sample numbers within a session. */
  readonly missing: number;
  readonly duplicates: readonly DuplicateRecord[];
  readonly policies: Readonly<Record<Policy, PolicyResult>>;
}

export function analyseAdapterRun(rec: Recording): AdapterRun {
  const poses = rec.inputs.filter((i): i is PoseInput => i.type === 'pose' && i.production !== null);
  if (!poses.length || !poses.every((p) => p.native)) throw new Error('no native arrival times: the adapter must run with --diagnostics');
  const skipped = new Set(replayWith(rec, 'skip-isolated').flatMap((e) => (e.type === 'duplicate_skipped' ? [`${e.session} ${String(e.data!['seq'])}`] : [])));
  const duplicates: DuplicateRecord[] = [];
  let [missing, ms] = [0, 0];
  poses.forEach((p, k) => {
    const prev = poses[k - 1];
    if (prev?.session !== p.session) return;
    missing += Math.max(0, p.production!.seq - prev.production!.seq - 1);
    ms += deviceTime(p.production!) - deviceTime(prev.production!);
    if (p.production!.seq === prev.production!.seq || deviceTime(p.production!) !== deviceTime(prev.production!)) return;
    duplicates.push({
      session: p.session, seq: p.production!.seq, lagMs: Number(p.native!.arrivalNs - prev.native!.arrivalNs) / 1e6,
      stepDeg: angleDeg(prev.q, p.q), isolated: skipped.has(`${p.session} ${p.production!.seq}`),
    });
  });
  return { samples: poses.length, seconds: ms / 1000, missing, duplicates, policies: { reset: judge(rec, 'reset'), 'skip-isolated': judge(rec, 'skip-isolated') } };
}

function replayWith(rec: Recording, duplicateTimestamp: Policy): EngineEvent[] {
  const events: EngineEvent[] = [];
  const engine = new Engine({ ...rec.config, duplicateTimestamp }, (e) => events.push(e));
  for (const i of rec.inputs) engine.push(i);
  return events;
}

function judge(rec: Recording, policy: Policy): PolicyResult {
  const forcedReleases = replayWith(rec, policy).filter((e) => e.type === 'output_release' && e.reason === 'last_sample_invalid').length;
  const config = { ...rec.config, duplicateTimestamp: policy };
  let [calibrations, calibrationsRejected] = [0, 0];
  for (const start of rec.inputs) {
    if (start.type !== 'session_start') continue;
    const poses = rec.inputs.filter((i): i is PoseInput => i.type === 'pose' && i.production !== null && i.session === start.session);
    const last = poses.length ? deviceTime(poses.at(-1)!.production!) : 0;
    for (let k = 0, next = 0; k < poses.length - 1; k++) {
      if (poses[k]!.t < next) continue;
      next = poses[k]!.t + 1000;
      if (last - deviceTime(poses[k + 1]!.production!) <= config.neutral.windowMs) break; // the session ends before this window does
      calibrations++;
      if (capture(config, start.source, poses, k) === 'last_sample_invalid') calibrationsRejected++;
    }
  }
  return { forcedReleases, calibrations, calibrationsRejected };
}

/** The result of a neutral capture that is requested right after pose `k`. */
function capture(config: W0Config, source: SourceInfo, poses: readonly PoseInput[], k: number): string | null {
  let result: string | null = null;
  const engine = new Engine(config, (e) => { if (e.type === 'neutral_capture') result = e.reason; });
  engine.push({ type: 'session_start', t: poses[k]!.t, session: poses[k]!.session, source });
  engine.push(poses[k]!);
  engine.push({ type: 'command', t: poses[k]!.t, command: 'capture_neutral' });
  for (let i = k + 1; i < poses.length && result === null; i++) engine.push(poses[i]!);
  return result;
}
