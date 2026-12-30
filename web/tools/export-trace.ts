/** Writes the labelled trace for scripts/w0_native_reference.py. The file is git-ignored and reproducible. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { buildTrace } from '../src/replay/trace.ts';
import { traceBytes, traceHash } from './evaluate.ts';

const trace = buildTrace();
mkdirSync(new URL('../.trace/', import.meta.url), { recursive: true });
writeFileSync(new URL('../.trace/trace.bin', import.meta.url), traceBytes(trace));
console.log(`${trace.samples.length} samples, ${trace.selections.length} selections, sha256 ${traceHash(trace)}`);
