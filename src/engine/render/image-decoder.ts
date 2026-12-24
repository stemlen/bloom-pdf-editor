/**
 * PDF Image Decoder
 *
 * Turns image XObjects into RGBA pixels: every filter (JPEG, JPEG 2000, CCITT
 * fax, JBIG2 and plain samples), every depth (1–16 bits), any colour space,
 * and transparency from /SMask, /Mask (stencil or colour key) and stencil images.
 */

import { PDFArray, PDFDict, PDFName, PDFObject, PDFStream } from '../types';
import { resolveRef } from '../parser/parser';
import { parseColorSpace, type ColorSpace } from './color-space';
import { decodeCcitt, decodeJbig2, decodeJpegSamples, decodeJpx, type RawImage } from './image-codecs';

export interface DecodedImage {
  /** RGBA pixel data */
  data: Uint8ClampedArray;
  width: number;
  height: number;
  /** A stencil (/ImageMask): paint the opaque pixels in the current fill colour. */
  stencil?: boolean;
}

type Objects = Map<string, PDFObject>;

/** Decoded pictures are reused while a page is redrawn (zooming, editing). */
const recent = new Map<PDFStream, { raw: Uint8Array; image: DecodedImage }>();
const RECENT_PIXELS = 24_000_000;

/** Decode a PDF Image XObject into RGBA pixel data. Don't change the returned pixels. */
export async function decodeImage(
  imageStream: PDFStream, objects: Objects, { alpha = true }: { alpha?: boolean } = {},
): Promise<DecodedImage | null> {
  if (!alpha) return decode(imageStream, objects, false);
  const known = recent.get(imageStream);
  if (known && known.raw === imageStream.rawBytes) {
    recent.delete(imageStream);
    recent.set(imageStream, known);
    return known.image;
  }
  const image = await decode(imageStream, objects);
  if (image) {
    recent.set(imageStream, { raw: imageStream.rawBytes, image });
    let pixels = 0;
    for (const { image: i } of recent.values()) pixels += i.width * i.height;
    for (const [key, { image: i }] of recent) {
      if (pixels <= RECENT_PIXELS || key === imageStream) break;
      recent.delete(key);
      pixels -= i.width * i.height;
    }
  }
  return image;
}

async function decode(stream: PDFStream, objects: Objects, masks = true): Promise<DecodedImage | null> {
  const { dict } = stream;
  const width = dict.getNumber('Width') ?? dict.getNumber('W') ?? 0;
  const height = dict.getNumber('Height') ?? dict.getNumber('H') ?? 0;
  if (width <= 0 || height <= 0) return null;

  if (dict.getBool('ImageMask') ?? dict.getBool('IM') ?? false) return decodeStencil(stream, width, height, objects);

  const csObj = dict.get('ColorSpace') ?? dict.get('CS');
  const softMask = resolveRef(dict.get('SMask') ?? null!, objects);
  const mask = resolveRef(dict.get('Mask') ?? null!, objects);
  const keyed = !(softMask instanceof PDFStream) && mask instanceof PDFArray;

  let image: DecodedImage | null = null;
  if (/^DCT/.test(lastFilter(stream)) && !keyed && !decodeArray(dict)
    && [1, 3].includes(jpegComponents(stream.getBytes())) && plainColor(csObj, objects)) {
    image = await decodeJpegInBrowser(stream.getBytes());
  }
  image ??= await decodeSamples(stream, width, height, csObj, keyed ? (mask as PDFArray).asNumbers() : null, objects);
  if (!image) return null;

  if (!masks) return image;
  if (softMask instanceof PDFStream) {
    const alpha = await decode(softMask, objects);
    if (alpha) return withAlpha(image, alpha, 0, matteOf(softMask, csObj, objects));
  } else if (mask instanceof PDFStream) {
    const w = mask.dict.getNumber('Width') ?? 0;
    const h = mask.dict.getNumber('Height') ?? 0;
    const alpha = w > 0 && h > 0 ? await decodeStencil(mask, w, h, objects) : null;
    if (alpha) return withAlpha(image, alpha, 3, null);
  }
  return image;
}

