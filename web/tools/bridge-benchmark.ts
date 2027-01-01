/**
 * Controlled runs of the native adapter over a real WebSocket, without glasses. Conditions:
 * - node:    the page's source, engine and recorder in Node, which shares the adapter's clock, so that delays are exact;
 * - visible: the built page in headless Chromium with its diagnostic panel;
 * - hidden:  the same with the panel hidden (key D). Nothing else differs: the 3D view keeps its size.
 * All play the same trace file, with duplicate timestamps at the G0 rate. One run at a time, each in processes of its own with a
 * fresh adapter and browser profile. The default order is mirrored, so that a slow change of the computer hits both alike.
 *
 * `npm run benchmark -- [minutes] [output.json] [condition...]`. Needs Linux, `npm run build`, Python with websockets, and Chromium.
 */
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { arrivalDelays } from '../src/record/adapter-run.ts';
import { decidingPoses } from '../src/record/attribution.ts';
import { importFiles, replay } from '../src/record/import.ts';
import { readZip } from '../src/record/zip.ts';
import { DUPLICATE_SCENARIOS, withDuplicates } from '../src/replay/duplicates.ts';
import { buildTrace } from '../src/replay/trace.ts';
import { delayReport, playThrough, PYTHON, spread, startAdapter } from './bridge-client.ts';
import { traceBytes } from './evaluate.ts';

const CHROMIUM = process.env['CHROMIUM'] ?? '/usr/bin/chromium';
const FLAGS = (process.env['CHROMIUM_FLAGS'] ?? '--use-angle=gl-egl --ignore-gpu-blocklist').split(' ');
const PAGE = 'http://localhost:4173';
const DEFAULT_ORDER = ['node', 'visible', 'hidden', 'hidden', 'visible', 'node'] as const;
type Condition = (typeof DEFAULT_ORDER)[number];
const PAUSE_MS = 10_000; // between two runs
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// -------------------------------------------------------------------- resources, from /proc
interface Usage { cpuPct: number; /** Of the whole computer, 100 % = one core. */ computerCpuPct: number; memoryStartMb: number; memoryEndMb: number; memoryMaxMb: number }
function tree(root: number): number[] {
  const parent = new Map<number, number>();
  for (const d of readdirSync('/proc')) if (/^\d+$/.test(d)) { const s = stat(Number(d)); if (s) parent.set(Number(d), Number(s[1])); }
  const out = [root];
  for (const p of out) for (const [c, pp] of parent) if (pp === p) out.push(c);
  return out;
}
/** Fields from "state" on, after the process name. */
function stat(pid: number): string[] | null {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' '); } catch { return null; }
}
/** Proportional memory: pages shared by several processes count once in total. */
function pss(pid: number): number {
  try { return Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? 0) / 1024; } catch { return 0; }
}
/** Busy CPU seconds of the whole computer since it started. */
function busy(): number {
  const [user, nice, system, , , irq, softirq, steal] = readFileSync('/proc/stat', 'utf8').split('\n')[0]!.trim().split(/\s+/).slice(1).map(Number);
  return (user! + nice! + system! + irq! + softirq! + steal!) / 100;
}
/** CPU (100 % = one core) and memory of a process and its children, sampled every 5 s. */
function monitor(root: number): () => Usage {
  const cpu = new Map<number, number>();
  const memory: number[] = [];
  let first: number | null = null;
  const [t0, busy0] = [performance.now(), busy()];
  const sample = (): void => {
    let mb = 0;
    for (const pid of tree(root)) {
      const s = stat(pid);
      if (!s) continue;
      cpu.set(pid, (Number(s[11]) + Number(s[12])) / 100); // USER_HZ is 100 on Linux
      mb += pss(pid);
    }
    memory.push(mb);
    first ??= [...cpu.values()].reduce((a, b) => a + b, 0);
  };
  sample();
  const timer = setInterval(sample, 5000);
  return () => {
    clearInterval(timer);
    sample();
    const total = [...cpu.values()].reduce((a, b) => a + b, 0) - first!;
    const seconds = (performance.now() - t0) / 1000;
    return { cpuPct: (100 * total) / seconds, computerCpuPct: (100 * (busy() - busy0)) / seconds, memoryStartMb: memory[1]!, memoryEndMb: memory.at(-1)!, memoryMaxMb: Math.max(...memory) };
  };
}

