/**
 * Embedded fallback fonts.
 *
 * PDFs usually carry only the letters they use, so a typed letter is often
 * missing from the document's font. Instead of dropping to plain Helvetica, use
 * an open font with the same letter widths (Calibri → Carlito, Arial → Liberation
 * Sans, …) and embed it, so the letter looks right and shows in every reader.
 *
 * Files load on demand from /fonts (same origin). Until `loadFallbackFonts` has
 * run, `ensureEmbeddedFallback` returns null and callers use a standard font.
 */

import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRef,
  PDFStream,
  PDFString,
  type PDFPageInfo,
} from '../types';
import { resolveRef } from '../parser/parser';
import type { FontData } from './font-parser';
import { loadShaper, shapeText, type ShapedGlyph } from './shaper';
import { charCodeToGlyphId, getGlyphWidth, parseTTF, type TTFFont } from './truetype-parser';

export type FallbackFamily = 'sans' | 'serif' | 'mono' | 'carlito' | 'caladea' | 'devanagari';

export interface FallbackFace {
  key: string;
  bytes: Uint8Array;
  ttf: TTFFont;
}

const faces = new Map<string, FallbackFace>();
const loading = new Map<string, Promise<void>>();

/** Most of the bundled Latin fonts lack it. */
const RUPEE = '\u20b9';

export const DEVANAGARI = /[\u0900-\u097f\u1cd0-\u1cff\ua8e0-\ua8ff]/;

function faceKey(family: FallbackFamily, bold: boolean, italic: boolean): string {
  const style = family === 'devanagari' ? (bold ? '-bold' : '') : bold && italic ? '-bolditalic' : bold ? '-bold' : italic ? '-italic' : '';
  return family + style;
}

/** The bundled family whose letters match the PDF font best. */
export function fallbackFamilyFor(font: Pick<FontData, 'baseFont' | 'flags'> | null | undefined): FallbackFamily {
  const name = (font?.baseFont ?? '').replace(/^.*\+/, '').toLowerCase();
  if (/calibri|carlito/.test(name)) return 'carlito';
  if (/cambria|caladea/.test(name)) return 'caladea';
  if (/courier|mono|consol|cousine|typewriter|cmtt|menlo/.test(name)) return 'mono';
  if (/arial|helvet|sans|verdana|tahoma|segoe|roboto|inter|gothic|arimo|open|lato|montserrat|poppins/.test(name)) return 'sans';
  if (/times|serif|roman|georgia|garamond|palatino|book|tinos|minion|cmr|cmb|cmti|sfrm|nimbusrom|baskerville/.test(name)) return 'serif';
  const flags = font?.flags ?? 0;
  if (flags & 1) return 'mono';
  return flags & 2 ? 'serif' : 'sans';
}

/** Register a font file (tests and offline builds can call this directly). */
export function registerFallbackFace(key: string, bytes: Uint8Array): void {
  faces.set(key, { key, bytes, ttf: parseTTF(bytes) });
}

/** Load the faces needed to type in `font`; resolves even if a file is missing. */
export async function loadFallbackFonts(
  font: Pick<FontData, 'baseFont' | 'flags'> | null | undefined,
  style: { bold: boolean; italic: boolean },
  text = '',
): Promise<void> {
  const keys = [faceKey(fallbackFamilyFor(font), style.bold, style.italic)];
  const jobs = keys.map(loadFace);
  if (DEVANAGARI.test(text) || text.includes(RUPEE)) jobs.push(loadFace(faceKey('devanagari', style.bold, false)), loadShaper());
  await Promise.all(jobs);
}

function loadFace(key: string): Promise<void> {
  if (faces.has(key)) return Promise.resolve();
  let job = loading.get(key);
  if (!job) {
    job = fetch(`/fonts/${key}.ttf`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        registerFallbackFace(key, new Uint8Array(await res.arrayBuffer()));
      })
      .catch((err) => {
        loading.delete(key);
        console.warn(`[fonts] Couldn't load ${key}:`, err);
      });
    loading.set(key, job);
  }
  return job;
}

export function getFallbackFace(family: FallbackFamily, bold: boolean, italic: boolean): FallbackFace | null {
  return faces.get(faceKey(family, bold, italic)) ?? faces.get(faceKey(family, bold, false)) ?? null;
}

/** The bundled face that has `ch`: the matching family, else the Devanagari one (which has ₹). */
export function fallbackGlyph(
  family: FallbackFamily, style: { bold: boolean; italic: boolean }, ch: string,
): { face: FallbackFace; gid: number } | null {
  for (const f of DEVANAGARI.test(ch) ? ['devanagari' as const] : [family, 'devanagari' as const]) {
    const face = getFallbackFace(f, style.bold, style.italic);
    const gid = face ? charCodeToGlyphId(face.ttf, ch.codePointAt(0)!) : 0;
    if (face && gid) return { face, gid };
  }
  return null;
}

