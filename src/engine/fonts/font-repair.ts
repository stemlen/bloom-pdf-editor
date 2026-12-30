/**
 * Embedded TrueType programs as they come in PDFs: which glyph a character code
 * draws, and a complete font file the browser accepts.
 *
 * PDF writers strip the tables printing doesn't need (OS/2, name, post, often
 * the Unicode cmap). Browsers refuse such files, so text typed in the editor
 * would show in a substitute font.
 */

import { readCffGlyphs, tidyCidFont, type CffGlyphs } from './cff-glyphs';
import { assembleSfnt, buildNameTable, buildOS2Table, buildPostTable, wrapCFFInOTF } from './cff-wrapper';
import { charCodeToUnicode, glyphNameToUnicode, type FontData } from './font-parser';
import type { TTFFont } from './truetype-parser';

interface CmapTables {
  /** (3,1), (3,10) or platform 0 */
  unicode?: Map<number, number>;
  /** (3,0) */
  symbol?: Map<number, number>;
  /** (1,0) */
  mac?: Map<number, number>;
}

const cmapCache = new WeakMap<TTFFont, CmapTables>();

/** The font's cmap subtables, kept apart: a code can mean different glyphs in each. */
function cmapTables(ttf: TTFFont): CmapTables {
  const cached = cmapCache.get(ttf);
  if (cached) return cached;
  const out: CmapTables = {};
  const table = ttf.tables.get('cmap');
  if (table) {
    const d = ttf.rawData;
    const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
    try {
      const count = v.getUint16(table.offset + 2);
      for (let i = 0; i < count; i++) {
        const p = table.offset + 4 + i * 8;
        const platform = v.getUint16(p);
        const encoding = v.getUint16(p + 2);
        const map = readCmap(v, table.offset + v.getUint32(p + 4));
        if (map.size === 0) continue;
        if (platform === 3 && encoding === 0) out.symbol = map;
        else if (platform === 1) out.mac = map;
        else if (platform === 3 || !out.unicode) out.unicode = map;
      }
    } catch {
      // Truncated table: use what was read.
    }
  }
  cmapCache.set(ttf, out);
  return out;
}

function readCmap(v: DataView, at: number): Map<number, number> {
  const map = new Map<number, number>();
  const set = (code: number, gid: number) => { if (gid) map.set(code, gid); };
  const format = v.getUint16(at);
  if (format === 0) {
    for (let c = 0; c < 256; c++) set(c, v.getUint8(at + 6 + c));
  } else if (format === 6) {
    const first = v.getUint16(at + 6);
    const n = v.getUint16(at + 8);
    for (let i = 0; i < n; i++) set(first + i, v.getUint16(at + 10 + i * 2));
  } else if (format === 4) {
    const segX2 = v.getUint16(at + 6);
    for (let s = 0; s < segX2; s += 2) {
      const end = v.getUint16(at + 14 + s);
      const start = v.getUint16(at + 16 + segX2 + s);
      const delta = v.getUint16(at + 16 + segX2 * 2 + s);
      const rangeAt = at + 16 + segX2 * 3 + s;
      const range = v.getUint16(rangeAt);
      for (let c = start; c <= end && c < 0xffff; c++) {
        if (range === 0) set(c, (c + delta) & 0xffff);
        else {
          const g = v.getUint16(rangeAt + range + (c - start) * 2);
          if (g) set(c, (g + delta) & 0xffff);
        }
      }
    }
  } else if (format === 12) {
    const groups = Math.min(v.getUint32(at + 12), 20_000);
    for (let i = 0; i < groups; i++) {
      const p = at + 16 + i * 12;
      const start = v.getUint32(p);
      const end = Math.min(v.getUint32(p + 4), start + 0xffff);
      for (let c = start; c <= end; c++) set(c, v.getUint32(p + 8) + c - start);
    }
  }
  return map;
}

const simpleCache = new WeakMap<FontData, Map<number, number>>();

/** Glyph a byte draws in a simple TrueType font (PDF 32000-1, 9.6.6.4). 0 if none. */
export function simpleGlyphId(font: FontData, code: number): number {
  let cache = simpleCache.get(font);
  if (!cache) simpleCache.set(font, cache = new Map());
  let gid = cache.get(code);
  if (gid === undefined) cache.set(code, gid = findSimpleGlyph(font, code));
  return gid;
}

