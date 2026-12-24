/**
 * Makes a PDF smaller: by a chosen amount, or to fit a chosen size at the best
 * quality that fits.
 *
 *   1. Everything that costs no quality: unused and duplicate objects, unused
 *      pictures and glyphs, better Flate, object streams, JPEG camera data.
 *   2. Pictures, one level for all of them (see levels.ts). For a size limit the
 *      level is searched for with real encodes, not guessed.
 *   3. Only if even the lowest level is too big: hidden structure is dropped.
 *
 * Text, vector drawings and links are never touched. Turning pages into
 * pictures is a separate, explicit choice (see workers/compress/client.ts).
 */

import {
  PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRef, PDFStream, type PDFDocumentData, type PDFObject,
} from '../../types';
import { resolveRef } from '../../parser/parser';
import { parseColorSpace } from '../../render/color-space';
import { serializeDocumentCompact } from '../../writer/serializer';
import { garbageCollect, rootsFromTrailer } from '../garbage-collect';
import { subsetFonts } from '../font-subsetter';
import { recompressStreams } from '../stream-recompress';
import { stripJpeg } from './jpeg';
import { PRESET_LEVELS, settingsAt, typicalBitsPerPixel, type CompressPreset, type PictureSettings } from './levels';
import { PictureStore, type PictureKind, type PictureRequest, type StoredPicture } from './picture';
import { findPlacements } from './placement';

/** Where pictures are encoded: this thread, or several workers. */
export interface PictureEncoder {
  open(key: string, stream: PDFStream, kind: PictureKind): void | Promise<void>;
  isSolid(key: string): Promise<boolean>;
  store(key: string, want: PictureRequest): Promise<StoredPicture | null>;
  /** Pictures that can be worked on at once. */
  readonly width: number;
}

export type CompressGoal = { level: number } | { maxBytes: number };

export interface CompressResult {
  bytes: Uint8Array;
  /** The size limit was met (always true without one). */
  fits: boolean;
  /** 0–100, or null when no picture lost any quality. */
  level: number | null;
  /** Settings behind `level`. */
  settings: PictureSettings | null;
  pictures: number;
  picturesChanged: number;
}

export interface CompressEstimate {
  presets: Record<CompressPreset, number>;
  /** Smallest size possible while text stays text. */
  smallest: number;
}

export type ProgressListener = (fraction: number) => void;

interface Picture {
  key: string;
  stream: PDFStream;
  kind: PictureKind;
  width: number;
  height: number;
  /** Size on the page in points; null if it isn't known. */
  drawn: { width: number; height: number } | null;
  /** Encoded sizes seen so far, by level. */
  seen: Map<number, number>;
}

/** Above 100: pictures stored again without loss. */
const LOSSLESS = 101;
const FLOOR = 0;
/** One-bit pictures need more resolution than tones to look the same. */
const BITS_DPI = 2;

async function inBatches<T>(items: T[], width: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(width, items.length)) }, async () => {
    while (next < items.length) await run(items[next++]);
  }));
}

/** Encodes on this thread. */
export class LocalEncoder extends PictureStore implements PictureEncoder {
  readonly width: number = 1;
}

export class PdfCompressor {
  private pictures: Picture[] = [];
  /** Bytes of the file that aren't picture data. */
  private rest = 0;
  private stored = new Map<string, Promise<StoredPicture | null>>();
  private storedBytes = 0;
  private slimmed = false;

  private constructor(private doc: PDFDocumentData, private encoder: PictureEncoder) {}

  /** Takes over `doc`: pass a copy (its objects are changed). */
  static async open(
    doc: PDFDocumentData, encoder: PictureEncoder, options: { pagesArePictures?: boolean; onProgress?: ProgressListener } = {},
  ): Promise<PdfCompressor> {
    const c = new PdfCompressor(doc, encoder);
    await c.prepare(options.pagesArePictures ?? false, options.onProgress ?? (() => {}));
    return c;
  }

