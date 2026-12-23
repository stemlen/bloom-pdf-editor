/** Images for the Word file: JPEGs pass through untouched, everything else becomes PNG. */

import pako from 'pako';
import type { ImageItem } from '../../content/interpreter';
import { getResource } from '../../parser/parser';
import { decodeImage } from '../../render/image-decoder';
import { PDFStream, type PDFObject, type PDFPageInfo } from '../../types';
import { crc32 } from './zip';
import type { Media } from './model';

export async function mediaFor(item: ImageItem, page: PDFPageInfo, objects: Map<string, PDFObject>): Promise<Media | null> {
  const stream = getResource(page.resources, 'XObject', item.name, objects);
  if (!(stream instanceof PDFStream)) return null;
  return streamToMedia(stream, objects);
}

const cache = new WeakMap<PDFStream, Promise<Media | null>>();
let nextKey = 1;

function streamToMedia(stream: PDFStream, objects: Map<string, PDFObject>): Promise<Media | null> {
  let job = cache.get(stream);
  if (!job) {
    job = convert(stream, objects).catch((err) => {
      console.warn('[docx] Skipped an image:', err);
      return null;
    });
    cache.set(stream, job);
  }
  return job;
}

async function convert(stream: PDFStream, objects: Map<string, PDFObject>): Promise<Media | null> {
  const key = `image${nextKey++}`;
  const filters = stream.getFilters();
  const masked = stream.dict.has('SMask') || stream.dict.has('Mask') || stream.dict.has('Decode');
  if (/^DCT/.test(filters[filters.length - 1] ?? '') && !masked) {
    const bytes = stream.getBytes();
    // Word shows CMYK JPEGs from PDFs with inverted colours: decode those.
    if (jpegComponents(bytes) !== 4 && jpegComponents(bytes) !== 0) return { bytes, ext: 'jpeg', key };
  }
  const image = await decodeImage(stream, objects);
  if (!image || image.width <= 0 || image.height <= 0) return null;
  return { bytes: encodePng(image.data, image.width, image.height), ext: 'png', key };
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

export function encodePng(rgba: Uint8ClampedArray, width: number, height: number): Uint8Array {
  let opaque = true;
  let grey = true;
  for (let i = 0; i < rgba.length && (opaque || grey); i += 4) {
    if (rgba[i + 3] !== 255) opaque = false;
    if (rgba[i] !== rgba[i + 1] || rgba[i] !== rgba[i + 2]) grey = false;
  }
  const channels = opaque ? (grey ? 1 : 3) : 4;
  const stride = width * channels + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    let o = y * stride + 1;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      for (let c = 0; c < channels; c++) raw[o++] = rgba[i + c];
    }
  }
  const head = new Uint8Array(13);
  const view = new DataView(head.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  head[8] = 8;
  head[9] = opaque ? (grey ? 0 : 2) : 6;
  const chunks = [chunk('IHDR', head), chunk('IDAT', pako.deflate(raw)), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(8 + chunks.reduce((n, c) => n + c.length, 0));
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let at = 8;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
