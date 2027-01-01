/**
 * The page's own adapter source, engine and recorder in Node, connected to a real `headmusic bridge` process. On Linux Node and
 * Python read the same monotonic clock, so delays and the error of the clock mapping are known exactly here.
 *
 * As a program: `node tools/bridge-client.ts '<options as JSON>'` prints one result as JSON. One process per run, since some
 * faults block it.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, connect as tcp } from 'node:net';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, TICK_MS } from '../src/core/config.ts';
import { quantile } from '../src/core/stats.ts';
import { AdapterSource, type SocketLike } from '../src/live/adapter-source.ts';
import { arrivalDelays } from '../src/record/adapter-run.ts';
import { Diagnostic } from '../src/record/diagnostic.ts';
import { exportFiles } from '../src/record/export.ts';
import { importFiles, replay } from '../src/record/import.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const PYTHON = process.env['HEADMUSIC_PYTHON'] ?? 'python3';
export const ORIGIN = 'http://localhost:5173';
const ENV = { ...process.env, PYTHONPATH: `${ROOT}src`, PYTHONDONTWRITEBYTECODE: '1' };

/** Why the real adapter cannot be run here, or null. */
export function adapterProblem(): string | null {
  const r = spawnSync(PYTHON, ['-c', 'import numpy, websockets'], { env: ENV });
  return r.status === 0 ? null : `${PYTHON} lacks numpy or websockets: pip install -e .[bridge], or set HEADMUSIC_PYTHON`;
}

export interface Adapter { readonly process: ChildProcess; readonly port: number; readonly token: string; output(): string }

export async function startAdapter(traceFile: string, origin = ORIGIN): Promise<Adapter> {
  const p = spawn(PYTHON, ['-m', 'headmusic', 'bridge', '--source', 'synthetic', '--trace', traceFile, '--port', '0', '--origin', origin, '--diagnostics'], { env: ENV, cwd: ROOT });
  let out = '';
  return new Promise((resolve, reject) => {
    p.stderr.on('data', (d: Buffer) => { out += d.toString(); });
    p.stdout.on('data', (d: Buffer) => {
      out += d.toString();
      const m = /port\s+(\d+)\ntoken (\w+)\n/.exec(out);
      if (m) resolve({ process: p, port: Number(m[1]), token: m[2]!, output: () => out });
    });
    p.once('exit', (code) => reject(new Error(`the adapter ended with ${code}: ${out}`)));
  });
}

export interface Spread { readonly p50: number; readonly p95: number; readonly p99: number; readonly max: number }
export const spread = (v: readonly number[]): Spread => ({ p50: quantile(v, 0.5), p95: quantile(v, 0.95), p99: quantile(v, 0.99), max: quantile(v, 1) });

export interface DelayReport extends Spread {
  /** Share of samples above the 10 ms target. */
  readonly over10msPct: number;
  /** Shows whether a tail belongs to the whole run or to one disturbance. */
  readonly p99PerMinute: readonly number[];
}
export function delayReport(rows: readonly { readonly t: number; readonly ms: number }[]): DelayReport {
  const minutes: number[][] = [];
  for (const { t, ms } of rows) (minutes[Math.floor((t - rows[0]!.t) / 60_000)] ??= []).push(ms);
  return {
    ...spread(rows.map((r) => r.ms)), over10msPct: (100 * rows.filter((r) => r.ms > 10).length) / rows.length,
    p99PerMinute: Array.from(minutes, (m) => (m ? Number(quantile(m, 0.99).toFixed(1)) : 0)),
  };
}

export type Fault =
  | { readonly kind: 'kill' } // the adapter dies
  | { readonly kind: 'hang' | 'block' | 'stall'; readonly ms: number }; // adapter frozen; page blocked; connection carries nothing

export interface Options { readonly trace: string; readonly fault?: Fault; /** Trace time of the fault, ms. */ readonly at?: number }

