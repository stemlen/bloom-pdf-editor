/** Images for the Word file: JPEGs pass through untouched, everything else becomes PNG. */

import pako from 'pako';
import type { ImageItem } from '../../content/interpreter';
import { getResource } from '../../parser/parser';
import { decodeImage, jpegComponents } from '../../render/image-decoder';
import { PDFStream, type PDFObject, type PDFPageInfo } from '../../types';
import { crc32 } from './zip';
import type { Media } from './model';

export async function mediaFor(item: ImageItem, page: PDFPageInfo, objects: Map<string, PDFObject>): Promise<Media | null> {
  const stream = getResource(page.resources, 'XObject', item.name, objects);
  if (!(stream instanceof PDFStream)) return null;
  return streamToMedia(stream, objects, item);
}

type Paint = Pick<ImageItem, 'fillColor' | 'fillAlpha'>;

/** Per image, one result for each colour and opacity it is painted with. */
const cache = new WeakMap<PDFStream, Map<string, Promise<Media | null>>>();
let nextKey = 1;

function streamToMedia(stream: PDFStream, objects: Map<string, PDFObject>, paint: Paint): Promise<Media | null> {
  const stencil = String(stream.dict.get('ImageMask') ?? stream.dict.get('IM') ?? '') !== '';
  const look = `${stencil ? paint.fillColor?.join() : ''}/${paint.fillAlpha ?? 1}`;
  let jobs = cache.get(stream);
  if (!jobs) cache.set(stream, jobs = new Map());
  let job = jobs.get(look);
  if (!job) {
    job = convert(stream, objects, paint).catch((err) => {
      console.warn('[docx] Skipped an image:', err);
      return null;
    });
    jobs.set(look, job);
  }
  return job;
}

async function convert(stream: PDFStream, objects: Map<string, PDFObject>, paint: Paint): Promise<Media | null> {
  const key = `image${nextKey++}`;
  const filters = stream.getFilters();
  const alpha = paint.fillAlpha ?? 1;
  const masked = alpha < 1 || stream.dict.has('SMask') || stream.dict.has('Mask') || stream.dict.has('Decode');
  if (/^DCT/.test(filters[filters.length - 1] ?? '') && !masked) {
    const bytes = stream.getBytes();
    // Word shows CMYK JPEGs from PDFs with inverted colours: decode those.
    if (jpegComponents(bytes) !== 4 && jpegComponents(bytes) !== 0) return { bytes, ext: 'jpeg', key };
  }
  const image = await decodeImage(stream, objects);
  if (!image || image.width <= 0 || image.height <= 0) return null;
  let data = image.data;
  const tint = image.stencil ? paint.fillColor?.map((c) => Math.round(c * 255)) : undefined;
  if (tint || alpha < 1) {
    data = new Uint8ClampedArray(data);
    for (let i = 0; i < data.length; i += 4) {
      if (tint) { data[i] = tint[0]; data[i + 1] = tint[1]; data[i + 2] = tint[2]; }
      data[i + 3] *= alpha;
    }
  }
  return { bytes: encodePng(data, image.width, image.height), ext: 'png', key };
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
