/** Pixel work for compression: shrinking pictures, and storing them without loss. */

import pako from 'pako';

export interface Pixels {
  /** RGBA */
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** Average whole blocks of `k`×`k` pixels; a part block at the edge counts as one. */
function boxReduce(src: Pixels, k: number): Pixels {
  const width = Math.ceil(src.width / k);
  const height = Math.ceil(src.height / k);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0, o = 0; y < height; y++) {
    const y1 = Math.min(src.height, (y + 1) * k);
    for (let x = 0; x < width; x++, o += 4) {
      const x1 = Math.min(src.width, (x + 1) * k);
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = y * k; sy < y1; sy++) {
        for (let p = (sy * src.width + x * k) * 4, end = (sy * src.width + x1) * 4; p < end; p += 4) {
          r += src.data[p]; g += src.data[p + 1]; b += src.data[p + 2]; n++;
        }
      }
      data[o] = r / n; data[o + 1] = g / n; data[o + 2] = b / n; data[o + 3] = 255;
    }
  }
  return { data, width, height };
}

const sinc = (x: number) => (x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
const lanczos = (x: number) => (Math.abs(x) >= 3 ? 0 : sinc(x) * sinc(x / 3));

/** For each output position: the first source index and its weights. */
function weights(from: number, to: number): { start: Int32Array; taps: number; w: Float32Array } {
  const ratio = from / to;
  const reach = 3 * ratio;
  const taps = Math.ceil(reach * 2) + 1;
  const start = new Int32Array(to);
  const w = new Float32Array(to * taps);
  for (let i = 0; i < to; i++) {
    const center = (i + 0.5) * ratio - 0.5;
    const first = Math.ceil(center - reach);
    start[i] = first;
    let sum = 0;
    for (let t = 0; t < taps; t++) sum += w[i * taps + t] = lanczos((first + t - center) / ratio);
    for (let t = 0; t < taps; t++) w[i * taps + t] /= sum;
  }
  return { start, taps, w };
}

/** Shrink to `width`×`height` (never larger than the source). */
export function shrink(src: Pixels, width: number, height: number): Pixels {
  if (width >= src.width && height >= src.height) return src;
  // Big reductions: average whole blocks first, then finish with a sharp filter.
  const k = Math.floor(Math.min(src.width / width, src.height / height));
  // Blocks only line up exactly when they divide the size, so leave the filter room otherwise.
  const block = src.width / k === width && src.height / k === height ? k : Math.floor(k / 1.5);
  if (block >= 2) src = boxReduce(src, block);
  if (width >= src.width && height >= src.height) return src;

  const h = weights(src.width, width);
  const mid = new Float32Array(width * src.height * 3);
  for (let y = 0, o = 0; y < src.height; y++) {
    const row = y * src.width * 4;
    for (let x = 0; x < width; x++, o += 3) {
      let r = 0, g = 0, b = 0;
      for (let t = 0, wi = x * h.taps; t < h.taps; t++, wi++) {
        const sx = h.start[x] + t;
        const p = row + (sx < 0 ? 0 : sx >= src.width ? src.width - 1 : sx) * 4;
        const f = h.w[wi];
        r += src.data[p] * f; g += src.data[p + 1] * f; b += src.data[p + 2] * f;
      }
      mid[o] = r; mid[o + 1] = g; mid[o + 2] = b;
    }
  }
  const v = weights(src.height, height);
  const data = new Uint8ClampedArray(width * height * 4);
  const sum = new Float32Array(width * 3);
  for (let y = 0; y < height; y++) {
    sum.fill(0);
    for (let t = 0; t < v.taps; t++) {
      const f = v.w[y * v.taps + t];
      if (f === 0) continue;
      const row = Math.min(src.height - 1, Math.max(0, v.start[y] + t)) * width * 3;
      for (let i = 0; i < sum.length; i++) sum[i] += mid[row + i] * f;
    }
    for (let x = 0, i = 0, o = y * width * 4; x < width; x++, o += 4) {
      data[o] = sum[i++]; data[o + 1] = sum[i++]; data[o + 2] = sum[i++]; data[o + 3] = 255;
    }
  }
  return { data, width, height };
}

/** Shrink a black-and-white picture, keeping it black and white. */
export function shrinkBits(bits: Uint8Array, width: number, height: number, toW: number, toH: number): Uint8Array {
  const out = new Uint8Array(toW * toH);
  for (let y = 0, o = 0; y < toH; y++) {
    const y0 = Math.floor((y * height) / toH);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / toH));
    for (let x = 0; x < toW; x++, o++) {
      const x0 = Math.floor((x * width) / toW);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / toW));
      let ink = 0;
      for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) ink += bits[sy * width + sx];
      // Slightly under half, so thin strokes survive.
      out[o] = ink * 5 >= (y1 - y0) * (x1 - x0) * 2 ? 1 : 0;
    }
  }
  return out;
}