export interface Result {
  readonly samples: number;
  readonly received: number;
  readonly unused: number;
  readonly dropped: number;
  readonly missing: number;
  /** From the simulated SDK callback to the page's handler, by the shared clock. */
  readonly delayMs: Spread;
  /** The same as the page itself can bound it, from the recorded native arrival times. */
  readonly delayBoundMs: DelayReport;
  /** How much older the page takes a sample than it is. Negative would mean "fresher than it is". */
  readonly mappingErrorMs: { readonly min: number; readonly max: number };
  readonly maxUncertaintyMs: number;
  readonly clockLosses: number;
  readonly nativeInvalid: number;
  readonly disagreements: number;
  /** [trace time of the deciding sample, chord] */
  readonly commits: [number, string][];
  /** [reason, age of the newest sample then, ms] */
  readonly releases: [string, number][];
  readonly interruptions: Record<string, number>;
  readonly sessionEnds: string[];
  readonly replayIdentical: boolean;
  readonly pageCpuS: number;
  readonly pageRssMb: number;
  readonly notes: string[];
}

/** Plays the whole trace through the adapter and returns what the page saw. */
export async function playThrough(adapter: Adapter, o: Options): Promise<Result> {
  const bytes = readFileSync(o.trace);
  const captureAt = bytes.readInt32LE(0);
  const traceMs = (seq: number): number => bytes.readInt32LE(4 + 20 * seq);
  const total = (bytes.length - 4) / 20;
  const now = (): number => performance.now();
  // performance.now() and Python's perf_counter_ns() are the same clock with different zero points.
  // The second reading is always a little later, so the pair with the largest difference is the closest one.
  const zero = Math.max(...Array.from({ length: 50 }, () => Number(process.hrtime.bigint()) / 1e6 - now()));

  const run = new Diagnostic(DEFAULT_CONFIG, { createdUtc: new Date().toISOString(), stationary: false, load: 'minimal', environment: { userAgent: 'node', crossOriginIsolated: true, devicePixelRatio: 1, screen: [0, 0] } });
  const [delays, notes, commits, releases, sessionEnds]: [number[], string[], [number, string][], [string, number][], string[]] = [[], [], [], [], []];
  let [minError, maxError, missing, last, captured, faulted, seen] = [Infinity, -Infinity, 0, -1, false, false, 0];
  let newestProduced = 0;
  let wire = { text: '', t: 0 };
  let done = (): void => {};
  const finished = new Promise<void>((r) => { done = r; });

  const watch = (): void => {
    for (; seen < run.events.length; seen++) {
      const e = run.events[seen]!.event;
      if (e.type === 'raw_commit') commits.push([traceMs(last), e.chord!]);
      if (e.type === 'output_release') releases.push([e.reason!, e.t - newestProduced]);
    }
  };
  const source: AdapterSource = new AdapterSource({
    now,
    open: (url) => socket(url, (text) => { wire = { text, t: now() }; }),
    push: (i) => {
      run.push(i);
      if (i.type === 'session_end') { sessionEnds.push(i.reason); setImmediate(() => { if (i.reason !== 'clock_step') done(); }); }
      if (i.type === 'pose') {
        const seq = i.production!.seq;
        if (last >= 0) missing += seq - last - 1;
        last = seq;
        newestProduced = i.production!.tMs;
        if (!captured && traceMs(seq) >= captureAt) { captured = true; run.push({ type: 'command', t: now(), command: 'capture_neutral' }); }
        if (!faulted && o.fault && traceMs(seq) >= o.at!) { faulted = true; setImmediate(() => inject(o.fault!)); }
      }
      watch();
    },
    verdict: () => run.engine.last?.valid ?? null,
    note: (s) => notes.push(s),
    onChange: () => { if (source?.state === 'idle') done(); },
  });

  let stalled = false;
  let flush = (): void => {};
  const inject = (f: Fault): void => {
    if (f.kind === 'kill') adapter.process.kill('SIGKILL');
    else if (f.kind === 'hang') { adapter.process.kill('SIGSTOP'); setTimeout(() => adapter.process.kill('SIGCONT'), f.ms); }
    else if (f.kind === 'stall') { stalled = true; setTimeout(() => { stalled = false; flush(); }, f.ms); }
    else { const until = now() + f.ms; while (now() < until); }
  };
  /** A proxy that can stop carrying data, as a congested connection would. The Host header is put right on the way. */
  const proxied = async (): Promise<number> => {
    const server = createServer((page) => {
      const host = tcp(adapter.port, '127.0.0.1');
      for (const s of [page, host]) { s.setNoDelay(true); s.on('error', () => {}); }
      const waiting: (() => void)[] = [];
      const pass = (to: { write(b: Buffer): unknown }, b: Buffer): void => { if (stalled) waiting.push(() => to.write(b)); else to.write(b); };
      flush = () => waiting.splice(0).forEach((f) => f());
      page.once('data', (b) => { host.write(b.toString('latin1').replace(/Host: [^\r]+/i, `Host: 127.0.0.1:${adapter.port}`), 'latin1'); page.on('data', (x) => pass(host, x)); });
      host.on('data', (x) => pass(page, x));
      page.on('close', () => { host.destroy(); server.close(); });
      host.on('close', () => page.destroy());
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return (server.address() as { port: number }).port;
  };

  const cpu = process.cpuUsage();
  const timer = setInterval(() => { const t = now(); source.check(t); run.push({ type: 'tick', t }); watch(); }, TICK_MS);
  const limit = setTimeout(done, traceMs(total - 1) - traceMs(0) + 15_000);

  function socket(url: string, seenText: (text: string) => void): SocketLike {
    // Node's WebSocket takes headers as an extension; a browser sends Origin by itself.
    const ws = new (WebSocket as unknown as new (url: string, o: object) => WebSocket)(url, { headers: { Origin: ORIGIN } });
    const s: SocketLike = { onopen: null, onmessage: null, onclose: null, send: (t) => ws.send(t), close: () => ws.close() };
    ws.onopen = () => s.onopen?.();
    ws.onclose = (e) => s.onclose?.(e);
    ws.onmessage = (e) => {
      seenText(String(e.data));
      const before = run.poses.length;
      s.onmessage?.(e);
      if (run.poses.length === before) return;
      const m = JSON.parse(wire.text) as { rows: [number, string, string][]; rx: string[] };
      const truth = (v: string): number => Number(BigInt(v)) / 1e6 - zero;
      m.rows.forEach((r, i) => {
        delays.push(wire.t - truth(m.rx[i]!));
        const error = truth(r[2]) - run.poses[before + i]!.input.production!.tMs;
        [minError, maxError] = [Math.min(minError, error), Math.max(maxError, error)];
      });
    };
    return s;
  }

  source.start(o.fault?.kind === 'stall' ? await proxied() : adapter.port, adapter.token);
  await finished;
  clearInterval(timer);
  clearTimeout(limit);
  source.stop('finished');
  const used = process.cpuUsage(cpu);
  const d = source.diagnostics;
  const interruptions: Record<string, number> = {};
  for (const { event: e } of run.events) if (e.type === 'interruption') interruptions[e.reason!] = (interruptions[e.reason!] ?? 0) + 1;
  return {
    samples: total, received: d.samples, unused: d.unused, dropped: d.dropped, missing, delayMs: spread(delays), delayBoundMs: delayReport(arrivalDelays(run.poses.map((p) => p.input))),
    mappingErrorMs: { min: minError, max: maxError }, maxUncertaintyMs: d.maxUncertaintyMs, clockLosses: d.clockLosses,
    nativeInvalid: d.nativeInvalid, disagreements: d.disagreements, commits, releases, interruptions, sessionEnds,
    replayIdentical: replay(importFiles(exportFiles(run))).identical,
    pageCpuS: (used.user + used.system) / 1e6, pageRssMb: process.memoryUsage().rss / 2 ** 20, notes,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const o = JSON.parse(process.argv[2]!) as Options;
  const adapter = await startAdapter(o.trace);
  const r = await playThrough(adapter, o);
  adapter.process.kill('SIGKILL');
  process.stdout.write(JSON.stringify(r), () => process.exit(0));
}