  // ─── Changes that cost no quality ─────────────────────────────────────────

  private async prepare(pagesArePictures: boolean, onProgress: ProgressListener): Promise<void> {
    const { doc } = this;
    dropPrivateData(doc);
    const before = findPlacements(doc);
    if (before.complete) dropUnusedPictures(doc, before.usedNames);
    this.collect();
    onProgress(0.2);
    try { await subsetFonts(doc); } catch (e) { console.warn('[Compress] Kept the fonts whole:', e); }
    onProgress(0.4);
    await recompressStreams(doc.objects);
    onProgress(0.7);

    // Merging duplicates can replace streams, so sizes are read again.
    const { sizes } = findPlacements(doc);
    await this.findPictures(sizes, pagesArePictures);
    this.collect();
    this.pictures = this.pictures.filter((p) => doc.objects.has(p.key));
    onProgress(0.9);
    await this.measureRest();
    onProgress(1);
  }

  /** Remove unreachable objects and merge identical ones. */
  private collect(): void {
    const { doc } = this;
    const { objects } = garbageCollect(doc.objects, rootsFromTrailer(doc.xref.trailerDict), { deduplicateStreams: true });
    doc.objects.clear();
    for (const [k, v] of objects) doc.objects.set(k, v);
    // Merging rewrites dictionaries, so the page list must point at the new ones.
    for (const page of doc.pages) {
      const dict = doc.objects.get(page.ref.toKey());
      if (dict instanceof PDFDict) page.dict = dict;
      for (let node: PDFObject | undefined = page.dict, n = 0; node instanceof PDFDict && n < 50; n++) {
        const own = node.get('Resources');
        const resources: PDFObject | null = own ? resolveRef(own, doc.objects) : null;
        if (resources instanceof PDFDict) { page.resources = resources; break; }
        const parent: PDFObject | undefined = node.get('Parent');
        node = parent && resolveRef(parent, doc.objects);
      }
      const contents = page.dict.get('Contents');
      const list = contents instanceof PDFRef && !(doc.objects.get(contents.toKey()) instanceof PDFStream)
        ? doc.objects.get(contents.toKey()) : contents;
      page.contentRefs = (list instanceof PDFArray ? list.items : [list]).filter((r): r is PDFRef => r instanceof PDFRef);
    }
  }

  private async findPictures(sizes: Map<PDFStream, { width: number; height: number }>, pages: boolean): Promise<void> {
    const { objects } = this.doc;
    const fixed = new Set<PDFStream>();
    const maskOf = new Map<PDFStream, PDFStream[]>();
    const images: [string, PDFStream][] = [];
    for (const [key, obj] of objects) {
      if (!(obj instanceof PDFStream) || obj.dict.getName('Subtype') !== 'Image') continue;
      images.push([key, obj]);
      const soft = resolveRef(obj.dict.get('SMask') ?? null!, objects);
      if (soft instanceof PDFStream) {
        maskOf.set(soft, [...(maskOf.get(soft) ?? []), obj]);
        // Colours already mixed with a background must match their mask pixel for pixel.
        if (soft.dict.has('Matte')) { fixed.add(soft); fixed.add(obj); }
      }
      // Colour-key transparency depends on exact values; so does alpha inside a JPEG 2000.
      if (resolveRef(obj.dict.get('Mask') ?? null!, objects) instanceof PDFArray) fixed.add(obj);
      if ((obj.dict.getNumber('SMaskInData') ?? 0) > 0) fixed.add(obj);
    }

    for (const [key, stream] of images) {
      const filters = stream.getFilters();
      if (filters.length === 1 && /^DCT/.test(filters[0])) setData(stream, stripJpeg(stream.rawBytes));
      const width = stream.dict.getNumber('Width') ?? 0;
      const height = stream.dict.getNumber('Height') ?? 0;
      if (fixed.has(stream) || width < 8 || height < 8 || stream.rawBytes.length < 400) continue;
      const kind: PictureKind = maskOf.has(stream) ? 'mask' : isBits(stream, objects) ? 'bits' : pages ? 'page' : 'tone';
      if (kind === 'mask' && isBits(stream, objects)) continue;
      this.pictures.push({ key, stream, kind, width, height, drawn: sizes.get(stream) ?? null, seen: new Map() });
      await this.encoder.open(key, inlineCopy(stream, objects), kind);
    }

    // A mask that hides nothing is dead weight.
    const masks = this.pictures.filter((p) => p.kind === 'mask');
    await inBatches(masks, this.encoder.width, async (p) => {
      if (p.stream.dict.has('Decode') || !(await this.encoder.isSolid(p.key))) return;
      for (const owner of maskOf.get(p.stream) ?? []) owner.dict.delete('SMask');
    });
  }