/** Glyph for one character in the bundled match of `font`, embedding it on the page. */
export function ensureEmbeddedFallback(
  page: PDFPageInfo,
  objects: Map<string, PDFObject>,
  font: FontData | null,
  style: { bold: boolean; italic: boolean },
  ch: string,
): { name: string; hex: string; width: number } | null {
  const found = fallbackGlyph(fallbackFamilyFor(font), style, ch);
  if (!found) return null;
  const { face, gid } = found;
  return {
    name: embedFace(page, objects, face),
    hex: gid.toString(16).padStart(4, '0'),
    width: getGlyphWidth(face.ttf, gid) / face.ttf.unitsPerEm,
  };
}

/** A shaped Devanagari word in the bundled font, embedding it on the page. */
export function shapeWithFallback(
  page: PDFPageInfo,
  objects: Map<string, PDFObject>,
  style: { bold: boolean; italic: boolean },
  text: string,
): { name: string; glyphs: ShapedGlyph[] } | null {
  const face = getFallbackFace('devanagari', style.bold, false);
  const glyphs = face && shapeText(face, text);
  return glyphs ? { name: embedFace(page, objects, face), glyphs } : null;
}

/** Add the face to the page's fonts (once per document) and return its resource name. */
export function embedFace(page: PDFPageInfo, objects: Map<string, PDFObject>, face: FallbackFace): string {
  const fonts = pageFontDict(page, objects);
  // A font of that name may be from an earlier save, cut down to the letters used then.
  const isOther = (name: string) => {
    const there = fonts.get(name);
    const dict = there && resolveRef(there, objects);
    return dict instanceof PDFDict && dict.getName('BaseFont') !== psName(face);
  };
  let resourceName = `Bloom-${face.key}`;
  for (let n = 2; isOther(resourceName); n++) resourceName = `Bloom-${face.key}-${n}`;
  if (!fonts.has(resourceName)) fonts.set(resourceName, findEmbedded(objects, face) ?? addFont(objects, face));
  return resourceName;
}

function pageFontDict(page: PDFPageInfo, objects: Map<string, PDFObject>): PDFDict {
  let fonts = page.resources.get('Font');
  if (fonts instanceof PDFRef) fonts = resolveRef(fonts, objects);
  if (fonts instanceof PDFDict) return fonts;
  const created = new PDFDict();
  page.resources.set('Font', created);
  return created;
}

/** Marks a bundled font that is in the document whole; saving cuts it down and renames it. */
export const WHOLE_FONT = 'BLMFNT+Bloom-';
const psName = (face: FallbackFace) => WHOLE_FONT + face.key;

function findEmbedded(objects: Map<string, PDFObject>, face: FallbackFace): PDFRef | null {
  for (const [key, obj] of objects) {
    if (obj instanceof PDFDict && obj.getName('Subtype') === 'Type0' && obj.getName('BaseFont') === psName(face)) {
      const [n, g] = key.split(/[_ ]/).map(Number);
      const ref = new PDFRef(n, g || 0);
      if (objects.has(ref.toKey())) return ref;
    }
  }
  return null;
}

function addFont(objects: Map<string, PDFObject>, face: FallbackFace): PDFRef {
  let next = 0;
  for (const key of objects.keys()) next = Math.max(next, parseInt(key, 10) || 0);
  const add = (obj: PDFObject): PDFRef => {
    const ref = new PDFRef(++next, 0);
    objects.set(ref.toKey(), obj);
    return ref;
  };
  const dict = (entries: Record<string, PDFObject | string | number>) => new PDFDict(
    Object.entries(entries).map(([k, v]) => [k, typeof v === 'string' ? new PDFName(v) : typeof v === 'number' ? new PDFNumber(v) : v]),
  );
  const { ttf, bytes } = face;
  const per1000 = (v: number) => Math.round((v * 1000) / ttf.unitsPerEm);

  const file = add(new PDFStream(dict({ Length: bytes.length, Length1: bytes.length }), bytes, bytes));
  const italic = face.key.includes('italic');
  const descriptor = add(dict({
    Type: 'FontDescriptor',
    FontName: psName(face),
    Flags: 4 | (/serif|caladea/.test(face.key) ? 2 : 0) | (face.key.startsWith('mono') ? 1 : 0) | (italic ? 64 : 0),
    FontBBox: new PDFArray([-600, -400, 1400, 1100].map(v => new PDFNumber(v))),
    ItalicAngle: italic ? -12 : 0,
    Ascent: per1000(ttf.ascent),
    Descent: per1000(ttf.descent),
    CapHeight: 700,
    StemV: face.key.includes('bold') ? 140 : 80,
    FontWeight: face.key.includes('bold') ? 700 : 400,
    FontFile2: file,
  }));
  const widths: PDFObject[] = [];
  for (let gid = 0; gid < ttf.numGlyphs; gid++) widths.push(new PDFNumber(per1000(getGlyphWidth(ttf, gid))));
  const cid = add(dict({
    Type: 'Font',
    Subtype: 'CIDFontType2',
    BaseFont: psName(face),
    CIDSystemInfo: new PDFDict([
      ['Registry', new PDFString('Adobe')], ['Ordering', new PDFString('Identity')], ['Supplement', new PDFNumber(0)],
    ]),
    FontDescriptor: descriptor,
    DW: 1000,
    W: new PDFArray([new PDFNumber(0), new PDFArray(widths)]),
    CIDToGIDMap: 'Identity',
  }));
  const cmap = toUnicodeCMap(face);
  const toUnicode = add(new PDFStream(dict({ Length: cmap.length }), cmap, cmap));
  return add(dict({
    Type: 'Font',
    Subtype: 'Type0',
    BaseFont: psName(face),
    Encoding: 'Identity-H',
    DescendantFonts: new PDFArray([cid]),
    ToUnicode: toUnicode,
  }));
}

