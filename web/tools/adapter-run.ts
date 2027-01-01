/** `npm run adapter-run -- <export.zip>`: the numbers that docs/w0-adapter-checklist.md asks for, from one exported run. */
import { readFileSync } from 'node:fs';
import { analyseAdapterRun, arrivalDelays } from '../src/record/adapter-run.ts';
import { importFiles, replay } from '../src/record/import.ts';
import { readZip } from '../src/record/zip.ts';
import { spread } from './bridge-client.ts';

const file = process.argv[2];
if (!file) throw new Error('usage: npm run adapter-run -- <export.zip>');
const files = readZip(new Uint8Array(readFileSync(file)));
const rec = importFiles(files);
const r = analyseAdapterRun(rec);
const delays = arrivalDelays(rec.inputs).map((d) => d.ms);
const sum = JSON.parse(files['summary.json']!) as { evidence: string; pageErrors: number; sessions: { endReason: string | null; interruptions: object; stationary: object | null }[] };
console.log(JSON.stringify({
  evidence: sum.evidence, samples: r.samples, seconds: r.seconds, samplesPerSecond: r.samples / r.seconds, missing: r.missing,
  delayAtMostMs: spread(delays), over100ms: delays.filter((d) => d > 100).length,
  sessions: sum.sessions.map((s) => ({ end: s.endReason, interruptions: s.interruptions, stationary: s.stationary })),
  duplicates: {
    count: r.duplicates.length, perMinute: (60 * r.duplicates.length) / r.seconds, isolated: r.duplicates.filter((d) => d.isolated).length,
    ...(r.duplicates.length ? { arrivalLagMs: spread(r.duplicates.map((d) => d.lagMs)), stepDeg: spread(r.duplicates.map((d) => d.stepDeg)) } : {}),
  },
  policies: r.policies, pageErrors: sum.pageErrors, replayIdentical: replay(rec).identical,
}, null, 1));