export interface PixelFacts {
  /** Red, green and blue agree closely enough to store one channel. */
  gray: boolean;
  /** They agree exactly. */
  exactGray: boolean;
  /** Up to 256 colours as RGB triples, or null when there are more. */
  palette: Uint8Array | null;
}

export function inspectPixels({ data }: Pixels): PixelFacts {
  let spread = 0;
  const seen = new Map<number, number>();
  let last = -1;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const color = (r << 16) | (g << 8) | b;
    if (color === last) continue;
    last = color;
    const d = Math.max(r, g, b) - Math.min(r, g, b);
    if (d > spread) spread = d;
    if (seen.size <= 256) seen.set(color, seen.size);
    else if (spread > 12) break;
  }
  let palette: Uint8Array | null = null;
  if (seen.size <= 256) {
    palette = new Uint8Array(seen.size * 3);
    let i = 0;
    for (const c of [...seen.keys()].sort((a, b) => a - b)) {
      palette[i++] = c >> 16; palette[i++] = (c >> 8) & 255; palette[i++] = c & 255;
    }
  }
  return { gray: spread <= 12, exactGray: spread === 0, palette };
}

/** Strongest Flate available. Very large inputs use a faster setting that loses under 1%. */
export function deflate(data: Uint8Array): Uint8Array {
  return pako.deflate(data, { level: data.length > 12_000_000 ? 6 : 9, memLevel: 9 });
}

export interface PackedPixels {
  bytes: Uint8Array;
  bits: number;
  /** Channels stored per pixel. */
  colors: number;
  /** Rows carry PNG prediction. */
  predicted: boolean;
  palette?: Uint8Array;
}

/** Store pixels without loss: a palette when there are few colours, else PNG-style prediction. */
export function packLossless(px: Pixels, facts: PixelFacts, gray: boolean): PackedPixels {
  const { data, width, height } = px;
  if (facts.palette && facts.palette.length <= (gray ? 16 : 256) * 3) {
    const { palette } = facts;
    const count = palette.length / 3;
    const bits = count <= 2 ? 1 : count <= 4 ? 2 : count <= 16 ? 4 : 8;
    const index = new Map<number, number>();
    for (let i = 0; i < count; i++) index.set((palette[i * 3] << 16) | (palette[i * 3 + 1] << 8) | palette[i * 3 + 2], i);
    const stride = Math.ceil((width * bits) / 8);
    const rows = new Uint8Array(stride * height);
    for (let y = 0, p = 0; y < height; y++) {
      for (let x = 0, bit = 0; x < width; x++, p += 4, bit += bits) {
        const v = index.get((data[p] << 16) | (data[p + 1] << 8) | data[p + 2])!;
        rows[y * stride + (bit >> 3)] |= v << (8 - bits - (bit & 7));
      }
    }
    return { bytes: deflate(rows), bits, colors: 1, predicted: false, palette: gray ? palette.filter((_, i) => i % 3 === 0) : palette };
  }

  const colors = gray ? 1 : 3;
  const stride = width * colors;
  const out = new Uint8Array((stride + 1) * height);
  let above = new Uint8Array(stride);
  let row = new Uint8Array(stride);
  const tries = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    for (let x = 0, p = y * width * 4, o = 0; x < width; x++, p += 4) {
      row[o++] = data[p];
      if (colors === 3) { row[o++] = data[p + 1]; row[o++] = data[p + 2]; }
    }
    const cost = [0, 0, 0, 0, 0];
    for (let i = 0; i < stride; i++) {
      const v = row[i];
      const a = i >= colors ? row[i - colors] : 0;
      const b = above[i];
      const c = i >= colors ? above[i - colors] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      tries[0][i] = v;
      tries[1][i] = v - a;
      tries[2][i] = v - b;
      tries[3][i] = v - ((a + b) >> 1);
      tries[4][i] = v - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      for (let f = 0; f < 5; f++) { const t = tries[f][i]; cost[f] += t < 128 ? t : 256 - t; }
    }
    const best = cost.indexOf(Math.min(...cost));
    out[y * (stride + 1)] = best;
    out.set(tries[best], y * (stride + 1) + 1);
    [above, row] = [row, above];
  }
  return { bytes: deflate(out), bits: 8, colors, predicted: true };
}