  private async measureRest(): Promise<void> {
    const total = (await serializeDocumentCompact(this.doc)).length;
    this.rest = total - this.pictures.reduce((n, p) => n + p.stream.rawBytes.length, 0);
  }

  // ─── Pictures at a level ──────────────────────────────────────────────────

  private request(p: Picture, level: number): PictureRequest {
    if (level >= LOSSLESS) return { width: p.width, height: p.height, quality: null, losslessBonus: 1 };
    const { dpi, quality } = settingsAt(level);
    const limit = p.kind === 'bits' ? dpi * BITS_DPI : dpi;
    // Drawn size unknown: assume an ordinary 150 dpi.
    const drawn = p.drawn ?? { width: (p.width * 72) / 150, height: (p.height * 72) / 150 };
    let scale = Math.min(1, Math.max((drawn.width * limit) / 72 / p.width, (drawn.height * limit) / 72 / p.height));
    // Resampling by a hair only blurs.
    if (scale > 0.97) scale = 1;
    return {
      width: Math.max(Math.min(8, p.width), Math.round(p.width * scale)),
      height: Math.max(Math.min(8, p.height), Math.round(p.height * scale)),
      // Errors in transparency show as halos, so masks get more.
      quality: p.kind === 'mask' ? Math.min(95, quality + 15) : quality,
      losslessBonus: level >= 20 ? 1.15 : 1,
    };
  }

  /** The new version of a picture at a level, or null to leave it as it is. */
  private async at(p: Picture, level: number): Promise<StoredPicture | null> {
    const want = this.request(p, level);
    const id = [p.key, want.width, want.height, want.quality, want.losslessBonus].join('|');
    let job = this.stored.get(id);
    if (!job) {
      job = this.encoder.store(p.key, want);
      // Keep results for the next try, within reason.
      if (this.storedBytes > 250_000_000) { this.stored.clear(); this.storedBytes = 0; }
      this.stored.set(id, job);
      job.then((s) => { this.storedBytes += s?.bytes.length ?? 0; }, () => this.stored.delete(id));
    }
    const s = await job;
    p.seen.set(level, s?.bytes.length ?? Infinity);
    const now = p.stream.rawBytes.length;
    // A second round of JPEG loss has to be worth it.
    return s && s.bytes.length < now * (s.lossless ? 1 : 0.92) ? s : null;
  }

  private async sizeAt(level: number, onProgress: ProgressListener, pictures = this.pictures): Promise<number> {
    let total = 0;
    let done = 0;
    // Big ones first, so the workers finish together.
    const order = [...pictures].sort((a, b) => b.width * b.height - a.width * a.height);
    await inBatches(order, this.encoder.width, async (p) => {
      // Awaited first: `total += await …` would lose what other pictures added meanwhile.
      const stored = await this.at(p, level);
      total += stored?.bytes.length ?? p.stream.rawBytes.length;
      onProgress(++done / order.length);
    });
    return total;
  }