function findSimpleGlyph(font: FontData, code: number): number {
  const ttf = font.ttfFont;
  if (!ttf) return 0;
  const { unicode, symbol, mac } = cmapTables(ttf);
  const byName = () => {
    const name = font.differences.get(code);
    if (name) {
      for (const [gid, glyph] of ttf.glyphNames) if (glyph === name) return gid;
      const numbered = /^(?:g|gid|glyph|cid)(\d+)$/i.exec(name);
      if (numbered && +numbered[1] < ttf.numGlyphs) return +numbered[1];
    }
    return 0;
  };
  const byUnicode = () => {
    const text = encodedText(font, code);
    return (text && unicode?.get(text.codePointAt(0)!)) || 0;
  };
  const byCode = () => symbol?.get(code) || symbol?.get(0xf000 + code) || symbol?.get(0xf100 + code) || mac?.get(code) || 0;
  const symbolic = ((font.flags ?? 0) & 4) !== 0 && font.differences.size === 0;
  return (symbolic ? byCode() || byUnicode() : byUnicode() || byName() || byCode()) || unicode?.get(code) || 0;
}

/** The character the font's /Encoding assigns to a code; /ToUnicode may say something else. */
function encodedText(font: FontData, code: number): string {
  return charCodeToUnicode(code, font.toUnicode.size > 0 ? { ...font, toUnicode: new Map() } : font);
}

const repaired = new WeakMap<Uint8Array, Uint8Array>();

/** The embedded font with everything a browser requires, mapping text to the glyphs the PDF uses. */
export function webFontBytes(font: FontData): Uint8Array | null {
  const bytes = font.fontBytes;
  const ttf = font.ttfFont;
  if (!bytes || !ttf || !(ttf.tables.has('glyf') || ttf.tables.has('CFF '))) return bytes ?? null;
  const cached = repaired.get(bytes);
  if (cached) return cached;
  let out = bytes;
  try {
    out = ttf.tables.has('glyf') ? repair(font, ttf) : completeCff(font) ?? bytes;
  } catch (err) {
    console.warn(`[fonts] Couldn't complete ${font.baseFont}:`, err);
  }
  repaired.set(bytes, out);
  return out;
}