// -------------------------------------------------------------------- native commits
function nativeCommits(file: string): [number, string][] {
  const script = fileURLToPath(new URL('../../scripts/w0_native_reference.py', import.meta.url));
  const r = spawnSync(PYTHON, [script, '--trace', file, '--duplicates', 'reset'], { encoding: 'utf8', maxBuffer: 2 ** 26 });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as [number, string][];
}
/** Exact: the same chord decided by the same sample. Near: the same chord, decided at most 50 ms of device time apart. */
function agree(native: readonly [number, string][], got: readonly [number, string][]): { native: number; exact: number; near: number; missed: [number, string][]; extra: [number, string][] } {
  const left = [...got];
  const take = (ms: number, chord: string, within: number): boolean => {
    const i = left.findIndex((c) => c[1] === chord && Math.abs(c[0] - ms) <= within);
    if (i >= 0) left.splice(i, 1);
    return i >= 0;
  };
  const rest = native.filter(([ms, chord]) => !take(ms, chord, 0));
  const missed = rest.filter(([ms, chord]) => !take(ms, chord, 50));
  return { native: native.length, exact: native.length - rest.length, near: rest.length - missed.length, missed, extra: left };
}

// -------------------------------------------------------------------- Chromium
class Cdp {
  private id = 0;
  private readonly open = new Map<number, (v: { result?: { result?: { value?: unknown }; exceptionDetails?: unknown } }) => void>();
  private readonly ws: WebSocket;
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (e) => { const m = JSON.parse(String(e.data)) as { id?: number }; if (m.id) this.open.get(m.id)?.(m as never); };
  }
  static async attach(profile: string): Promise<Cdp> {
    const file = join(profile, 'DevToolsActivePort');
    for (let i = 0; !existsSync(file) || !readFileSync(file, 'utf8').includes('\n'); i++) { if (i > 200) throw new Error('Chromium did not start'); await wait(100); }
    const port = readFileSync(file, 'utf8').split('\n')[0]!;
    for (let i = 0; i < 100; i++) {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json() as { type: string; url: string; webSocketDebuggerUrl: string }[];
      const page = pages.find((p) => p.type === 'page' && p.url.startsWith(PAGE));
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r) => { ws.onopen = r; });
        return new Cdp(ws);
      }
      await wait(100);
    }
    throw new Error('the page did not open');
  }
  async eval<T>(expression: string): Promise<T> {
    const id = ++this.id;
    const r = await new Promise<Parameters<Parameters<typeof this.open.set>[1]>[0]>((resolve) => {
      this.open.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
    this.open.delete(id);
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
    return r.result?.result?.value as T;
  }
  async until(expression: string, ms: number, step: number): Promise<void> {
    for (const end = performance.now() + ms; !(await this.eval<boolean>(expression)); await wait(step)) {
      if (performance.now() > end) throw new Error(`timeout: ${expression}; ${await this.eval<string>('document.body.innerText')}`);
    }
  }
}

/** Drives the page as an operator would: choose the source, enter port and token, start, capture neutral, stop, export. */
async function inChromium(file: string, hidden: boolean): Promise<object> {
  const bytes = readFileSync(file);
  const traceMs = (seq: number): number => bytes.readInt32LE(4 + 20 * seq);
  const samples = (bytes.length - 4) / 20;
  const seconds = (traceMs(samples - 1) - traceMs(0)) / 1000;
  const dir = mkdtempSync(join(tmpdir(), 'headmusic-page-'));
  const adapter = await startAdapter(file, PAGE);
  const profile = join(dir, 'profile');
  const browser: ChildProcess = spawn(CHROMIUM, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', ...FLAGS, '--window-size=1280,720', `${PAGE}/`], { stdio: 'ignore' });
  try {
    const page = await Cdp.attach(profile);
    await page.until(`document.querySelector('#start') !== null && document.querySelector('#tracking').textContent !== ''`, 10_000, 100);
    await page.eval(`(() => {
      const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('change')); };
      set('source', 'native-adapter'); set('port', '${adapter.port}'); set('token', '${adapter.token}');
      document.getElementById('start').click();
    })()`);
    await page.until(`document.querySelector('#readout').textContent.includes('streaming')`, 10_000, 20);
    if (hidden) await page.eval(`document.getElementById('hide-panel').click()`);
    await wait(300);
    await page.eval(`document.getElementById('neutral').click()`);
    const [adapterUsage, browserUsage] = [monitor(adapter.process.pid!), monitor(browser.pid!)];
    // The badge is there in both conditions. Asked twice, because a clock step also ends a session, for a moment.
    const over = `document.querySelector('#tracking').textContent === 'NOT CONNECTED'`;
    await page.until(over, seconds * 1000 + 30_000, 1000);
    await wait(1000);
    await page.until(over, seconds * 1000 + 30_000, 1000);
    if (await page.eval<boolean>(`document.querySelector('aside').hidden`) !== hidden) throw new Error('the panel is not in the intended state');
    const [a, b] = [adapterUsage(), browserUsage()];
    const zip = await page.eval<string>(`(async () => {
      document.getElementById('stop').click();
      let blob; const make = URL.createObjectURL; URL.createObjectURL = (x) => { blob = x; return make.call(URL, x); };
      HTMLAnchorElement.prototype.click = () => {};
      document.getElementById('export').click();
      const bytes = new Uint8Array(await blob.arrayBuffer()); let s = '';
      for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
      return btoa(s);
    })()`);
    const files = readZip(new Uint8Array(Buffer.from(zip, 'base64')));
    const rec = importFiles(files);
    const interruptions: Record<string, number> = {};
    for (const e of rec.events) if (e.type === 'interruption') interruptions[e.reason!] = (interruptions[e.reason!] ?? 0) + 1;
    const decided = decidingPoses(rec).map(({ chord, pose }) => ({ chord, ms: traceMs(pose.production!.seq), age: pose.t - pose.production!.tMs }));
    const again = replay(rec);
    const commits = agree(nativeCommits(file), decided.map((d) => [d.ms, d.chord]));
    const kept = join(tmpdir(), `headmusic-run-${process.pid}.zip`); // the only way to find out why
    const odd = !again.identical || commits.exact !== commits.native || commits.extra.length > 0;
    if (odd) writeFileSync(kept, Buffer.from(zip, 'base64'));
    const frames = files['frames.csv']!.trim().split('\n').slice(1).map((l) => l.split(',').map(Number));
    const gpu = await page.eval<string>(`(() => { const g = document.createElement('canvas').getContext('webgl2'); return g ? g.getParameter(g.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL) : 'none'; })()`);
    const version = /Chrome\/[\d.]+/.exec(await page.eval<string>('navigator.userAgent'))?.[0];
    const notes = files['events.jsonl']!.split('\n').filter((l) => l.includes('"kind":"note"')).map((l) => (JSON.parse(l) as { text: string }).text);
    return {
      browser: version, gpu, samples, delayBoundMs: delayReport(arrivalDelays(rec.inputs)),
      poses: rec.inputs.filter((i) => i.type === 'pose').length, adapterTotals: JSON.parse(notes.find((n) => n.startsWith('adapter totals'))!.slice('adapter totals: '.length)) as object,
      otherNotes: notes.filter((n) => !n.startsWith('adapter totals')),
      interruptions, commits, ageAtCommitMs: spread(decided.map((d) => d.age)),
      frameIntervalMs: spread(frames.slice(1).map((f, i) => f[0]! - frames[i]![0]!)), frameWorkMs: spread(frames.map((f) => f[2]!)),
      replayIdentical: again.identical, replayRounded: again.rounded, replayDifference: again.firstDifference, ...(odd ? { exportKept: kept } : {}), truncated: rec.truncated, exportMb: zip.length * 0.75 / 2 ** 20,
      adapter: a, chromium: b,
    };
  } finally {
    browser.kill();
    adapter.process.kill('SIGKILL');
    await wait(500);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function inNode(file: string): Promise<object> {
  const adapter = await startAdapter(file);
  const [usage, own] = [monitor(adapter.process.pid!), monitor(process.pid)]; // the client's tree holds the adapter's
  const t0 = performance.now();
  const { commits, releases, ...r } = await playThrough(adapter, { trace: file });
  const [a, all] = [usage(), own()];
  adapter.process.kill('SIGKILL');
  return { ...r, seconds: (performance.now() - t0) / 1000, releases: releases.length, commits: agree(nativeCommits(file), commits), adapter: a, clientCpuPct: all.cpuPct - a.cpuPct, clientMemoryMaxMb: all.memoryMaxMb - a.memoryMaxMb };
}

async function one(condition: Condition, file: string): Promise<object> {
  if (condition === 'node') return inNode(file);
  const server = spawn(process.execPath, [fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url)), 'preview'], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'ignore' });
  try {
    for (let i = 0; !(await fetch(PAGE).then((r) => r.ok, () => false)); i++) { if (i > 50) throw new Error('the page server did not start'); await wait(100); }
    return await inChromium(file, condition === 'hidden');
  } finally {
    server.kill();
  }
}

if (process.argv[2] === '--one') {
  const result = await one(process.argv[3] as Condition, process.argv[4]!);
  process.stdout.write(JSON.stringify(result), () => process.exit(0));
} else {
  const minutes = Number(process.argv[2] ?? 10);
  const order = (process.argv.length > 4 ? process.argv.slice(4) : DEFAULT_ORDER) as readonly Condition[];
  const unknown = order.find((c) => !DEFAULT_ORDER.includes(c));
  if (!(minutes > 0) || unknown) throw new Error(`usage: [minutes] [output.json] [node|visible|hidden ...]; got ${unknown ?? minutes}`);
  const dir = mkdtempSync(join(tmpdir(), 'headmusic-benchmark-'));
  const clean = buildTrace(1, Math.max(1, Math.round(5.2 * minutes)));
  const trace = withDuplicates(clean, DUPLICATE_SCENARIOS['G0 rate']!, 1, 5000);
  const file = join(dir, 'trace.bin');
  const bytes = traceBytes(trace);
  writeFileSync(file, bytes);
  const report = {
    traceSha256: createHash('sha256').update(bytes).digest('hex'), traceSeconds: (trace.samples.at(-1)!.tMs - trace.samples[0]!.tMs) / 1000,
    samples: trace.samples.length, duplicates: trace.samples.length - clean.samples.length, selections: trace.selections.length,
    cpu: `${cpus().length} x ${cpus()[0]!.model}`, runs: [] as object[],
  };
  try {
    for (const [i, condition] of order.entries()) {
      if (i) await wait(PAUSE_MS);
      const startedUtc = new Date().toISOString();
      const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), '--one', condition, file], { maxBuffer: 2 ** 26 });
      report.runs.push({ condition, startedUtc, ...(JSON.parse(stdout) as object) });
      if (process.argv[3]) writeFileSync(process.argv[3], JSON.stringify(report, null, 1)); // after every run: an hour is long
      console.log(`${condition} done`);
    }
    if (!process.argv[3]) console.log(JSON.stringify(report, null, 1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  process.exit(0);
}
