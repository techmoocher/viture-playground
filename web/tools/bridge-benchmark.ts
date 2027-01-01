/**
 * Long run of the native adapter over a real WebSocket, without glasses:
 * - a Node client, which shares the adapter's clock, so that delays are exact; clean trace;
 * - the built page in headless Chromium, with duplicate timestamps at the G0 rate.
 * Both play at the same time, each with its own adapter.
 *
 * `npm run benchmark -- [minutes] [output.json]`. Needs Linux, `npm run build`, Python with websockets, and Chromium.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importFiles, replay } from '../src/record/import.ts';
import { readZip } from '../src/record/zip.ts';
import { DUPLICATE_SCENARIOS, withDuplicates } from '../src/replay/duplicates.ts';
import { buildTrace, type Trace } from '../src/replay/trace.ts';
import { playThrough, PYTHON, spread, startAdapter } from './bridge-client.ts';
import { traceBytes } from './evaluate.ts';

const CHROMIUM = process.env['CHROMIUM'] ?? '/usr/bin/chromium';
const FLAGS = (process.env['CHROMIUM_FLAGS'] ?? '--use-angle=gl-egl --ignore-gpu-blocklist').split(' ');
const PAGE = 'http://localhost:4173';
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// -------------------------------------------------------------------- resources, from /proc
interface Usage { cpuPct: number; memoryStartMb: number; memoryEndMb: number; memoryMaxMb: number }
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
/** CPU (100 % = one core) and memory of a process and its children, sampled every 5 s. */
function monitor(root: number): () => Usage {
  const cpu = new Map<number, number>();
  const memory: number[] = [];
  let first: number | null = null;
  const t0 = performance.now();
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
    return { cpuPct: (100 * total) / ((performance.now() - t0) / 1000), memoryStartMb: memory[1]!, memoryEndMb: memory.at(-1)!, memoryMaxMb: Math.max(...memory) };
  };
}

// -------------------------------------------------------------------- native commits
function nativeCommits(file: string, duplicates: boolean): [number, string][] {
  const script = fileURLToPath(new URL('../../scripts/w0_native_reference.py', import.meta.url));
  const r = spawnSync(PYTHON, [script, '--trace', file, ...(duplicates ? ['--duplicates', 'reset'] : [])], { encoding: 'utf8', maxBuffer: 2 ** 26 });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as [number, string][];
}
/** A commit matches a native one with the same chord and a deciding sample at most 50 ms apart. */
function agree(native: readonly [number, string][], got: readonly [number, string][]): object {
  const left = [...got];
  const shifts: number[] = [];
  for (const [ms, chord] of native) {
    const i = left.findIndex((c) => c[1] === chord && Math.abs(c[0] - ms) <= 50);
    if (i >= 0) shifts.push(Math.abs(left.splice(i, 1)[0]![0] - ms));
  }
  return { native: native.length, matched: shifts.length, missed: native.length - shifts.length, extra: left.length, shiftMs: shifts.length ? spread(shifts) : null };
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
async function inChromium(file: string, trace: Trace, dir: string, seconds: number): Promise<object> {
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
    await page.until(`document.querySelector('#readout').innerText.includes('streaming')`, 10_000, 20);
    await wait(300);
    await page.eval(`document.getElementById('neutral').click()`);
    const [adapterUsage, browserUsage] = [monitor(adapter.process.pid!), monitor(browser.pid!)];
    await page.until(`document.querySelector('#log').innerText.includes('source_finished')`, seconds * 1000 + 30_000, 1000);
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
    const commits: [number, string][] = [];
    const commitAge: number[] = [];
    let k = 0;
    for (const e of rec.events) {
      if (e.type === 'interruption') interruptions[e.reason!] = (interruptions[e.reason!] ?? 0) + 1;
      if (e.type !== 'raw_commit') continue;
      // The deciding sample is the last one handed over by then that was not newer than the commit allows.
      while (rec.inputs[k + 1] && rec.inputs[k + 1]!.t <= e.t) k++;
      const i = rec.inputs.slice(0, k + 1).findLast((x) => x.type === 'pose');
      if (i?.type === 'pose') { commits.push([trace.samples[i.production!.seq]!.tMs, e.chord!]); commitAge.push(i.t - i.production!.tMs); }
    }
    const frames = files['frames.csv']!.trim().split('\n').slice(1).map((l) => l.split(',').map(Number));
    const gpu = await page.eval<string>(`(() => { const g = document.createElement('canvas').getContext('webgl2'); return g ? g.getParameter(g.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL) : 'none'; })()`);
    const version = /Chrome\/[\d.]+/.exec(await page.eval<string>('navigator.userAgent'))?.[0];
    const notes = files['events.jsonl']!.split('\n').filter((l) => l.includes('"kind":"note"')).map((l) => (JSON.parse(l) as { text: string }).text);
    return {
      browser: version, gpu, samples: trace.samples.length, duplicates: trace.samples.filter((s) => s.lagMs).length,
      poses: rec.inputs.filter((i) => i.type === 'pose').length, adapterTotals: JSON.parse(notes.find((n) => n.startsWith('adapter totals'))!.slice('adapter totals: '.length)) as object,
      otherNotes: notes.filter((n) => !n.startsWith('adapter totals')),
      interruptions, commits: agree(nativeCommits(file, true), commits), ageAtCommitMs: spread(commitAge),
      frameIntervalMs: spread(frames.slice(1).map((f, i) => f[0]! - frames[i]![0]!)), frameWorkMs: spread(frames.map((f) => f[2]!)),
      replayIdentical: replay(rec).identical, truncated: rec.truncated, exportMb: zip.length * 0.75 / 2 ** 20,
      adapter: a, chromium: b,
    };
  } finally {
    browser.kill();
    adapter.process.kill('SIGKILL');
    await wait(500);
  }
}

async function inNode(file: string): Promise<object> {
  const adapter = await startAdapter(file);
  const usage = monitor(adapter.process.pid!);
  const t0 = performance.now();
  const { commits, releases, ...r } = await playThrough(adapter, { trace: file });
  const a = usage();
  adapter.process.kill('SIGKILL');
  return { ...r, seconds: (performance.now() - t0) / 1000, releases: releases.length, commits: agree(nativeCommits(file, false), commits), adapter: a };
}

const minutes = Number(process.argv[2] ?? 10);
const dir = mkdtempSync(join(tmpdir(), 'headmusic-benchmark-'));
const trace = buildTrace(1, Math.max(1, Math.round(5.2 * minutes)));
const faulty = withDuplicates(trace, DUPLICATE_SCENARIOS['G0 rate']!, 1, 5000);
const [clean, duplicates] = [join(dir, 'clean.bin'), join(dir, 'duplicates.bin')];
writeFileSync(clean, traceBytes(trace));
writeFileSync(duplicates, traceBytes(faulty));
const seconds = (trace.samples.at(-1)!.tMs - trace.samples[0]!.tMs) / 1000;
const server = spawn(process.execPath, [fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url)), 'preview'], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: 'ignore' });
try {
  for (let i = 0; !(await fetch(PAGE).then((r) => r.ok, () => false)); i++) { if (i > 50) throw new Error('the page server did not start'); await wait(100); }
  const [node, chromium] = await Promise.all([inNode(clean), inChromium(duplicates, faulty, dir, seconds)]);
  const text = JSON.stringify({ traceSeconds: seconds, selections: trace.selections.length, cpu: `${cpus().length} x ${cpus()[0]!.model}`, node, chromium }, null, 1);
  if (process.argv[3]) writeFileSync(process.argv[3], text);
  console.log(text);
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
