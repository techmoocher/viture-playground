/** The export of a run (docs/w0-report.md describes the files). Text only; the caller zips and saves it locally. */
import type { Diagnostic } from './diagnostic.ts';
import { summarise } from './summary.ts';

export const FORMAT = 'headmusic-w0-web/3';
export type Files = Record<string, string>;

export const POSE_COLUMNS = [
  'n', 'session', 't_callback_ms', 't_frame_ms', 'qw', 'qx', 'qy', 'qz', 'sdk_roll_deg', 'sdk_pitch_deg', 'sdk_yaw_deg',
  'production_seq', 'production_ms', 'device_ms', // inputs, enough to replay
  'native_arrival_ns', 'native_produced_ns', // diagnostics of the native adapter, on its host clock
  'valid', 'flags', 'evidence_kind', 'authorised', 'neutral_id',
  'rel_qw', 'rel_qx', 'rel_qy', 'rel_qz', 'rel_yaw_deg', 'rel_pitch_deg', 'rel_roll_deg', // derived
] as const;

/** Shortest text that parses back to the same double; String(-0) would lose the sign. */
const num = (v: number | null | undefined): string => (v == null ? '' : Object.is(v, -0) ? '-0' : String(v));
const nums = (v: readonly number[] | null | undefined, n: number): string[] => Array.from({ length: n }, (_, i) => num(v?.[i]));
const csv = (header: readonly string[], rows: readonly (readonly string[])[]): string =>
  `${header.join(',')}\n${rows.map((r) => `${r.join(',')}\n`).join('')}`;

export function exportFiles(d: Diagnostic): Files {
  const files: Files = {
    'poses.csv': csv(POSE_COLUMNS, d.poses.map(({ n, input: i, record: r }) => [
      num(n), num(i.session), num(i.t), num(i.tFrame), ...nums(i.q, 4), ...nums(i.sdkEuler, 3), num(i.production?.seq), num(i.production?.tMs), num(i.production?.deviceMs),
      String(i.native?.arrivalNs ?? ''), String(i.native?.producedNs ?? ''),
      ...(r ? [r.valid ? '1' : '0', r.flags.join('|'), r.evidenceKind, r.authorised ? '1' : '0', num(r.neutralId)] : ['', 'discarded', '', '', '']),
      ...nums(r?.quatRel, 4), ...nums(r?.euler, 3),
    ])),
    'frames.csv': csv(['t_frame_ms', 't_start_ms', 'work_ms'], d.frames.map((f) => [num(f.tFrame), num(f.tStart), num(f.workMs)])),
    'events.jsonl': [
      ...d.inputs.map((r) => ({ kind: 'input', ...r })), ...d.events.map((r) => ({ kind: 'event', ...r })), ...d.notes.map((r) => ({ kind: 'note', ...r })),
    ].sort((a, b) => a.n - b.n).map((r) => `${JSON.stringify(r)}\n`).join(''),
    'session.json': `${JSON.stringify(sessionJson(d), null, 2)}\n`,
    'summary.json': `${JSON.stringify(summarise(d), null, 2)}\n`,
  };
  if (d.reports.length) {
    files['reports.csv'] = csv(['session', 't_arrival_ms', 't_event_ms', 'role', 'report_id', 'byte_length'], d.reports.map((r) =>
      [num(r.session), num(r.tArrival), num(r.tEvent), r.role, num(r.reportId), num(r.byteLength)]));
  }
  return files;
}

function sessionJson(d: Diagnostic): object {
  const starts = d.inputs.flatMap(({ input: i }) => (i.type === 'session_start' ? [i] : []));
  const live = starts.some((s) => s.source.kind === 'web-sdk');
  const ids = starts.some((s) => s.source.productionIds);
  const adapter = starts.some((s) => s.source.kind === 'native-adapter');
  const native = d.poses.some((p) => p.input.native);
  const missing: Record<string, string> = {
    device_identifiers: 'left out on purpose: no serial number, hash or HID path is read',
    physical_latency: 'not measurable in the browser: no production time and no photon time',
  };
  if (!ids) missing['production_time'] = 'none supplied: Web SDK 2.4.2 documents no sequence number or timestamp for a pose';
  if (adapter && !native) missing['native_arrival'] = 'the adapter was started without --diagnostics';
  if (!d.reports.length) missing['reports.csv'] = live ? 'no HID input report was observed' : adapter ? 'the native adapter reads no HID reports' : 'no HID device: the source is synthetic or a recording';
  if (!d.frames.length) missing['frames.csv rows'] = 'no animation frame was recorded';
  if (!d.info.stationary) missing['stationary metrics'] = 'the run was not declared stationary';
  return {
    format: FORMAT, ...d.info, config: d.config,
    sessions: starts.map((s) => ({
      session: s.session, t_start_ms: s.t, source: s.source,
      ...d.inputs.flatMap(({ input: e }) => (e.type === 'session_end' && e.session === s.session ? [{ t_end_ms: e.t, end_reason: e.reason }] : []))[0],
    })),
    clocks: {
      timeline: 'performance.now() of the page: milliseconds since it loaded, monotonic',
      poses_t: 't_callback_ms is when the page received the pose. It proves delivery only, never when the pose was measured',
      poses_t_frame: 't_frame_ms is the requestAnimationFrame timestamp that the callback ran in',
      production: ids ? 'production_ms comes from the source, on the page timeline; device_ms is the device clock, if the source maps it' : 'absent',
      reports: 't_event_ms is Event.timeStamp, t_arrival_ms is performance.now() in the listener. Transport activity only: no pairing with poses',
      ...(adapter ? { adapter: 'production_ms is the adapter\'s estimate (device time + least delay seen) at the early end of the proven clock range: the data may be up to 5 ms younger. A delay that all samples share cannot be seen' } : {}),
      ...(native ? { native: 'native_arrival_ns (SDK callback) and native_produced_ns are exact times of the adapter\'s host clock. Arrival on the page timeline = production_ms + (native_arrival_ns - native_produced_ns) / 1e6, with the same uncertainty as production_ms' } : {}),
      events: 't is the time of the input that caused the event',
    },
    counts: { poses: d.poses.length, frames: d.frames.length, reports: d.reports.length, events: d.events.length },
    truncated: d.truncated,
    missing,
  };
}