  /** Expected bytes for a level, from formulas corrected by what has been encoded so far. */
  private predict(level: number): number {
    const guess = (p: Picture, l: number) => {
      const w = this.request(p, l);
      return (w.width * w.height * (p.kind === 'bits' ? 0.05 : typicalBitsPerPixel(w.quality ?? 95))) / 8;
    };
    const correction = (p: Picture): number | null => {
      let best: number | null = null;
      for (const [l, size] of p.seen) {
        if (l < LOSSLESS && size !== Infinity && (best === null || Math.abs(l - level) < Math.abs(best - level))) best = l;
      }
      return best === null ? null : p.seen.get(best)! / guess(p, best);
    };
    const known = this.pictures.map(correction);
    let weight = 0;
    let sum = 0;
    this.pictures.forEach((p, i) => {
      const k = known[i];
      if (k !== null) { const g = guess(p, level); weight += g; sum += g * k; }
    });
    const typical = weight > 0 ? sum / weight : 1;
    return this.pictures.reduce((n, p, i) => n + Math.min(p.stream.rawBytes.length, guess(p, level) * (known[i] ?? typical)), 0);
  }

  /** A few pictures that stand for the rest: evenly spread by size. */
  private sample(count: number): Picture[] {
    if (this.pictures.length <= count) return this.pictures;
    const order = [...this.pictures].sort((a, b) => b.stream.rawBytes.length - a.stream.rawBytes.length);
    return Array.from({ length: count }, (_, i) => order[Math.floor((i * order.length) / count)]);
  }

  /** Highest level whose pictures fit in `budget` bytes, or null when none does. */
  private async search(budget: number, onProgress: ProgressListener): Promise<number | null> {
    let pass = 0;
    const step: ProgressListener = (f) => onProgress(1 - 0.6 ** (pass + f));
    const now = this.pictures.reduce((n, p) => n + p.stream.rawBytes.length, 0);
    if (budget <= 0) return null;
    if (budget > now * 0.7 && (await this.sizeAt(LOSSLESS, step)) <= budget) return LOSSLESS;
    pass++;

    const solve = () => {
      let low = FLOOR;
      let high = 100;
      while (high - low > 0.25) {
        const mid = (low + high) / 2;
        if (this.predict(mid) <= budget * 0.99) low = mid; else high = mid;
      }
      return Math.round(low * 4) / 4;
    };
    if (this.pictures.length > 16) {
      await this.sizeAt(solve(), step, this.sample(8));
      pass++;
    }

    const pixels = this.pictures.reduce((n, p) => n + p.width * p.height, 0);
    const closeEnough = pixels > 150_000_000 ? 0.93 : 0.97;
    let best: number | null = null;
    let low = FLOOR;
    let high = 100.25;
    for (let i = 0; i < 9; i++, pass++) {
      let level = solve();
      if (best !== null && level <= low) level = low + (high - low) / 4;
      if (level >= high) level = low + (high - low) * 0.75;
      level = Math.max(FLOOR, Math.round(level * 4) / 4);
      if (best !== null && (level <= low || level >= high)) break;
      const size = await this.sizeAt(level, step);
      if (size <= budget) {
        best = low = level;
        if (size >= budget * closeEnough || level >= 100) break;
      } else {
        if (level === FLOOR) return null;
        high = level;
      }
    }
    if (best === null && (await this.sizeAt(FLOOR, step)) <= budget) best = FLOOR;
    return best;
  }

  // ─── Results ──────────────────────────────────────────────────────────────

  private async build(level: number, onProgress: ProgressListener = () => {}): Promise<CompressResult> {
    const objects = new Map(this.doc.objects);
    let done = 0;
    let changed = 0;
    let lossy = false;
    await inBatches(this.pictures, this.encoder.width, async (p) => {
      const s = await this.at(p, level);
      if (s) {
        objects.set(p.key, withPicture(p.stream, s, this.doc.objects));
        changed++;
        lossy ||= !s.lossless;
      }
      onProgress(++done / this.pictures.length);
    });
    const bytes = await serializeDocumentCompact({ ...this.doc, objects });
    return {
      bytes, fits: true, level: lossy ? Math.min(100, level) : null, settings: lossy ? settingsAt(level) : null,
      pictures: this.pictures.length, picturesChanged: changed,
    };
  }

