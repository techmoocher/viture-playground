/** Reads an export back and re-runs the engine on its inputs. Identical inputs must give identical logical events. */
import type { W0Config } from '../core/config.ts';
import { Engine, type EngineEvent } from '../core/engine.ts';
import type { EngineInput, Quat } from '../core/types.ts';
import { FORMAT, POSE_COLUMNS, type Files } from './export.ts';

export interface Recording {
  readonly config: W0Config;
  readonly inputs: readonly EngineInput[];
  readonly events: readonly EngineEvent[];
  readonly truncated: Readonly<Record<string, number>>;
}

export function importFiles(files: Files): Recording {
  const need = (name: string): string => {
    const f = files[name];
    if (f === undefined) throw new Error(`${name} is missing`);
    return f;
  };
  const session = JSON.parse(need('session.json')) as { format?: unknown; config: W0Config; truncated: Record<string, number> };
  if (session.format !== FORMAT) throw new Error(`unsupported recording format: ${String(session.format)}`);

  const rows: { n: number; input: EngineInput }[] = [];
  const events: EngineEvent[] = [];
  for (const line of need('events.jsonl').split('\n')) {
    if (!line) continue;
    const r = JSON.parse(line) as { kind: string; n: number; input: EngineInput; event: EngineEvent };
    if (r.kind === 'input') rows.push(r);
    else if (r.kind === 'event') events.push(r.event);
  }
  const [header, ...lines] = need('poses.csv').trimEnd().split('\n');
  if (header !== POSE_COLUMNS.join(',')) throw new Error('poses.csv has unexpected columns');
  for (const line of lines) {
    const c = line.split(',');
    const v = (i: number): number => Number(c[i]);
    rows.push({
      n: v(0),
      input: {
        type: 'pose', session: v(1), t: v(2), tFrame: c[3] === '' ? null : v(3), q: [v(4), v(5), v(6), v(7)] satisfies Quat,
        sdkEuler: c[8] === '' ? null : [v(8), v(9), v(10)], production: c[11] === '' ? null : { seq: v(11), tMs: v(12), ...(c[13] === '' ? {} : { deviceMs: v(13) }) },
      },
    });
  }
  rows.sort((a, b) => a.n - b.n);
  return { config: session.config, inputs: rows.map((r) => r.input), events, truncated: session.truncated };
}

export interface ReplayResult { readonly identical: boolean; readonly events: readonly EngineEvent[]; readonly firstDifference: string | null }

export function replay(r: Recording): ReplayResult {
  if (Object.keys(r.truncated).some((k) => k !== 'frames' && k !== 'reports' && k !== 'notes')) {
    throw new Error('the recording is truncated: its events cannot be reproduced');
  }
  const events: EngineEvent[] = [];
  const engine = new Engine(r.config, (e) => events.push(e));
  for (const i of r.inputs) engine.push(i);
  return { events, ...compareEvents(r.events, events) };
}

export function compareEvents(recorded: readonly EngineEvent[], again: readonly EngineEvent[]): { identical: boolean; firstDifference: string | null } {
  for (let i = 0; i < Math.max(recorded.length, again.length); i++) {
    const [a, b] = [JSON.stringify(recorded[i]), JSON.stringify(again[i])];
    if (a !== b) return { identical: false, firstDifference: `event ${i + 1}: recorded ${a}, replayed ${b}` };
  }
  return { identical: true, firstDifference: null };
}
