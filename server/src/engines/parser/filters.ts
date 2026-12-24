import { PdfArray, PdfDict, PdfName, type PdfPrimitive } from './pdf-objects.js';
import { zlib } from '../../utils/zlib.js';

/**
 * Decode PDF stream filters. Fresh Bloom implementation.
 */
export async function decodeStream(
  rawBytes: Uint8Array,
  dict: PdfDict,
): Promise<Uint8Array> {
  const filter = dict.get('Filter');
  const params = dict.get('DecodeParms') ?? dict.get('DP');

  if (!filter) return rawBytes;

  const filters = normalizeFilters(filter);
  const paramList = normalizeParams(params, filters.length);

  let data = rawBytes;
  for (let i = 0; i < filters.length; i++) {
    data = await applyFilter(filters[i]!, data, paramList[i] ?? null);
  }
  return data;
}

function normalizeFilters(filter: PdfPrimitive): string[] {
  if (filter instanceof PdfName) return [filter.value];
  if (filter instanceof PdfArray) {
    return filter.items
      .filter((v): v is PdfName => v instanceof PdfName)
      .map((v) => v.value);
  }
  return [];
}

function normalizeParams(params: PdfPrimitive, count: number): Array<PdfDict | null> {
  if (params instanceof PdfDict) {
    return Array.from({ length: count }, () => params);
  }
  if (params instanceof PdfArray) {
    return params.items.map((v) => (v instanceof PdfDict ? v : null));
  }
  return Array.from({ length: count }, () => null);
}

async function applyFilter(
  name: string,
  data: Uint8Array,
  params: PdfDict | null,
): Promise<Uint8Array> {
  switch (name) {
    case 'FlateDecode':
    case 'Fl':
      return decodeFlate(data, params);
    case 'ASCIIHexDecode':
    case 'AHx':
      return decodeAsciiHex(data);
    case 'ASCII85Decode':
    case 'A85':
      return decodeAscii85(data);
    case 'LZWDecode':
    case 'LZW':
      return applyParamsPredictor(decodeLzw(data, params?.getNumber('EarlyChange') ?? 1), params);
    case 'RunLengthDecode':
    case 'RL':
      return decodeRunLength(data);
    default:
      // Leave unknown filters as-is; content extractor may still use raw.
      return data;
  }
}

async function decodeFlate(data: Uint8Array, params: PdfDict | null): Promise<Uint8Array> {
  let inflated: Uint8Array;
  try {
    inflated = zlib().inflateSync(data);
  } catch {
    inflated = zlib().inflateRawSync(data);
  }

  return applyParamsPredictor(new Uint8Array(inflated), params);
}

function applyParamsPredictor(data: Uint8Array, params: PdfDict | null): Uint8Array {
  const predictor = params?.getNumber('Predictor') ?? 1;
  if (predictor <= 1) return data;

  const columns = params?.getNumber('Columns') ?? 1;
  const colors = params?.getNumber('Colors') ?? 1;
  const bpc = params?.getNumber('BitsPerComponent') ?? 8;
  return undoPredictor(data, predictor, columns, colors, bpc);
}

function decodeLzw(data: Uint8Array, earlyChange: number): Uint8Array {
  const out: number[] = [];
  // Each entry is a slice of the output: where it starts and how long it is.
  const starts: number[] = [];
  const lengths: number[] = [];
  let size = 9;
  let buffer = 0;
  let bits = 0;
  let previous: { start: number; length: number } | null = null;

  for (const byte of data) {
    buffer = ((buffer << 8) | byte) & 0xffffff;
    bits += 8;
    if (bits < size) continue;
    bits -= size;
    const code = (buffer >> bits) & ((1 << size) - 1);
    if (code === 257) break;
    if (code === 256) {
      starts.length = 0;
      lengths.length = 0;
      size = 9;
      previous = null;
      continue;
    }
    const start = out.length;
    if (code < 256) {
      out.push(code);
    } else {
      const known = code - 258;
      if (known > starts.length || (known === starts.length && !previous)) break;
      // A code not in the table yet is the previous entry plus its first byte.
      const from = known < starts.length ? starts[known]! : previous!.start;
      const length = known < starts.length ? lengths[known]! : previous!.length + 1;
      for (let i = 0; i < length; i++) out.push(out[from + i]!);
    }
    if (previous && starts.length + 258 < 4096) {
      starts.push(previous.start);
      lengths.push(previous.length + 1);
      if (starts.length + 258 >= (1 << size) - earlyChange && size < 12) size++;
    }
    previous = { start, length: out.length - start };
  }
  return Uint8Array.from(out);
}

function undoPredictor(
  data: Uint8Array,
  predictor: number,
  columns: number,
  colors: number,
  bpc: number,
): Uint8Array {
  if (predictor === 2) {
    // TIFF predictor — rarely used; return as-is for Phase 2
    return data;
  }

  const rowLen = Math.ceil((columns * colors * bpc) / 8);
  const rows: number[][] = [];
  let offset = 0;
  let prev = new Array(rowLen).fill(0);

  while (offset < data.length) {
    const filter = data[offset++] ?? 0;
    const row = new Array(rowLen).fill(0);
    for (let i = 0; i < rowLen && offset < data.length; i++) {
      const x = data[offset++] ?? 0;
      const left = i >= colors ? row[i - colors]! : 0;
      const up = prev[i]!;
      const upLeft = i >= colors ? prev[i - colors]! : 0;
      switch (filter) {
        case 0: row[i] = x; break;
        case 1: row[i] = (x + left) & 0xff; break;
        case 2: row[i] = (x + up) & 0xff; break;
        case 3: row[i] = (x + Math.floor((left + up) / 2)) & 0xff; break;
        case 4: row[i] = (x + paeth(left, up, upLeft)) & 0xff; break;
        default: row[i] = x; break;
      }
    }
    rows.push(row);
    prev = row;
  }

  const out = new Uint8Array(rows.length * rowLen);
  let o = 0;
  for (const row of rows) {
    for (const v of row) out[o++] = v;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeAsciiHex(data: Uint8Array): Uint8Array {
  let hex = '';
  for (const b of data) {
    if (b === 62) break;
    const c = String.fromCharCode(b);
    if (/[0-9a-fA-F]/.test(c)) hex += c;
  }
  if (hex.length % 2) hex += '0';
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function decodeAscii85(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let tuple = 0;
  let count = 0;
  for (let i = 0; i < data.length; i++) {
    const c = data[i]!;
    if (c === 126 /* ~ */) break;
    if (c <= 32) continue;
    if (c === 122 /* z */ && count === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    tuple = tuple * 85 + (c - 33);
    count++;
    if (count === 5) {
      out.push((tuple >>> 24) & 0xff, (tuple >>> 16) & 0xff, (tuple >>> 8) & 0xff, tuple & 0xff);
      tuple = 0;
      count = 0;
    }
  }
  if (count > 1) {
    for (let i = count; i < 5; i++) tuple = tuple * 85 + 84;
    for (let i = 0; i < count - 1; i++) {
      out.push((tuple >>> (24 - i * 8)) & 0xff);
    }
  }
  return new Uint8Array(out);
}

function decodeRunLength(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    const len = data[i++]!;
    if (len === 128) break;
    if (len < 128) {
      for (let j = 0; j < len + 1 && i < data.length; j++) out.push(data[i++]!);
    } else {
      const b = data[i++] ?? 0;
      const count = 257 - len;
      for (let j = 0; j < count; j++) out.push(b);
    }
  }
  return new Uint8Array(out);
}
