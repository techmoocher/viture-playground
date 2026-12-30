/** Minimal ZIP: stored (uncompressed) UTF-8 text files, so an export needs no dependency and opens anywhere. */
import type { Files } from './export.ts';

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = TABLE[(c ^ b) & 255]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const LOCAL = 0x04034b50, CENTRAL = 0x02014b50, END = 0x06054b50;
const UTF8 = 0x0800, DATE = 0x21; // 1980-01-01: a zip date is required; the real time is in session.json

export function writeZip(files: Files): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const entries = Object.entries(files).map(([name, text]) => {
    const data = enc.encode(text);
    return { name: enc.encode(name), data, crc: crc32(data), offset: 0 };
  });
  const size = entries.reduce((a, e) => a + 76 + 2 * e.name.length + e.data.length, 22);
  if (size > 0xffffffff) throw new Error('the recording is too large for one zip file');
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  let at = 0;
  const u16 = (...v: number[]): void => { for (const x of v) { view.setUint16(at, x, true); at += 2; } };
  const u32 = (...v: number[]): void => { for (const x of v) { view.setUint32(at, x, true); at += 4; } };
  const bytes = (b: Uint8Array): void => { out.set(b, at); at += b.length; };
  for (const e of entries) {
    e.offset = at;
    u32(LOCAL); u16(20, UTF8, 0, 0, DATE); u32(e.crc, e.data.length, e.data.length); u16(e.name.length, 0);
    bytes(e.name); bytes(e.data);
  }
  const start = at;
  for (const e of entries) {
    u32(CENTRAL); u16(20, 20, UTF8, 0, 0, DATE); u32(e.crc, e.data.length, e.data.length); u16(e.name.length, 0, 0, 0, 0); u32(0, e.offset);
    bytes(e.name);
  }
  const length = at - start;
  u32(END); u16(0, 0, entries.length, entries.length); u32(length, start); u16(0);
  return out;
}

/** Reads only what writeZip writes: a re-zipped (compressed) recording is refused, not guessed at. */
export function readZip(zip: Uint8Array): Files {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const dec = new TextDecoder('utf-8', { fatal: true });
  const files: Files = {};
  let at = 0;
  if (zip.length < 22 || view.getUint32(0, true) !== LOCAL) throw new Error('not a zip file exported by this page');
  while (at + 30 <= zip.length && view.getUint32(at, true) === LOCAL) {
    const [flags, method] = [view.getUint16(at + 6, true), view.getUint16(at + 8, true)];
    const [crc, size] = [view.getUint32(at + 14, true), view.getUint32(at + 18, true)];
    const nameAt = at + 30;
    const dataAt = nameAt + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
    const name = dec.decode(zip.subarray(nameAt, nameAt + view.getUint16(at + 26, true)));
    if (method !== 0 || flags & 8) throw new Error(`${name}: not a zip file exported by this page (compressed)`);
    const data = zip.subarray(dataAt, dataAt + size);
    if (data.length !== size || crc32(data) !== crc) throw new Error(`${name}: checksum does not match, the file is damaged`);
    files[name] = dec.decode(data);
    at = dataAt + size;
  }
  return files;
}
