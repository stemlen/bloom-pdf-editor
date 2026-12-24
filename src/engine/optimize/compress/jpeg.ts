/**
 * JPEG writing. MozJPEG (WebAssembly, runs on the device) makes files clearly
 * smaller than the browser's own encoder at the same quality; the browser's is
 * the fallback if it can't be loaded.
 */

import type { Pixels } from './pixels';

interface MozJpeg {
  encode(data: Uint8ClampedArray, width: number, height: number, options: Record<string, number | boolean>): Uint8Array;
}

let readWasm = async (): Promise<Uint8Array> => {
  const res = await fetch('/codecs/mozjpeg_enc.wasm');
  if (!res.ok) throw new Error(`Couldn't load the JPEG encoder (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
};
/** Tests read the file from disk. */
export function setJpegEncoderReader(read: typeof readWasm): void { readWasm = read; }

let loading: Promise<MozJpeg | null> | null = null;
function mozjpeg(): Promise<MozJpeg | null> {
  loading ??= (async () => {
    try {
      const [{ default: create }, wasmBinary] = await Promise.all([
        import('@jsquash/jpeg/codec/enc/mozjpeg_enc.js'),
        readWasm(),
      ]);
      return (await create({ noInitialRun: true, wasmBinary } as never)) as unknown as MozJpeg;
    } catch (e) {
      console.warn('[Compress] Using the browser JPEG encoder:', e);
      return null;
    }
  })();
  return loading;
}

const OPTIONS = {
  baseline: false, arithmetic: false, progressive: true, optimize_coding: true, smoothing: 0,
  quant_table: 3, trellis_multipass: false, trellis_opt_zero: false, trellis_opt_table: false, trellis_loops: 1,
  auto_subsample: true, chroma_subsample: 2, separate_chroma_quality: false, chroma_quality: 75,
};

export async function encodeJpeg(px: Pixels, quality: number, gray: boolean): Promise<Uint8Array | null> {
  const encoder = await mozjpeg();
  if (encoder) {
    // The result is a view of the encoder's memory: copy it out.
    return encoder.encode(px.data, px.width, px.height, { ...OPTIONS, quality, color_space: gray ? 1 : 3 }).slice();
  }
  // Browser encoders always write three channels.
  if (gray || typeof OffscreenCanvas === 'undefined') return null;
  const canvas = new OffscreenCanvas(px.width, px.height);
  canvas.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(px.data), px.width, px.height), 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality / 100 });
  return blob.type === 'image/jpeg' ? new Uint8Array(await blob.arrayBuffer()) : null;
}

/**
 * Remove what a PDF never uses from a JPEG: camera data, previews, colour
 * profiles, editing history, and anything after the picture. The picture itself
 * is byte-for-byte the same. Returns the input when there is nothing to remove.
 */
export function stripJpeg(b: Uint8Array): Uint8Array {
  if (b[0] !== 0xff || b[1] !== 0xd8) return b;
  const keep: Uint8Array[] = [b.subarray(0, 2)];
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return b;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd9) { keep.push(b.subarray(i, i + 2)); i = -1; break; }
    const end = i + 2 + ((b[i + 2] << 8) | b[i + 3]);
    if (end > b.length) return b;
    // APP0 and Adobe's APP14 say how colours are coded; the other APPn and comments don't matter.
    const extra = (marker > 0xe0 && marker <= 0xef && marker !== 0xee) || marker === 0xfe;
    let stop = end;
    if (marker === 0xda) {
      while (stop + 1 < b.length && !(b[stop] === 0xff && b[stop + 1] !== 0 && !(b[stop + 1] >= 0xd0 && b[stop + 1] <= 0xd7))) stop++;
      if (stop + 1 >= b.length) return b;
    }
    if (!extra) keep.push(b.subarray(i, stop));
    i = stop;
  }
  if (i !== -1) return b;
  const total = keep.reduce((n, k) => n + k.length, 0);
  if (total >= b.length) return b;
  const out = new Uint8Array(total);
  let o = 0;
  for (const k of keep) { out.set(k, o); o += k.length; }
  return out;
}
