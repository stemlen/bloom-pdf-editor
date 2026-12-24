/**
 * One picture, stored again in the best way for a wanted size and quality.
 * Runs in the image workers; keeps recently decoded pictures so trying another
 * level is quick.
 */

import { PDFStream } from '../../types';
import { applyFilters } from '../../parser/filters';
import { decodeBits, decodeForStorage, type StorablePixels } from '../../render/image-decoder';
import { encodeJbig2 } from './jbig2';
import { encodeJpeg } from './jpeg';
import { inspectPixels, packLossless, shrink, shrinkBits, type PixelFacts } from './pixels';

/**
 * bits: one-bit scans and stencils. mask: transparency. page: a whole page that
 * was drawn as a picture. tone: everything else.
 */
export type PictureKind = 'bits' | 'tone' | 'mask' | 'page';

export interface PictureRequest {
  width: number;
  height: number;
  /** JPEG quality; null stores the picture without loss at its full size. */
  quality: number | null;
  /** How much bigger a lossless copy may be and still win over a JPEG (it has no artefacts). */
  losslessBonus: number;
}

/** A replacement for an image's data, or null when there is nothing better than what the file has. */
export interface StoredPicture {
  bytes: Uint8Array;
  width: number;
  height: number;
  filter: 'DCTDecode' | 'FlateDecode' | 'JBIG2Decode';
  bits: number;
  colors: number;
  predicted: boolean;
  /** 'keep' leaves the colour space (and /Decode) alone. */
  space: 'keep' | 'DeviceGray' | 'DeviceRGB';
  palette?: Uint8Array;
  lossless: boolean;
}

interface Entry {
  stream: PDFStream;
  kind: PictureKind;
  decoding?: Promise<Decoded>;
  lossless?: StoredPicture | null;
}

type Bits = { data: Uint8Array | Uint8ClampedArray; width: number; height: number };
interface Decoded {
  pixels: StorablePixels | null;
  facts: PixelFacts | null;
  bits: Bits | null;
  /** In pixels. */
  size: number;
}

async function decodePicture({ stream: { dict, rawBytes }, kind }: Entry): Promise<Decoded> {
  const nothing: Decoded = { pixels: null, facts: null, bits: null, size: 0 };
  try {
    const stream = new PDFStream(dict, rawBytes);
    stream.decodedBytes = await applyFilters(rawBytes, stream.getFilters(), stream.getDecodeParams());
    if (kind === 'bits') {
      const bits = await decodeBits(stream, new Map());
      return bits ? { ...nothing, bits, size: bits.width * bits.height } : nothing;
    }
    const pixels = await decodeForStorage(stream, new Map());
    if (!pixels) return nothing;
    const facts = inspectPixels(pixels);
    // Three-channel /Decode values can't follow a picture that becomes grey.
    if (pixels.keepsSpace && !pixels.gray && dict.has('Decode')) facts.gray = facts.exactGray = false;
    return { pixels, facts, bits: null, size: pixels.width * pixels.height };
  } catch (e) {
    console.warn('[Compress] Left an unreadable picture as it was:', e);
    return nothing;
  }
}

/** Decoded pictures kept per worker, in pixels (4 bytes each). */
const KEEP_PIXELS = 30_000_000;

export class PictureStore {
  private entries = new Map<string, Entry>();
  private recent = new Map<string, number>();

  /** `stream` needs its colour space and parameters inline; only its raw bytes are used. */
  open(key: string, stream: PDFStream, kind: PictureKind): void {
    this.entries.set(key, { stream, kind });
  }

  /** Decoded once, however many callers ask at the same time. */
  private async decoded(key: string): Promise<Decoded> {
    const entry = this.entries.get(key);
    if (!entry) throw new Error(`Unknown picture ${key}`);
    const decoded = await (entry.decoding ??= decodePicture(entry));
    this.recent.delete(key);
    this.recent.set(key, decoded.size);
    let total = 0;
    for (const n of this.recent.values()) total += n;
    for (const [old, n] of this.recent) {
      if (total <= KEEP_PIXELS || old === key) break;
      this.recent.delete(old);
      total -= n;
      this.entries.get(old)!.decoding = undefined;
    }
    return decoded;
  }

  /** Is a transparency mask solid, so that the picture doesn't need it? */
  async isSolid(key: string): Promise<boolean> {
    const { pixels, facts } = await this.decoded(key);
    return !!pixels && facts?.palette?.length === 3 && facts.palette[0] === 255;
  }

