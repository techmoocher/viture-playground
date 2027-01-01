/** Reads an export back and re-runs the engine on its inputs. The same inputs must give the same logical events. */
import type { W0Config } from '../core/config.ts';
import { Engine, type EngineEvent } from '../core/engine.ts';
import type { EngineInput, Quat } from '../core/types.ts';
import { FORMAT, POSE_COLUMNS, type Files } from './export.ts';

export interface Recording {
  readonly config: W0Config;
  readonly inputs: readonly EngineInput[];
  readonly events: readonly EngineEvent[];
  /** The input that caused each event, by its recorded index; null if that input was not stored. */
  readonly causes: readonly (EngineInput | null)[];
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
  const events: { n: number; event: EngineEvent }[] = [];
  for (const line of need('events.jsonl').split('\n')) {
    if (!line) continue;
    const r = JSON.parse(line) as { kind: string; n: number; input: EngineInput; event: EngineEvent };
    if (r.kind === 'input') rows.push(r);
    else if (r.kind === 'event') events.push(r);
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
        ...(c[14] ? { native: { arrivalNs: BigInt(c[14]), producedNs: BigInt(c[15]!) } } : {}),
      },
    });
  }
  rows.sort((a, b) => a.n - b.n);
  const byIndex = new Map(rows.map((r) => [r.n, r.input]));
  return {
    config: session.config, inputs: rows.map((r) => r.input), events: events.map((r) => r.event),
    causes: events.map((r) => byIndex.get(r.n) ?? null), truncated: session.truncated,
  };
}

export interface Comparison {
  /** The same events in the same order, with the same times, chords, reasons and verdicts. */
  readonly identical: boolean;
  /** How many of them hold a derived number that differs in rounding: recorded by another browser version. */
  readonly rounded: number;
  readonly firstDifference: string | null;
}
export interface ReplayResult extends Comparison { readonly events: readonly EngineEvent[] }

export function replay(r: Recording): ReplayResult {
  if (Object.keys(r.truncated).some((k) => k !== 'frames' && k !== 'reports' && k !== 'notes')) {
    throw new Error('the recording is truncated: its events cannot be reproduced');
  }
  const events: EngineEvent[] = [];
  const engine = new Engine(r.config, (e) => events.push(e));
  for (const i of r.inputs) engine.push(i);
  return { events, ...compareEvents(r.events, events) };
}

export function compareEvents(recorded: readonly EngineEvent[], again: readonly EngineEvent[]): Comparison {
  let rounded = 0;
  for (let i = 0; i < Math.max(recorded.length, again.length); i++) {
    const [a, b] = [JSON.stringify(recorded[i]), JSON.stringify(again[i])];
    if (a === b) continue;
    if (a === undefined || b === undefined || !sameButRounding(JSON.parse(a) as EngineEvent, JSON.parse(b) as EngineEvent)) {
      return { identical: false, rounded, firstDifference: `event ${i + 1}: recorded ${a}, replayed ${b}` };
    }
    rounded++;
  }
  return { identical: true, rounded, firstDifference: null };
}

/**
 * JavaScript leaves the last digits of atan2, asin, sin and cos to the browser, and versions differ (seen: Chromium 142 and 159).
 * Only numbers in `data` are derived that way. Everything else, and every count and text in `data`, must be equal.
 */
function sameButRounding({ data: a, ...restA }: EngineEvent, { data: b, ...restB }: EngineEvent): boolean {
  return JSON.stringify(restA) === JSON.stringify(restB) && close(a, b);
}
function close(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return a === b || Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a), Math.abs(b));
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a === b;
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  const keys = Object.keys(x);
  return Array.isArray(a) === Array.isArray(b) && keys.length === Object.keys(y).length && keys.every((k) => k in y && close(x[k], y[k]));
}