/**
 * What each glyph spells. Joined Hindi letters (half forms, conjuncts, vowel
 * signs that change shape) have no character of their own, so they are found by
 * shaping the combinations; otherwise readers that ignore /ActualText copy junk.
 */
function glyphTexts(face: FallbackFace): Map<number, string> {
  const texts = new Map<number, string>();
  for (const [code, gid] of face.ttf.cmapEntries) if (gid && code <= 0xffff && !texts.has(gid)) texts.set(gid, String.fromCharCode(code));
  if (!face.key.startsWith('devanagari')) return texts;

  const learn = (text: string): number => {
    const glyphs = shapeText(face, text);
    if (!glyphs) return 0;
    let rest = text.replace(/\u200d/g, '');
    const unknown = new Set<number>();
    for (const { gid } of glyphs) {
      const t = texts.get(gid);
      if (t === undefined) unknown.add(gid);
      else if (rest.startsWith(t)) rest = rest.slice(t.length);
      else if (rest.endsWith(t)) rest = rest.slice(0, -t.length);
    }
    if (unknown.size === 1 && rest) texts.set([...unknown][0], rest);
    return glyphs.length;
  };
  const VIRAMA = '\u094d';
  const letters = [...Array.from({ length: 0x25 }, (_, i) => 0x915 + i), ...Array.from({ length: 8 }, (_, i) => 0x958 + i)].map(c => String.fromCharCode(c));
  for (const c of letters) learn(`${c}${VIRAMA}\u200d`);
  learn(`\u0930${VIRAMA}\u0915`);
  for (const a of letters) {
    for (const b of letters) {
      if (learn(a + VIRAMA + b) === 1) learn(`${a}${VIRAMA}${b}${VIRAMA}\u200d`);
    }
    for (const sign of '\u093f\u0940\u0941\u0942\u0943\u0947\u0948\u094b\u094c\u0902') learn(a + sign);
  }
  // "िं" and "र्" with vowel signs draw several special shapes at once: what stands
  // before the letter is the "ि", and what follows is the rest.
  for (const a of letters) {
    const base = shapeText(face, a)?.[0]?.gid;
    for (const [before, after] of [['', '\u093f\u0902'], ['', '\u0940\u0902'], ['', '\u0947\u0902'], ['', '\u0948\u0902'], ['', '\u094b\u0902'],
      [`\u0930${VIRAMA}`, '\u093f'], [`\u0930${VIRAMA}`, '\u0940'], [`\u0930${VIRAMA}`, '\u0947'], [`\u0930${VIRAMA}`, '\u0902'], [`\u0930${VIRAMA}`, '']]) {
      const glyphs = shapeText(face, before + a + after);
      const at = glyphs?.findIndex(g => g.gid === base) ?? -1;
      if (!glyphs || at < 0) continue;
      if (at === 1 && after.startsWith('\u093f') && !texts.has(glyphs[0].gid)) texts.set(glyphs[0].gid, '\u093f');
      let rest = after.replace('\u093f', '') + before;
      const unknown: number[] = [];
      for (const { gid } of glyphs.slice(at + 1)) {
        const t = texts.get(gid);
        if (t === undefined) unknown.push(gid);
        else rest = rest.replace(t, '');
      }
      if (unknown.length === 1 && rest) texts.set(unknown[0], rest);
    }
  }
  // One spelling for letters with a dot below (ज़), the one keyboards type.
  for (const [gid, t] of texts) texts.set(gid, t.normalize('NFC'));
  return texts;
}

function toUnicodeCMap(face: FallbackFace): Uint8Array {
  const hex = (v: number) => v.toString(16).padStart(4, '0').toUpperCase();
  const rows = [...glyphTexts(face)].sort((a, b) => a[0] - b[0])
    .map(([g, t]) => `<${hex(g)}> <${Array.from({ length: t.length }, (_, i) => hex(t.charCodeAt(i))).join('')}>`);
  const blocks: string[] = [];
  for (let i = 0; i < rows.length; i += 100) {
    const part = rows.slice(i, i + 100);
    blocks.push(`${part.length} beginbfchar\n${part.join('\n')}\nendbfchar`);
  }
  return new TextEncoder().encode([
    '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def', '/CMapType 2 def',
    '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange',
    ...blocks, 'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end',
  ].join('\n'));
}
