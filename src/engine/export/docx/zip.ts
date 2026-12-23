/** Minimal zip writer (deflate) for Office packages. */

import pako from 'pako';

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function zip(files: Array<{ name: string; data: Uint8Array | string }>): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const data = typeof file.data === 'string' ? enc.encode(file.data) : file.data;
    const stored = /\.(png|jpeg)$/.test(file.name);
    const body = stored ? data : pako.deflateRaw(data);
    const name = enc.encode(file.name);
    const header = (size: number, signature: number, shift: number) => {
      const bytes = new Uint8Array(size + name.length);
      const v = new DataView(bytes.buffer);
      v.setUint32(0, signature, true);
      v.setUint16(shift, 20, true);
      v.setUint16(shift + 4, stored ? 0 : 8, true);
      // 1980-01-01: a fixed date keeps the output reproducible.
      v.setUint16(shift + 8, 0x21, true);
      v.setUint32(shift + 10, crc32(data), true);
      v.setUint32(shift + 14, body.length, true);
      v.setUint32(shift + 18, data.length, true);
      v.setUint16(shift + 22, name.length, true);
      bytes.set(name, size);
      return { bytes, v };
    };
    const local = header(30, 0x04034b50, 4);
    const central = header(46, 0x02014b50, 6);
    central.v.setUint16(4, 20, true);
    central.v.setUint32(42, offset, true);
    parts.push(local.bytes, body);
    directory.push(central.bytes);
    offset += local.bytes.length + body.length;
  }
  const size = directory.reduce((n, d) => n + d.length, 0);
  const end = new Uint8Array(22);
  const v = new DataView(end.buffer);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, files.length, true);
  v.setUint16(10, files.length, true);
  v.setUint32(12, size, true);
  v.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let at = 0;
  for (const p of [...parts, ...directory, end]) { out.set(p, at); at += p.length; }
  return out;
}