function repair(font: FontData, ttf: TTFFont): Uint8Array {
  const map = new Map<number, number>();
  const add = (text: string, gid: number) => {
    const cp = text.codePointAt(0);
    if (cp === undefined || !gid || gid >= ttf.numGlyphs || String.fromCodePoint(cp) !== text) return;
    if (!map.has(cp)) map.set(cp, gid);
  };
  if (font.isComposite) {
    for (const [cid, text] of font.toUnicode) add(text, font.cidToGid ? font.cidToGid[cid] ?? 0 : cid);
  } else {
    for (let code = 0; code < 256; code++) add(charCodeToUnicode(code, font), simpleGlyphId(font, code));
  }
  for (const [cp, gid] of cmapTables(ttf).unicode ?? []) if (!map.has(cp) && gid < ttf.numGlyphs) map.set(cp, gid);

  const table = (tag: string) => {
    const t = ttf.tables.get(tag);
    return t ? ttf.rawData.slice(t.offset, t.offset + t.length) : null;
  };
  const per1000 = (v: number) => Math.round((v * 1000) / ttf.unitsPerEm);
  const name = font.baseFont.replace(/^[A-Z]{6}\+/, '') || 'Embedded';
  const bold = (font.fontWeight ?? 0) >= 600 || /bold|black|heavy/i.test(name);
  const italic = Math.abs(font.italicAngle ?? 0) > 1 || /italic|oblique/i.test(name);
  const tables: { tag: string; data: Uint8Array }[] = [];
  const os2 = table('OS/2');
  tables.push({
    tag: 'OS/2',
    data: os2 && os2.length >= 78 ? os2
      : buildOS2Table(name, bold ? 700 : 400, bold, italic, scaled(per1000(ttf.ascent), ttf), scaled(per1000(ttf.descent), ttf)),
  });
  tables.push({ tag: 'cmap', data: buildCmap(map) });
  for (const tag of ['cvt ', 'fpgm', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp']) {
    const data = table(tag);
    if (data) tables.push({ tag, data });
  }
  const head = tables.find(t => t.tag === 'head');
  if (head) head.data.fill(0, 8, 12); // checksum adjustment is recomputed
  tables.push({ tag: 'name', data: buildNameTable(name, bold, italic) });
  tables.push({ tag: 'post', data: buildPostTable(font.italicAngle ?? 0) });
  const prep = table('prep');
  if (prep) tables.push({ tag: 'prep', data: prep });
  return assembleSfnt(0x00010000, tables);
}

// ─── CFF fonts ──────────────────────────────────────────────────────────────

const cffTables = new WeakMap<TTFFont, Uint8Array>();

export function cffTable(font: FontData): Uint8Array | null {
  const ttf = font.ttfFont;
  const t = ttf?.tables.get('CFF ');
  if (!ttf || !t) return null;
  let cff = cffTables.get(ttf);
  if (!cff) cffTables.set(ttf, cff = ttf.rawData.subarray(t.offset, t.offset + t.length));
  return cff;
}

const cffCodes = new WeakMap<FontData, (code: number) => number>();

/** Glyph a character code draws in an embedded CFF font. 0 if unknown. */
export function cffGlyphId(font: FontData, code: number): number {
  let find = cffCodes.get(font);
  if (!find) {
    const cff = cffTable(font);
    const glyphs = cff && readCffGlyphs(cff);
    cffCodes.set(font, find = glyphs ? cffCodeMap(font, glyphs) : () => 0);
  }
  return find(code);
}

function cffCodeMap(font: FontData, glyphs: CffGlyphs): (code: number) => number {
  if (font.isComposite) {
    if (!/^Identity-[HV]$/.test(font.encoding)) return () => 0;
    if (!glyphs.cidKeyed) return (cid) => (cid < glyphs.ids.length ? cid : 0);
    const byCid = new Map(glyphs.ids.map((cid, gid) => [cid, gid]));
    return (cid) => byCid.get(cid) ?? 0;
  }
  if (glyphs.cidKeyed) return () => 0;
  const byName = new Map<string, number>();
  const byText = new Map<string, number>();
  glyphs.names.forEach((name, gid) => {
    if (!byName.has(name)) byName.set(name, gid);
    const text = glyphNameToUnicode(name);
    if (text && !byText.has(text)) byText.set(text, gid);
  });
  const named = /^(WinAnsi|MacRoman)/.test(font.encoding);
  return (code) => {
    const name = font.differences.get(code);
    if (name) return byName.get(name) ?? 0;
    const viaText = byText.get(encodedText(font, code)) ?? 0;
    const builtIn = glyphs.encoding.get(code) ?? 0;
    return named ? viaText || builtIn : builtIn || viaText;
  };
}

/**
 * Whether the embedded font really has something for a code. Fonts are cut down
 * to the letters a document uses, but often still list codes for the others:
 * text written with those is invisible. True when there is no way to tell.
 */
export function drawsCode(font: FontData, code: number, text: string): boolean {
  if (!font.isComposite && font.differences.get(code) === '.notdef') return false;
  const ttf = font.ttfFont;
  if (!ttf || !font.fontBytes) return true;
  if (ttf.tables.has('CFF ')) {
    const cff = cffTable(font);
    if (!cff || !readCffGlyphs(cff) || (font.isComposite && !/^Identity-[HV]$/.test(font.encoding))) return true;
    return cffGlyphId(font, code) > 0;
  }
  if (!ttf.tables.has('glyf')) return true;
  if (font.isComposite && !font.cidToGid && !/^Identity-[HV]$/.test(font.encoding)) return true;
  const gid = font.isComposite ? (font.cidToGid ? font.cidToGid[code] ?? 0 : code) : simpleGlyphId(font, code);
  if (!gid || gid >= ttf.numGlyphs) return false;
  return /^[\s\u00a0]*$/.test(text) || glyphSize(ttf, gid) > 0;
}

/** Bytes of a glyph's outline: 0 if it was taken out of the font. */
function glyphSize(ttf: TTFFont, gid: number): number {
  const loca = ttf.tables.get('loca');
  const head = ttf.tables.get('head');
  if (!loca || !head) return 1;
  const v = new DataView(ttf.rawData.buffer, ttf.rawData.byteOffset, ttf.rawData.byteLength);
  const long = v.getInt16(head.offset + 50) === 1;
  const size = long ? 4 : 2;
  if ((gid + 2) * size > loca.length) return 0;
  const at = (i: number) => (long ? v.getUint32(loca.offset + i * 4) : v.getUint16(loca.offset + i * 2) * 2);
  return at(gid + 1) - at(gid);
}

/** Every glyph also gets a private character, so the page can ask for exactly that glyph. */
export const GLYPH_CHARS = 0xf0000;

/** The bare CFF program as a font file: real character map, widths and units. */
function completeCff(font: FontData): Uint8Array | null {
  const cff = cffTable(font);
  const glyphs = cff && readCffGlyphs(cff);
  if (!cff || !glyphs) return null;
  const map = new Map<number, number>();
  const widths = new Map<number, number>();
  const em = glyphs.unitsPerEm / 1000;
  const codes = font.isComposite ? (glyphs.cidKeyed ? glyphs.ids : glyphs.ids.map((_, gid) => gid)) : Array.from({ length: 256 }, (_, i) => i);
  for (const code of codes) {
    const gid = cffGlyphId(font, code);
    if (!gid) continue;
    if (!widths.has(gid)) widths.set(gid, Math.round((font.widths.get(code) ?? font.defaultWidth) * em));
    const text = font.isComposite ? font.toUnicode.get(code) ?? '' : charCodeToUnicode(code, font);
    const cp = text.codePointAt(0);
    if (cp !== undefined && String.fromCodePoint(cp) === text && !map.has(cp)) map.set(cp, gid);
  }
  for (let gid = 1; gid < glyphs.ids.length; gid++) map.set(GLYPH_CHARS + gid, gid);
  return wrapCFFInOTF(glyphs.cidKeyed ? tidyCidFont(cff) : cff, {
    familyName: font.baseFont, weight: font.fontWeight, italicAngle: font.italicAngle,
    ascent: font.ascent && font.ascent * em, descent: font.descent && font.descent * em,
    widths, cmap: buildCmap(map), unitsPerEm: glyphs.unitsPerEm,
  });
}

const scaled = (per1000: number, ttf: TTFFont) => Math.round((per1000 * ttf.unitsPerEm) / 1000);

/** A cmap with one format 12 subtable, plus format 4 for the BMP. */
export function buildCmap(map: Map<number, number>): Uint8Array {
  const codes = [...map.keys()].sort((a, b) => a - b);
  const groups: Array<[number, number, number]> = [];
  for (const c of codes) {
    const g = map.get(c)!;
    const last = groups[groups.length - 1];
    if (last && c === last[1] + 1 && g === last[2] + (c - last[0]) && c !== 0x10000) last[1] = c;
    else groups.push([c, c, g]);
  }
  const bmp = groups.filter(([, end]) => end < 0xffff);
  const segs = bmp.length + 1;
  const len4 = 16 + segs * 8;
  const len12 = 16 + groups.length * 12;
  const out = new Uint8Array(20 + len4 + len12);
  const v = new DataView(out.buffer);
  v.setUint16(2, 2);
  v.setUint16(4, 3); v.setUint16(6, 1); v.setUint32(8, 20);
  v.setUint16(12, 3); v.setUint16(14, 10); v.setUint32(16, 20 + len4);
  let p = 20;
  const log = Math.floor(Math.log2(segs));
  v.setUint16(p, 4); v.setUint16(p + 2, len4);
  v.setUint16(p + 6, segs * 2);
  v.setUint16(p + 8, 2 ** log * 2); v.setUint16(p + 10, log); v.setUint16(p + 12, segs * 2 - 2 ** log * 2);
  [...bmp, [0xffff, 0xffff, 0] as [number, number, number]].forEach(([start, end, gid], i) => {
    v.setUint16(p + 14 + i * 2, end);
    v.setUint16(p + 16 + segs * 2 + i * 2, start);
    v.setUint16(p + 16 + segs * 4 + i * 2, start === 0xffff ? 1 : (gid - start) & 0xffff);
  });
  p += len4;
  v.setUint16(p, 12); v.setUint32(p + 4, len12); v.setUint32(p + 12, groups.length);
  groups.forEach(([start, end, gid], i) => {
    v.setUint32(p + 16 + i * 12, start);
    v.setUint32(p + 20 + i * 12, end);
    v.setUint32(p + 24 + i * 12, gid);
  });
  return out;
}
