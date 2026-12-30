/** The W0 diagnostic page: wires sources, engine, view and controls. All decisions about control are in core/. */
import { DEFAULT_CONFIG, TICK_MS, withPolicy } from '../core/config.ts';
import type { EngineEvent, Status, Tracking } from '../core/engine.ts';
import { quantile } from '../core/stats.ts';
import type { Command, EngineInput, EvidencePolicy } from '../core/types.ts';
import { environmentProblems } from '../live/environment.ts';
import { loadSdk } from '../live/load-sdk.ts';
import type { HidLike, SdkRuntime } from '../live/sdk-types.ts';
import { WebSdkSource } from '../live/web-sdk-source.ts';
import { Diagnostic, type Load, type RunInfo } from '../record/diagnostic.ts';
import { exportFiles } from '../record/export.ts';
import { importFiles } from '../record/import.ts';
import { readZip, writeZip } from '../record/zip.ts';
import { buildTrace } from '../replay/trace.ts';
import { HeadScene, type Tone } from './scene.ts';
import { RecordingPlayer, SyntheticSource, type DemoMode } from './sources.ts';

const DEMOS = { 'synthetic-ids': 'ids', 'synthetic-batched': 'batched', synthetic: 'no-ids' } as const satisfies Record<string, DemoMode>;
type Kind = keyof typeof DEMOS | 'web-sdk' | 'recording';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const select = (id: string): HTMLSelectElement => $<HTMLSelectElement>(id);
const button = (id: string): HTMLButtonElement => $<HTMLButtonElement>(id);
const now = (): number => performance.now();
const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const stage = document.querySelector('main')!;
const scene = new HeadScene($<HTMLCanvasElement>('scene'));
const hid = (navigator as { hid?: HidLike }).hid;
const problems = environmentProblems({ isSecureContext, crossOriginIsolated, hasHid: hid !== undefined });

let run = newRun();
let synthetic: SyntheticSource | null = null;
let player: RecordingPlayer | null = null;
let runtime: SdkRuntime | null = null;
let sdkLoading = false;
let exported = false;
let shown = { events: 0, notes: 0 };

const sdk = hid && new WebSdkSource({
  hid, now,
  runtime: loadSdk,
  // The document timeline holds the timestamp of the animation frame being run.
  frameTime: () => { const t = document.timeline.currentTime; return typeof t === 'number' ? t : null; },
  push: (i) => run.push(i), // always the current run: a late callback after "New run" is discarded and counted there
  onReport: (r) => run.report(r),
  onChange: () => controls(),
});

// -------------------------------------------------------------------- runs
function runInfo(): RunInfo {
  return {
    createdUtc: new Date().toISOString(),
    stationary: $<HTMLInputElement>('stationary').checked,
    load: select('load').value as Load,
    environment: { userAgent: navigator.userAgent, crossOriginIsolated, devicePixelRatio, screen: [screen.width, screen.height] },
  };
}
function newRun(config = withPolicy(select('policy').value as EvidencePolicy)): Diagnostic { return new Diagnostic(config, runInfo()); }
const kind = (): Kind => select('source').value as Kind;
const playing = (): boolean => kind() === 'recording';
const active = (): boolean => (synthetic?.running ?? false) || (player?.running ?? false) || (sdk !== undefined && sdk.state !== 'idle');

function say(message: string): void { $('message').textContent = message; }
function fail(what: string, e: unknown): void {
  run.note(now(), `error: ${what}: ${text(e)}`);
  say(`${what}: ${text(e)}`);
}

async function start(): Promise<void> {
  say('');
  if (!run.started) {
    run = newRun();
    synthetic = null;
    shown = { events: 0, notes: 0 };
    $('log').replaceChildren();
  }
  exported = false;
  const source = kind();
  if (source === 'recording') return $<HTMLInputElement>('file').click();
  if (source === 'web-sdk') await sdk?.start(Number(select('rate').value)).catch((e: unknown) => fail('Connect failed', e));
  else (synthetic ??= new SyntheticSource(buildTrace(), DEMOS[source], (i) => run.push(i))).start(now());
  controls();
}