const lastFilter = (stream: PDFStream) => stream.getFilters().at(-1) ?? '';

function decodeArray(dict: PDFDict): number[] | null {
  const arr = dict.getArray('Decode') ?? dict.getArray('D');
  return arr && arr.length >= 2 ? arr.asNumbers() : null;
}

/** Colour spaces whose JPEGs the browser shows correctly. */
function plainColor(cs: PDFObject | undefined, objects: Objects): boolean {
  if (!cs) return true;
  const { name, numComponents } = parseColorSpace(cs, objects);
  return (numComponents === 3 && name !== 'Lab') || name === 'DeviceGray' || name === 'CalGray' || /^ICC/.test(name);
}

function depthOf(dict: PDFDict): number {
  return dict.getNumber('BitsPerComponent') ?? dict.getNumber('BPC') ?? 8;
}

/** Undo the image filter. `bits` is the depth of the returned samples. */
async function readSamples(
  stream: PDFStream, width: number, height: number, cs: ColorSpace | null, objects: Objects,
): Promise<RawImage & { bits: number }> {
  const bytes = stream.getBytes();
  const params = resolveRef(
    (() => { const p = resolveRef(stream.dict.get('DecodeParms') ?? null!, objects); return p instanceof PDFArray ? p.get(p.length - 1) ?? null! : p; })(),
    objects,
  );
  const dict = params instanceof PDFDict ? params : null;
  switch (lastFilter(stream)) {
    case 'DCTDecode': case 'DCT': {
      const jpeg = await decodeJpegSamples(bytes, dict?.getNumber('ColorTransform') ?? -1);
      return { ...jpeg, bits: 8 };
    }
    case 'JPXDecode':
      return { ...(await decodeJpx(bytes, cs?.name === 'Indexed')), bits: 8 };
    case 'CCITTFaxDecode': case 'CCF':
      return { data: await decodeCcitt(bytes, width, height, dict), width, height, components: 1, bits: 1 };
    case 'JBIG2Decode': {
      const globals = resolveRef(dict?.get('JBIG2Globals') ?? null!, objects);
      return { data: await decodeJbig2(bytes, width, height, globals instanceof PDFStream ? globals.getBytes() : null), width, height, components: 1, bits: 1 };
    }
    default:
      return { data: bytes, width, height, components: cs?.numComponents ?? 1, bits: depthOf(stream.dict) };
  }
}

/** Samples of every row, most significant bit first; rows start on whole bytes. 16-bit values keep the high byte. */
function unpack({ data, width, height, components, bits }: RawImage & { bits: number }): Uint8Array | Uint8ClampedArray {
  if (bits === 8) return data;
  const perRow = width * components;
  const out = new Uint8Array(perRow * height);
  if (bits === 16) {
    for (let i = 0; i < out.length; i++) out[i] = data[i * 2] ?? 0;
    return out;
  }
  const stride = Math.ceil((perRow * bits) / 8);
  const top = (1 << bits) - 1;
  for (let y = 0, o = 0; y < height; y++) {
    const row = y * stride;
    for (let x = 0, bit = 0; x < perRow; x++, bit += bits) {
      out[o++] = ((data[row + (bit >> 3)] ?? 0) >> (8 - bits - (bit & 7))) & top;
    }
  }
  return out;
}

const DEVICE_BY_COMPONENTS: Record<number, ColorSpace> = {};
function deviceSpace(components: number): ColorSpace {
  return DEVICE_BY_COMPONENTS[components] ??= parseColorSpace(
    new PDFName(components >= 4 ? 'DeviceCMYK' : components >= 3 ? 'DeviceRGB' : 'DeviceGray'), new Map());
}