  async compress(goal: CompressGoal, onProgress: ProgressListener = () => {}): Promise<CompressResult> {
    if ('level' in goal) return this.build(goal.level, onProgress);
    const { maxBytes } = goal;
    let allowed = maxBytes;
    for (let round = 0; round < 4; round++) {
      const level = await this.search(allowed - this.rest, onProgress);
      if (level === null) break;
      const result = await this.build(level);
      if (result.bytes.length <= maxBytes) return result;
      allowed -= result.bytes.length - maxBytes + 64;
    }
    if (!this.slimmed) {
      const slim = await this.withoutStructure(() => this.compress(goal, onProgress));
      if (slim) return slim;
    }
    const smallest = await this.build(FLOOR);
    return { ...smallest, fits: smallest.bytes.length <= maxBytes };
  }

  /** Runs `work` with accessibility tags and metadata taken out, then puts them back for the next try. */
  private async withoutStructure<T>(work: () => Promise<T>): Promise<T | null> {
    const { doc, rest } = this;
    const kept = new Map(doc.objects);
    if (!dropStructure(doc)) return null;
    this.slimmed = true;
    try {
      this.collect();
      await this.measureRest();
      return await work();
    } finally {
      doc.objects.clear();
      for (const [k, v] of kept) doc.objects.set(k, v);
      this.rest = rest;
      this.slimmed = false;
    }
  }