function stopAll(reason: string): void {
  synthetic?.stop(now(), reason);
  player?.stop();
  if (sdk && sdk.state !== 'idle') void sdk.stop(reason);
  controls();
}

function clearRun(): void {
  stopAll('new_run');
  run = newRun();
  synthetic = player = null;
  shown = { events: 0, notes: 0 };
  $('log').replaceChildren();
  say('');
  controls();
}

async function openRecording(file: File): Promise<void> {
  try {
    const rec = importFiles(readZip(new Uint8Array(await file.arrayBuffer())));
    clearRun();
    run = newRun(rec.config);
    player = new RecordingPlayer(rec, (i) => run.push(i));
    player.start(now());
    say(`Playing ${file.name}`);
  } catch (e) {
    fail('Cannot play this file', e);
  }
  controls();
}

function saveRun(): void {
  try {
    const url = URL.createObjectURL(new Blob([writeZip(exportFiles(run))], { type: 'application/zip' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `w0-${run.info.createdUtc.replace(/[:.]/g, '-')}.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    exported = true;
  } catch (e) {
    fail('Export failed', e);
  }
}

// -------------------------------------------------------------------- operator commands
/** A recording replays its own commands; the operator's would change its events. */
function push(i: EngineInput): void { if (!playing()) run.push(i); }
const command = (c: Command): void => push({ type: 'command', t: now(), command: c });

let leavingFullscreen = false;
function toggleFullscreen(): void {
  leavingFullscreen = document.fullscreenElement !== null;
  void (leavingFullscreen ? document.exitFullscreen() : stage.requestFullscreen()).catch((e: unknown) => fail('Fullscreen', e));
}
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement) return;
  // Chromium uses Esc to leave fullscreen and may not pass the key on, so any exit that F did not ask for is a stop.
  if (!leavingFullscreen && !run.engine.status(now()).reasons.includes('disabled')) command('panic');
  leavingFullscreen = false;
});

const KEYS: Readonly<Record<string, () => void>> = {
  KeyN: () => command('capture_neutral'), KeyR: () => command('reset_calibration'), Space: () => command('marker'),
  Escape: () => command('panic'), KeyF: toggleFullscreen,
};
document.addEventListener('keydown', (e) => {
  const f = KEYS[e.code];
  if (!f || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  // Space and letters keep their normal meaning in a form control; Esc always stops.
  if (e.code !== 'Escape' && e.target instanceof Element && e.target.matches('select, input')) return;
  e.preventDefault();
  f();
});

const CLICKS: Readonly<Record<string, () => void>> = {
  start: () => void start(), stop: () => stopAll('operator'), export: saveRun, 'new-run': clearRun,
  neutral: KEYS['KeyN']!, reset: KEYS['KeyR']!, marker: KEYS['Space']!, panic: KEYS['Escape']!, rearm: () => command('rearm'),
  fullscreen: toggleFullscreen,
  freeze: () => synthetic?.freeze(500),
  block: () => { const until = now() + 500; while (now() < until); },
  'load-sdk': () => {
    sdkLoading = true;
    controls();
    void loadSdk().then((r) => { runtime = r; say(''); }, (e: unknown) => fail('SDK', e)).finally(() => { sdkLoading = false; controls(); });
  },
};
for (const [id, f] of Object.entries(CLICKS)) {
  button(id).addEventListener('click', () => { button(id).blur(); f(); }); // blurred, so that Space is the marker again
}
for (const id of ['source', 'policy', 'rate', 'load', 'stationary']) {
  $(id).addEventListener('change', () => { if (id !== 'stationary') $(id).blur(); run = newRun(); scene.setLoad(select('load').value as Load); controls(); });
}
$<HTMLInputElement>('file').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void openRecording(file);
});

// -------------------------------------------------------------------- page life cycle
document.addEventListener('visibilitychange', () => push({ type: 'visibility', t: now(), hidden: document.hidden }));
addEventListener('pagehide', () => stopAll('pagehide'));
addEventListener('beforeunload', (e) => { if (kind() === 'web-sdk' && run.started && !exported) e.preventDefault(); });
addEventListener('error', (e) => run.note(now(), `error: ${e.message}`));
addEventListener('unhandledrejection', (e) => run.note(now(), `error: ${text(e.reason)}`));
// Callbacks stop when the SDK loop or the display stops, and data ages without any callback: a timer has to notice both.
// It is much shorter than the limits (50 and 100 ms), since output can outlive a limit by one interval.
setInterval(() => push({ type: 'tick', t: now() }), TICK_MS);

// -------------------------------------------------------------------- view
const TONES: Readonly<Record<Tracking, Tone>> = { VERIFIED: 'ok', UNVERIFIED: 'warn', STALE: 'bad', NO_VALID_POSE: 'bad', NO_SESSION: 'bad' };
const LABELS: Readonly<Record<Tracking, string>> = {
  VERIFIED: 'VERIFIED', UNVERIFIED: 'UNVERIFIED', STALE: 'STALE', NO_VALID_POSE: 'NO VALID POSE', NO_SESSION: 'NOT CONNECTED',
};
const REASONS: Readonly<Record<string, string>> = {
  disabled: 'output stopped, re-arm to continue', no_session: 'not connected', hidden: 'page hidden', no_valid_pose: 'no valid pose yet',
  last_sample_invalid: 'last pose invalid', evidence_unverified: 'the source gives no proof that a pose is new', quarantine: 'waiting after an interruption',
  stale: 'the newest measurement is over 100 ms old', no_current_evidence: 'no new measurement', neutral_capture: 'capturing neutral, hold still', no_neutral: 'neutral not captured',
};
const f = (v: number | undefined | null, digits = 1): string => (v == null || !Number.isFinite(v) ? '–' : v.toFixed(digits));

function controls(): void {
  const live = kind() === 'web-sdk';
  $<HTMLFieldSetElement>('setup').disabled = run.started || active();
  select('rate').disabled = !live;
  select('policy').disabled = playing();
  button('load-sdk').hidden = !live;
  button('load-sdk').disabled = sdkLoading || runtime !== null;
  button('load-sdk').textContent = runtime ? `SDK ${runtime.version} loaded` : sdkLoading ? 'Loading SDK…' : 'Load SDK';
  button('start').textContent = live ? 'Connect' : playing() ? 'Open recording' : 'Start';
  button('start').disabled = active() || (live && (problems.length > 0 || !runtime));
  button('stop').disabled = !active();
  button('export').disabled = !run.started || playing();
  $('faults').hidden = live || playing();
  button('freeze').disabled = !synthetic?.running;
  for (const id of ['neutral', 'reset', 'marker', 'panic', 'rearm']) button(id).disabled = playing();
  if (live && problems.length) say(problems.join(' '));
  if (live && sdk?.needsReload) say('The SDK could not clean up. Reload the page before connecting again.');
}

function readout(s: Status, t: number): void {
  const info = run.inputs.findLast((r) => r.input.type === 'session_start')?.input;
  const source = info?.type === 'session_start' ? info.source : null;
  const since = (rows: readonly { t: number }[]): number[] => rows.slice(1).map((r, i) => r.t - rows[i]!.t);
  const recentPoses = run.poses.slice(-600).map((p) => ({ t: p.input.t })) // a batch is one delivery
    .filter((p, i, all) => p.t > t - 2000 && (source?.delivery !== 'batched' || p.t !== all[i - 1]?.t));
  const recentFrames = run.frames.slice(-240).filter((r) => r.tFrame > t - 2000).map((r) => ({ t: r.tFrame }));
  const [callback, frame] = [since(recentPoses), since(recentFrames)];
  const changed = run.poses.findLast((p, i) => i > 0 && p.input.q.some((v, k) => v !== run.poses[i - 1]!.input.q[k]));
  const produced = source?.productionIds && run.poses.findLast((p) => p.input.production && p.record?.valid);
  const reports = run.reports.slice(-4000).filter((r) => r.tArrival > t - 1000);
  const neutral = s.neutral && { verified: 'verified', 'pose-change': 'pose kept changing, not verified', unverified: 'UNVERIFIED: the pose did not change' }[s.neutral.evidence];
  const rows: [string, string][] = [
    ['Connection', sdk && kind() === 'web-sdk' ? sdk.state : active() ? 'playing' : 'idle'],
    ['Source', source?.label ?? '–'],
    ['Pose rate', source ? `${source.selectedHz ?? '–'} Hz selected, ${source.requestedHz ?? '–'} Hz requested` : '–'],
    ['Quaternion wxyz', s.quat?.map((v) => f(v, 4)).join('  ') ?? '–'],
    ['Yaw / pitch / roll', s.euler ? `${s.euler.map((v) => f(v)).join('° / ')}° from neutral` : '–'],
    ['Calibration', s.capturing ? 'capturing…' : s.neutral ? `#${s.neutral.id}, ${neutral}` : 'none'],
    ['Gesture', `${s.state}${s.candidate ? ` ${s.candidate}` : ''}${s.progress ? ` ${Math.round(s.progress * 100)}%` : ''}`],
    ['Display', `${f(1000 / quantile(frame, 0.5))} fps`],
    ['Callback interval', `${f(quantile(callback, 0.5))} ms median, ${f(quantile(callback, 0.99))} ms p99`],
    ['Data age', produced ? `${f(t - produced.input.production!.tMs, 0)} ms` : 'unknown'],
    ['Pose last changed', changed ? `${f(t - changed.input.t, 0)} ms ago` : '–'],
    ['HID reports', reports.length ? `${reports.length}/s (transport only)` : 'none'],
    ['Interruptions', String(s.counters.interruptions)],
    ['Discarded', `${s.counters.staleSessionCallbacks} late, ${s.counters.duplicateCallbacks + s.counters.duplicateSamples} duplicate, ${s.counters.oldInputs} old, ${s.counters.invalid} invalid`],
  ];
  $('readout').replaceChildren(...rows.flatMap(([k, v]) => {
    const [dt, dd] = [document.createElement('dt'), document.createElement('dd')];
    dt.textContent = k;
    dd.textContent = v;
    return [dt, dd];
  }));
}

function describe(e: EngineEvent): string {
  return [f(e.t / 1000, 3).padStart(9), e.type, e.chord, e.reason].filter(Boolean).join('  ');
}
function log(): void {
  const lines = [...run.events.slice(shown.events).map((r) => describe(r.event)), ...run.notes.slice(shown.notes).map((r) => `${f(r.t / 1000, 3).padStart(9)}  ${r.text}`)];
  shown = { events: run.events.length, notes: run.notes.length };
  for (const line of lines) {
    const li = document.createElement('li');
    li.textContent = line;
    $('log').prepend(li);
  }
  while ($('log').childElementCount > 200) $('log').lastElementChild!.remove();
}

function badge(s: Status): void {
  const tone = TONES[s.tracking];
  $('tracking').textContent = LABELS[s.tracking];
  $('tracking').dataset['tone'] = tone;
  $('control').textContent = s.control === 'blocked' ? `Control blocked: ${s.reasons.map((r) => REASONS[r] ?? r).join('; ')}`
    : s.control === 'experimental' ? 'Control EXPERIMENTAL: a changing pose is taken as fresh' : 'Control on';
  $('output').textContent = s.active ? `${s.active} held` : s.candidate ? `${s.candidate} …` : '';
}

let lastReadout = 0;
function frame(tFrame: number): void {
  requestAnimationFrame(frame);
  const tStart = now();
  synthetic?.frame(tFrame, tStart);
  if (player?.running) {
    player.frame(tStart);
    if (!player.running) {
      const r = player.result(run.events.map((e) => e.event));
      say(r.identical ? `Replay finished: all ${run.events.length} events reproduced exactly.` : `Replay differs. ${r.firstDifference}`);
      controls();
    }
  }
  const t = player ? player.time(tStart) : tStart;
  const s = run.engine.status(t);
  scene.render(s.quatRel ?? s.quat, TONES[s.tracking], tStart);
  badge(s);
  if (tStart - lastReadout > 100) {
    lastReadout = tStart;
    readout(s, t);
    log();
    controls();
  }
  if (!playing() && active()) run.frame({ tFrame, tStart, workMs: now() - tStart });
}

if (DEFAULT_CONFIG.policy !== select('policy').value) select('policy').value = DEFAULT_CONFIG.policy; // browsers restore form values
controls();
requestAnimationFrame(frame);