async function decodeSamples(
  stream: PDFStream, width: number, height: number, csObj: PDFObject | undefined, key: number[] | null, objects: Objects,
): Promise<DecodedImage | null> {
  let cs = csObj ? parseColorSpace(csObj, objects) : null;
  if (!cs && !/^(DCT|JPX)/.test(lastFilter(stream))) cs = deviceSpace(3);
  let raw: RawImage & { bits: number };
  try {
    raw = await readSamples(stream, width, height, cs, objects);
  } catch (e) {
    console.warn('[Image] Could not decode an image:', e);
    return null;
  }
  // JPEG 2000 can carry its own colours, with transparency as a further channel.
  const ownAlpha = lastFilter(stream) === 'JPXDecode' && !cs && (raw.components === 2 || raw.components === 4);
  if (!cs || cs.numComponents > raw.components) cs = deviceSpace(ownAlpha ? raw.components - 1 : raw.components);

  const samples = unpack(raw);
  const bits = Math.min(raw.bits, 8);
  const top = (1 << bits) - 1;
  const step = raw.components;
  const n = cs.numComponents;
  const decodeTo = decodeArray(stream.dict) ?? (cs.name === 'Indexed' ? [0, top] : null);
  const at = (c: number, v: number) => (decodeTo ? decodeTo[c * 2] + (v / top) * (decodeTo[c * 2 + 1] - decodeTo[c * 2]) : v / top);

  const total = raw.width * raw.height;
  const rgba = new Uint8ClampedArray(total * 4);
  if (n === 1) {
    const table = new Uint8ClampedArray((top + 1) * 3);
    for (let v = 0; v <= top; v++) table.set(cs.toRGB([at(0, v)]).map((c) => c * 255), v * 3);
    for (let i = 0, k = 0; i < total; i++, k += 4) {
      const t = (samples[i * step] ?? 0) * 3;
      rgba[k] = table[t]; rgba[k + 1] = table[t + 1]; rgba[k + 2] = table[t + 2]; rgba[k + 3] = 255;
    }
  } else if (n === 3 && cs.name === 'DeviceRGB' && bits === 8 && !decodeTo) {
    for (let i = 0, j = 0, k = 0; i < total; i++, j += step, k += 4) {
      rgba[k] = samples[j]; rgba[k + 1] = samples[j + 1]; rgba[k + 2] = samples[j + 2]; rgba[k + 3] = 255;
    }
  } else {
    const color: number[] = new Array(n);
    let last = -1;
    for (let i = 0, j = 0, k = 0; i < total; i++, j += step, k += 4) {
      // Neighbouring pixels are often the same colour.
      let same = last >= 0;
      for (let c = 0; same && c < n; c++) same = samples[j + c] === samples[last + c];
      if (same) {
        rgba[k] = rgba[k - 4]; rgba[k + 1] = rgba[k - 3]; rgba[k + 2] = rgba[k - 2];
      } else {
        for (let c = 0; c < n; c++) color[c] = at(c, samples[j + c] ?? 0);
        const [r, g, b] = cs.toRGB(color);
        rgba[k] = r * 255; rgba[k + 1] = g * 255; rgba[k + 2] = b * 255;
      }
      rgba[k + 3] = 255;
      last = j;
    }
  }
  if (ownAlpha) for (let i = 0; i < total; i++) rgba[i * 4 + 3] = samples[i * step + step - 1];

  if (key && key.length >= n * 2) {
    const shift = raw.bits === 16 ? 8 : 0;
    for (let i = 0; i < total; i++) {
      let hidden = true;
      for (let c = 0; hidden && c < n; c++) {
        const v = samples[i * step + c];
        hidden = v >= key[c * 2] >> shift && v <= key[c * 2 + 1] >> shift;
      }
      if (hidden) rgba[i * 4 + 3] = 0;
    }
  }
  return { data: rgba, width: raw.width, height: raw.height };
}

/** Stencils: a 0 sample paints (unless /Decode is [1 0]). */
async function decodeStencil(stream: PDFStream, width: number, height: number, objects: Objects): Promise<DecodedImage | null> {
  let samples: Uint8Array | Uint8ClampedArray;
  try {
    const raw = await readSamples(stream, width, height, null, objects);
    samples = unpack({ ...raw, bits: raw.bits === 8 && !/^(DCT|JPX)/.test(lastFilter(stream)) ? 1 : raw.bits });
  } catch (e) {
    console.warn('[Image] Could not decode a stencil image:', e);
    return null;
  }
  const paints = (decodeArray(stream.dict)?.[0] ?? 0) >= 1 ? 1 : 0;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) if ((samples[i] ? 1 : 0) === paints) rgba[i * 4 + 3] = 255;
  return { data: rgba, width, height, stencil: true };
}