  async store(key: string, want: PictureRequest): Promise<StoredPicture | null> {
    const { pixels, facts, bits } = await this.decoded(key);
    const entry = this.entries.get(key)!;
    if (entry.kind === 'bits') return bits ? storeBits(bits, want) : null;
    if (!pixels || !facts) return null;

    const gray = pixels.gray || facts.gray;
    const space = pixels.keepsSpace && gray === pixels.gray ? 'keep' : gray ? 'DeviceGray' : 'DeviceRGB';
    const lossless = this.lossless(entry, pixels, facts, want.quality === null);
    if (want.quality === null) return lossless;

    const small = shrink(pixels, want.width, want.height);
    const bytes = await encodeJpeg(small, want.quality, gray);
    if (!bytes) return lossless;
    if (entry.kind === 'page' && gray) {
      const ink = inkOf(pixels);
      // Black text on white: pure black and white at twice the resolution is crisper than a JPEG.
      const crisp = ink && storeBits({ data: ink, width: pixels.width, height: pixels.height }, {
        ...want, width: Math.min(pixels.width, want.width * 2), height: Math.min(pixels.height, want.height * 2),
      });
      if (crisp && crisp.bytes.length <= bytes.length) return { ...crisp, space, lossless: false };
    }
    if (lossless && lossless.bytes.length <= bytes.length * want.losslessBonus) return lossless;
    return {
      bytes, width: small.width, height: small.height, filter: 'DCTDecode', bits: 8, colors: gray ? 1 : 3,
      predicted: false, space, lossless: false,
    };
  }

  private lossless(entry: Entry, pixels: StorablePixels, facts: PixelFacts, wanted: boolean): StoredPicture | null {
    if (entry.lossless !== undefined) return entry.lossless;
    // Already stored with loss: a lossless copy would only be bigger.
    if (/^(DCT|JPX)/.test(entry.stream.getFilters().at(-1) ?? '')) return entry.lossless = null;
    // Photos don't shrink without loss, and trying is slow. Their data is already close to its raw size.
    const bitsPerPixel = (entry.stream.rawBytes.length * 8) / (pixels.width * pixels.height);
    const raw = !entry.stream.getFilters().some((f) => /^(Fl|LZW|RunLength|RL)/.test(f));
    if (!wanted && !raw && bitsPerPixel > (pixels.gray ? 3 : 6)) return null;

    const gray = pixels.gray || facts.exactGray;
    const space = pixels.keepsSpace && gray === pixels.gray ? 'keep' : gray ? 'DeviceGray' : 'DeviceRGB';
    const common = { width: pixels.width, height: pixels.height, lossless: true, space } as const;
    const { palette } = facts;
    if (gray && palette && [...palette].every((v) => v === 0 || v === 255)) {
      // Pure black and white saved as grey or colour.
      const ink = new Uint8Array(pixels.width * pixels.height);
      for (let i = 0; i < ink.length; i++) ink[i] = pixels.data[i * 4] ? 0 : 1;
      return entry.lossless = {
        ...common, bytes: encodeJbig2(ink, pixels.width, pixels.height), filter: 'JBIG2Decode', bits: 1, colors: 1, predicted: false,
      };
    }
    // Masks can't have a palette, and one over the image's own colours would ignore its /Decode.
    const decoded = pixels.keepsSpace && entry.stream.dict.has('Decode');
    const packed = packLossless(pixels, decoded || entry.kind === 'mask' ? { ...facts, palette: null } : facts, gray);
    return entry.lossless = { ...common, ...packed, filter: 'FlateDecode' };
  }
}

/** Black (0) and white (1) of a page that is only dark ink on white; null if it has tones worth keeping. */
function inkOf({ data, width, height }: StorablePixels): Uint8Array | null {
  const bits = new Uint8Array(width * height);
  let dark = 0;
  let middle = 0;
  for (let i = 0; i < bits.length; i++) {
    const v = data[i * 4];
    if (v < 70) dark++;
    else if (v < 235) middle++;
    bits[i] = v < 150 ? 0 : 1;
  }
  return dark < bits.length * 0.3 && middle < dark * 1.2 + bits.length * 0.002 ? bits : null;
}

function storeBits(
  { data, width, height }: { data: Uint8Array | Uint8ClampedArray; width: number; height: number }, want: PictureRequest,
): StoredPicture {
  let ink: Uint8Array = new Uint8Array(width * height);
  for (let i = 0; i < ink.length; i++) ink[i] = data[i] ? 0 : 1;
  const smaller = want.quality !== null && want.width < width && want.height < height;
  if (smaller) {
    ink = shrinkBits(ink, width, height, want.width, want.height);
    ({ width, height } = want);
  }
  return {
    bytes: encodeJbig2(ink, width, height), width, height, filter: 'JBIG2Decode', bits: 1, colors: 1,
    predicted: false, space: 'keep', lossless: !smaller,
  };
}