  /** Expected sizes for the interface, from a handful of pictures. */
  async estimate(): Promise<CompressEstimate> {
    const some = this.sample(6);
    const at = async (level: number) => {
      const size = await this.sizeAt(level, () => {}, some);
      return this.rest + (some.length === this.pictures.length ? size : this.predict(level));
    };
    const small = await at(PRESET_LEVELS.small);
    const balanced = await at(PRESET_LEVELS.balanced);
    const high = await at(PRESET_LEVELS.high);
    return { presets: { small, balanced, high }, smallest: await at(FLOOR) };
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function setData(stream: PDFStream, bytes: Uint8Array): void {
  if (bytes === stream.rawBytes) return;
  stream.rawBytes = bytes;
  stream.decodedBytes = null;
  stream.dict.set('Length', new PDFNumber(bytes.length));
}

/** Previews and other programs' working data: never shown, sometimes most of the file. */
function dropPrivateData(doc: PDFDocumentData): void {
  for (const obj of doc.objects.values()) {
    const dict = obj instanceof PDFStream ? obj.dict : obj;
    if (!(dict instanceof PDFDict)) continue;
    dict.delete('PieceInfo');
    if (dict.getName('Type') === 'Page') dict.delete('Thumb');
  }
}

/** Accessibility tags and XMP metadata. Only given up when the size can't be reached otherwise. */
function dropStructure(doc: PDFDocumentData): boolean {
  const root = doc.xref.trailerDict.getRef('Root');
  const catalog = root && doc.objects.get(root.toKey());
  if (!root || !(catalog instanceof PDFDict)) return false;
  const kept = new PDFDict();
  const extras = new Set(['StructTreeRoot', 'MarkInfo', 'Metadata']);
  for (const [k, v] of catalog.entries()) if (!extras.has(k)) kept.set(k, v);
  if ([...kept.keys()].length === [...catalog.keys()].length) return false;
  doc.objects.set(root.toKey(), kept);
  return true;
}

/** Pages cut from a larger file often still carry all of its pictures. */
function dropUnusedPictures(doc: PDFDocumentData, usedNames: Map<PDFDict, Set<string>>): void {
  for (const [resources, names] of usedNames) {
    const ref = resources.get('XObject');
    const xobjects = ref && resolveRef(ref, doc.objects);
    if (!(xobjects instanceof PDFDict)) continue;
    const kept = new PDFDict();
    let dropped = false;
    for (const [name, value] of xobjects.entries()) {
      if (names.has(name)) kept.set(name, value); else dropped = true;
    }
    // A new dictionary: the old one may be shared with something else.
    if (dropped) resources.set('XObject', kept);
  }
}

function isBits(stream: PDFStream, objects: Map<string, PDFObject>): boolean {
  const { dict } = stream;
  if (dict.getBool('ImageMask')) return true;
  const last = stream.getFilters().at(-1) ?? '';
  if (/^(DCT|JPX)/.test(last)) return false;
  if (dict.getNumber('BitsPerComponent') !== 1 && !/^(CCITT|CCF|JBIG2)/.test(last)) return false;
  const space = dict.get('ColorSpace');
  if (!space) return false;
  const { name, numComponents } = parseColorSpace(space, objects);
  return numComponents === 1 && name !== 'Indexed';
}

/** A copy without references, so it can be decoded on its own in a worker. */
function inlineCopy(stream: PDFStream, objects: Map<string, PDFObject>): PDFStream {
  const copy = (value: PDFObject, depth: number): PDFObject => {
    const v = resolveRef(value, objects);
    if (depth > 8) return v;
    if (v instanceof PDFArray) return new PDFArray(v.items.map((i) => copy(i, depth + 1)));
    if (v instanceof PDFDict) {
      const d = new PDFDict();
      for (const [k, x] of v.entries()) d.set(k, copy(x, depth + 1));
      return d;
    }
    if (v instanceof PDFStream) return new PDFStream(copy(v.dict, depth + 1) as PDFDict, v.rawBytes, v.decodedBytes);
    return v;
  };
  const dict = new PDFDict();
  for (const key of ['Width', 'Height', 'BitsPerComponent', 'ColorSpace', 'Decode', 'Filter', 'DecodeParms', 'ImageMask']) {
    const v = stream.dict.get(key);
    if (v) dict.set(key, copy(v, 0));
  }
  return new PDFStream(dict, stream.rawBytes, null);
}

function withPicture(old: PDFStream, s: StoredPicture, objects: Map<string, PDFObject>): PDFStream {
  const dict = new PDFDict();
  for (const [k, v] of old.dict.entries()) dict.set(k, v);
  dict.set('Width', new PDFNumber(s.width));
  dict.set('Height', new PDFNumber(s.height));
  dict.set('BitsPerComponent', new PDFNumber(s.bits));
  dict.set('Filter', new PDFName(s.filter));
  dict.set('Length', new PDFNumber(s.bytes.length));
  dict.delete('DecodeParms');
  if (s.predicted) {
    const parms = new PDFDict();
    parms.set('Predictor', new PDFNumber(15));
    parms.set('Colors', new PDFNumber(s.colors));
    parms.set('Columns', new PDFNumber(s.width));
    dict.set('DecodeParms', parms);
  }
  if (s.space !== 'keep') {
    dict.set('ColorSpace', new PDFName(s.space));
    dict.delete('Decode');
  } else if (!dict.has('ColorSpace') && !dict.getBool('ImageMask')) {
    dict.set('ColorSpace', new PDFName(s.colors === 1 ? 'DeviceGray' : 'DeviceRGB'));
  }
  if (s.palette) {
    let base = dict.get('ColorSpace') ?? new PDFName('DeviceRGB');
    if (base instanceof PDFRef && resolveRef(base, objects) instanceof PDFName) base = resolveRef(base, objects);
    const channels = s.palette.length;
    const perColor = s.space === 'DeviceGray' ? 1 : parseColorSpace(base, objects).numComponents;
    const hex = Array.from(s.palette, (v) => v.toString(16).padStart(2, '0')).join('');
    dict.set('ColorSpace', new PDFArray([new PDFName('Indexed'), base, new PDFNumber(channels / perColor - 1), new PDFHexString(hex)]));
  }
  return new PDFStream(dict, s.bytes);
}