function matteOf(softMask: PDFStream, cs: PDFObject | undefined, objects: Objects): number[] | null {
  const matte = softMask.dict.getArray('Matte')?.asNumbers();
  if (!matte) return null;
  return (cs ? parseColorSpace(cs, objects) : deviceSpace(matte.length)).toRGB(matte).map((v) => v * 255);
}

/** Combine colour with a mask of any size; `channel` is where `mask` keeps its opacity. */
function withAlpha(image: DecodedImage, mask: DecodedImage, channel: number, matte: number[] | null): DecodedImage {
  const width = Math.max(image.width, mask.width);
  const height = Math.max(image.height, mask.height);
  const out = image.width === width && image.height === height ? new Uint8ClampedArray(image.data) : new Uint8ClampedArray(width * height * 4);
  const smooth = mask.width < width || mask.height < height;
  const alphaAt = (x: number, y: number) => mask.data[(Math.min(mask.height - 1, y) * mask.width + Math.min(mask.width - 1, x)) * 4 + channel];
  for (let y = 0, k = 0; y < height; y++) {
    const sy = Math.floor((y * image.height) / height) * image.width;
    const my = Math.max(0, ((y + 0.5) * mask.height) / height - 0.5);
    const y0 = Math.floor(my);
    for (let x = 0; x < width; x++, k += 4) {
      if (out.length !== image.data.length) {
        const s = (sy + Math.floor((x * image.width) / width)) * 4;
        out[k] = image.data[s]; out[k + 1] = image.data[s + 1]; out[k + 2] = image.data[s + 2];
      }
      let a: number;
      if (smooth) {
        const mx = Math.max(0, ((x + 0.5) * mask.width) / width - 0.5);
        const x0 = Math.floor(mx);
        const fx = mx - x0;
        const fy = my - y0;
        a = (alphaAt(x0, y0) * (1 - fx) + alphaAt(x0 + 1, y0) * fx) * (1 - fy) + (alphaAt(x0, y0 + 1) * (1 - fx) + alphaAt(x0 + 1, y0 + 1) * fx) * fy;
      } else {
        a = mask.data[(y * mask.width + x) * 4 + channel];
      }
      if (matte && a > 0) for (let c = 0; c < 3; c++) out[k + c] = matte[c] + ((out[k + c] - matte[c]) * 255) / a;
      out[k + 3] = a;
    }
  }
  return { data: out, width, height };
}

/** Number of colour components in a JPEG, or 0 if it can't be read. */
export function jpegComponents(b: Uint8Array): number {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 0;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return b[i + 9];
    if (marker === 0xff || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += marker === 0xff ? 1 : 2; continue; }
    i += 2 + ((b[i + 2] << 8) | b[i + 3]);
  }
  return 0;
}

/** The browser's own decoder is the fastest; null when there is none (tests) or it refuses the file. */
async function decodeJpegInBrowser(bytes: Uint8Array): Promise<DecodedImage | null> {
  if (typeof createImageBitmap === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;
  try {
    // PDF ignores the JPEG's own rotation tag and colour profile.
    const bitmap = await createImageBitmap(new Blob([bytes as unknown as BlobPart], { type: 'image/jpeg' }), {
      imageOrientation: 'none', colorSpaceConversion: 'none', premultiplyAlpha: 'none',
    });
    const { width, height } = bitmap;
    const ctx = new OffscreenCanvas(width, height).getContext('2d');
    if (!ctx || width <= 0 || height <= 0) { bitmap.close(); return null; }
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    return { data: ctx.getImageData(0, 0, width, height).data, width, height };
  } catch {
    return null;
  }
}
