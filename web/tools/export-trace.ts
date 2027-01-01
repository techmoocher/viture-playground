/** Writes the labelled trace, and its two versions with duplicate timestamps, for scripts/w0_native_reference.py. The files are git-ignored and reproducible. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { buildTrace } from '../src/replay/trace.ts';
import { DUPLICATE_TRACE, STRESS_TRACE, traceBytes, traceHash } from './evaluate.ts';

const trace = buildTrace();
mkdirSync(new URL('../.trace/', import.meta.url), { recursive: true });
writeFileSync(new URL('../.trace/trace.bin', import.meta.url), traceBytes(trace));
writeFileSync(new URL('../.trace/duplicates.bin', import.meta.url), traceBytes(DUPLICATE_TRACE));
writeFileSync(new URL('../.trace/duplicate-stress.bin', import.meta.url), traceBytes(STRESS_TRACE));
console.log(`${trace.samples.length} samples, ${trace.selections.length} selections, sha256 ${traceHash(trace)}`);
