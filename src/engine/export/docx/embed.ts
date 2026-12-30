/**
 * The PDF's own fonts, for the Word file.
 *
 * Few computers have the fonts a PDF was made with, and with another font every
 * line gets longer or shorter. The letters the document uses are written into
 * the Word file as a font of the same name, so the page looks and breaks the same.
 */

import { cffOutline } from '../../fonts/cff-outlines';
import { readCffGlyphs } from '../../fonts/cff-glyphs';
import { charCodeToUnicode, glyphNameToUnicode, type FontData } from '../../fonts/font-parser';
import { cffGlyphId, cffTable, simpleGlyphId } from '../../fonts/font-repair';
import { getGlyphOutline, type GlyphCommand } from '../../fonts/truetype-parser';
import { getFallbackFace } from '../../fonts/embedded-fallback';
import { OWN_HINDI, type WordFont } from './fonts';
import { writeTrueType, type OutlineGlyph } from './truetype-writer';

export interface EmbeddedFont {
  name: string;
  /** Files by style, scrambled the way Office wants, with their keys. */
  files: Array<{ slot: 'Regular' | 'Bold' | 'Italic' | 'BoldItalic'; key: string; data: Uint8Array }>;
}

/** One font program of the PDF with its reading of the codes. */
interface Source {
  font: FontData;
  /** Character → code, for each cut: two shapes of one letter can't share a font. */
  cuts: Array<{ word: WordFont; codes: Map<number, number> }>;
  gaps: number[];
  permission: number;
}

const NO_FONT = -1;

/** Names that always mean the computer's own font. */
const SYSTEM = /^(arial|times new roman|courier new|calibri|cambria|symbol|wingdings|webdings|zapf dingbats|helvetica|times|courier)( \d)?$/i;

/** Whether the maker of the font lets documents carry it for editing. */
function permissionOf(font: FontData): number {
  const os2 = font.ttfFont?.tables.get('OS/2');
  // Cut-down fonts often come without the table; the PDF carrying them is the best sign there is.
  if (!os2 || os2.length < 10) return 8;
  const v = new DataView(font.ttfFont!.rawData.buffer, font.ttfFont!.rawData.byteOffset + os2.offset);
  const type = v.getUint16(8);
  if (type & 0x0200) return NO_FONT;
  const level = type & 0x000f;
  return level === 0 || level & 8 ? level & 8 : NO_FONT;
}

function hash(bytes: Uint8Array, seed = 5381): number {
  let h = seed;
  for (let i = 0; i < bytes.length; i++) h = (Math.imul(h, 33) ^ bytes[i]) >>> 0;
  return h;
}

/** Glyph a code draws, 0 if none. */
function glyphOf(font: FontData, code: number): number {
  if (font.ttfFont?.tables.has('CFF ')) return cffGlyphId(font, code);
  return font.isComposite ? (font.cidToGid ? font.cidToGid[code] ?? 0 : code) : simpleGlyphId(font, code);
}

/** Outline of a code's glyph in ems. */
function outlineOf(font: FontData, code: number): GlyphCommand[] | null {
  const ttf = font.ttfFont;
  const gid = glyphOf(font, code);
  if (!ttf || !gid) return null;
  let path: GlyphCommand[] | null = null;
  let em = ttf.unitsPerEm || 1000;
  if (ttf.tables.has('CFF ')) {
    const cff = cffTable(font);
    path = cff && cffOutline(cff, gid);
    em = (cff && readCffGlyphs(cff)?.unitsPerEm) || 1000;
  } else {
    try { path = gid < ttf.numGlyphs ? getGlyphOutline(ttf, gid)?.commands ?? null : null; } catch { path = null; }
  }
  return path && path.map(c => ({ type: c.type, args: c.args.map(v => v / em) }));
}

const blanks = new WeakMap<FontData, Map<number, boolean>>();

/** A code that only moves on: a space, whatever the font calls it. */
export function isBlank(font: FontData, code: number): boolean {
  if (!font.ttfFont || !font.fontBytes) return false;
  let known = blanks.get(font);
  if (!known) blanks.set(font, known = new Map());
  let blank = known.get(code);
  if (blank === undefined) known.set(code, blank = (font.widths.get(code) ?? 0) > 100 && glyphOf(font, code) > 0 && outlineOf(font, code)?.length === 0);
  return blank;
}

/** Mean thickness of the strokes, in ems. */
function thickness(glyphs: Iterable<OutlineGlyph>): number {
  let area = 0;
  let around = 0;
  for (const { path } of glyphs) {
    let own = 0;
    let [x, y, sx, sy] = [0, 0, 0, 0];
    const to = (nx: number, ny: number) => { own += x * ny - nx * y; around += Math.hypot(nx - x, ny - y); [x, y] = [nx, ny]; };
    for (const { type, args: a } of path) {
      if (type === 'M') [x, y, sx, sy] = [a[0], a[1], a[0], a[1]];
      else if (type === 'L') to(a[0], a[1]);
      else if (type === 'Z') to(sx, sy);
      else {
        const [x0, y0] = [x, y];
        for (let t = 0.25; t <= 1; t += 0.25) {
          const u = 1 - t;
          if (type === 'Q') to(u * u * x0 + 2 * u * t * a[0] + t * t * a[2], u * u * y0 + 2 * u * t * a[1] + t * t * a[3]);
          else to(u ** 3 * x0 + 3 * u * u * t * a[0] + 3 * u * t * t * a[2] + t ** 3 * a[4], u ** 3 * y0 + 3 * u * u * t * a[1] + 3 * u * t * t * a[3] + t ** 3 * a[5]);
        }
      }
    }
    area += Math.abs(own) / 2;
  }
  return around ? (2 * area) / around : 0;
}

/** Web fonts are all called "Regular": how heavy the letters are tells more than the name. */
export function looksBold(font: FontData): boolean {
  const glyphs: OutlineGlyph[] = [];
  for (const code of font.isComposite ? font.toUnicode.keys() : Array(256).keys()) {
    const path = outlineOf(font, code);
    if (path?.length) glyphs.push({ path, width: 0 });
    if (glyphs.length > 60) break;
  }
  return glyphs.length > 3 && thickness(glyphs) > 0.105;
}

/** Office's own scrambling: the first 32 bytes against the key, read backwards. */
function scramble(data: Uint8Array, slot: EmbeddedFont['files'][number]['slot']): EmbeddedFont['files'][number] {
  const digits = [hash(data), hash(data, 7), hash(data, 11), hash(data, 13)].map(h => h.toString(16).padStart(8, '0')).join('').toUpperCase();
  for (let i = 0; i < 32; i++) data[i] ^= parseInt(digits.slice(30 - (i % 16) * 2, 32 - (i % 16) * 2), 16);
  return { slot, key: `{${digits.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-')}}`, data };
}

/** Whether the text of a font can be trusted: its letters have names or a table that says what they are. */
export function readable(font: FontData): boolean {
  if (font.toUnicode.size > 0) return true;
  if (font.isComposite) return false;
  const names = [...font.differences.values()].filter(n => n !== '.notdef');
  return names.length === 0 || names.filter(n => glyphNameToUnicode(n)).length > names.length * 0.5;
}

/** Letter → width in ems, by the PDF's own table. */
export function letterWidths(font: FontData): Map<number, number> {
  const out = new Map<number, number>();
  const codes: Iterable<[number, string]> = font.isComposite ? font.toUnicode : [...Array(256).keys()].map((c): [number, string] => [c, charCodeToUnicode(c, font)]);
  for (const [code, text] of codes) {
    const cp = codePoint(text);
    const w = font.widths.get(code);
    if (cp !== null && w && !out.has(cp)) out.set(cp, w / 1000);
  }
  return out;
}

const codePoint = (text: string): number | null => {
  const cp = text.codePointAt(0);
  return cp !== undefined && String.fromCodePoint(cp) === text ? cp : null;
};

export class FontBook {
  private readonly sources = new Map<string, Source>();
  /** Weights of the bundled Hindi font in use. */
  readonly hindi = new Set<boolean>();
  private readonly known = new WeakMap<FontData, Source | null>();

  /** Take a font in, unless it can't or may not be embedded. `word` is the name it would go by. */
  add(font: FontData, word: WordFont): WordFont | null {
    let source = this.known.get(font);
    if (source === undefined) {
      this.known.set(font, source = this.open(font, word));
    }
    return source ? source.cuts[0].word : null;
  }

  private open(font: FontData, word: WordFont): Source | null {
    const { fontBytes: bytes, ttfFont: ttf } = font;
    if (!bytes || !ttf || font.charProcs?.size || !(ttf.tables.has('glyf') || ttf.tables.has('CFF '))) return null;
    if (ttf.tables.has('CFF ') && !readCffGlyphs(cffTable(font)!)) return null;
    if (font.isComposite && !font.cidToGid && !/^Identity-[HV]$/.test(font.encoding)) return null;
    const permission = permissionOf(font);
    if (permission === NO_FONT) return null;
    const reading = [...font.differences].map(([c, n]) => `${c}${n}`).join() + font.encoding + [...font.toUnicode].slice(0, 400).join();
    const key = `${font.baseFont}/${bytes.length}/${hash(bytes)}/${hash(new TextEncoder().encode(reading))}`;
    let source = this.sources.get(key);
    if (!source) {
      source = { font, cuts: [], gaps: [], permission };
      this.cut(source, word);
      this.sources.set(key, source);
    }
    return source;
  }

  private cut(source: Source, word: WordFont): void {
    const name = word.own ?? word.name;
    const own: WordFont = { ...word, name: SYSTEM.test(name) ? `${name} Embedded` : name, metrics: undefined, substituted: false, widths: new Map() };
    own.pick = (code, text) => this.pick(source, code, text);
    own.gap = (em) => { if (em > 0.12 && em < 0.8 && source.gaps.length < 4000) source.gaps.push(em); };
    source.cuts.push({ word: own, codes: new Map() });
  }

  /** The font and text to write for a glyph: normally its letter in the font's first cut. */
  private pick(source: Source, code: number, text: string): { word: WordFont; text: string } {
    const { font } = source;
    let cp = codePoint(text);
    // Letters with no reading keep their shape under a private code.
    if (text === '' || (cp !== null && (cp < 0x20 || cp === 0xfffd || (cp >= 0x7f && cp < 0xa0)))) {
      if (!glyphOf(font, code) || !outlineOf(font, code)?.length) return { word: source.cuts[0].word, text: '' };
      cp = 0xe000 + (code % 0x1900);
    }
    if (cp === null || cp === 0x20 || cp === 0xa0) return { word: source.cuts[0].word, text };
    const gid = glyphOf(font, code);
    for (let i = 0; i < 6; i++) {
      if (!source.cuts[i]) this.cut(source, source.cuts[0].word);
      const { codes, word } = source.cuts[i];
      const there = codes.get(cp);
      if (there === undefined) codes.set(cp, code);
      if (there === undefined || there === code || glyphOf(font, there) === gid) {
        if (there === undefined) word.widths!.set(cp, this.width(font, code));
        return { word, text: String.fromCodePoint(cp) };
      }
    }
    return { word: source.cuts[0].word, text };
  }

  private width(font: FontData, code: number): number {
    return (font.widths.get(code) ?? font.defaultWidth) / 1000;
  }

  /** Settle names and styles, and build the files. */
  finish(): EmbeddedFont[] {
    interface Group { words: WordFont[]; glyphs: Map<number, OutlineGlyph>; thick: number; uses: number; permission: number }
    const families = new Map<string, Group[]>();
    for (const source of this.sources.values()) {
      const { font, gaps } = source;
      gaps.sort((a, b) => a - b);
      const code = [...Array(256).keys()].find(c => !font.isComposite && charCodeToUnicode(c, font) === ' ' && (font.widths.get(c) ?? 0) > 50)
        ?? [...font.toUnicode].find(([c, t]) => t === ' ' && (font.widths.get(c) ?? 0) > 50)?.[0];
      // Typewriter fonts: a space is as wide as any letter.
      const all = [...source.cuts[0].word.widths!.values()];
      const even = all.length > 5 && all.every(w => Math.abs(w - all[0]) < 0.004) ? all[0] : undefined;
      const space = code !== undefined ? this.width(font, code) : even ?? (gaps.length ? gaps[Math.floor(gaps.length * 0.2)] : 0.26);
      source.cuts.forEach(({ word, codes }, n) => {
        if (codes.size === 0) return;
        const glyphs = new Map<number, OutlineGlyph>();
        const take = (cp: number, c: number) => {
          const path = outlineOf(font, c);
          if (path) glyphs.set(cp, { path, width: this.width(font, c) });
        };
        codes.forEach((c, cp) => take(cp, c));
        const thick = thickness(glyphs.values());
        // Letters the font has but this text doesn't use: they are there for typing.
        if (n === 0) {
          const others: Iterable<[number, string]> = font.isComposite ? font.toUnicode : [...Array(256).keys()].map((c): [number, string] => [c, charCodeToUnicode(c, font)]);
          for (const [c, t] of others) {
            const cp = codePoint(t);
            if (cp !== null && cp > 0x20 && !(cp >= 0x7f && cp < 0xa1) && !glyphs.has(cp) && (cp < 0x500 || glyphs.size < 1500) && outlineOf(font, c)?.length) {
              take(cp, c);
              word.widths!.set(cp, this.width(font, c));
            }
          }
        }
        const blank = { path: [], width: space };
        for (const cp of [0x20, 0xa0]) { glyphs.set(cp, blank); word.widths!.set(cp, space); }
        const hyphen = glyphs.get(0x2d) ?? glyphs.get(0x2010);
        if (hyphen) for (const cp of [0x2d, 0x2010, 0x2011, 0xad]) if (!glyphs.has(cp)) { glyphs.set(cp, hyphen); word.widths!.set(cp, hyphen.width); }

        // The same font cut down twice goes back together; different weights under one name don't.
        const family = word.name + (n > 0 ? ' Alt' : '');
        const key = `${family}|${word.bold}|${word.italic}`;
        const list = families.get(key) ?? [];
        families.set(key, list);
        const fits = (g: Group) => Math.abs(g.thick - thick) <= Math.max(g.thick, thick) * 0.13
          && [...codes.keys()].every(cp => { const o = g.glyphs.get(cp); return !o || (Math.abs(o.width - glyphs.get(cp)!.width) < 0.004 && o.path.length === glyphs.get(cp)!.path.length); });
        const group = glyphs.size > 0 ? list.find(fits) : undefined;
        if (group) {
          glyphs.forEach((g, cp) => { if (!group.glyphs.has(cp)) group.glyphs.set(cp, g); });
          group.words.push(word);
          group.uses += codes.size;
          group.permission |= source.permission;
        } else list.push({ words: [word], glyphs, thick, uses: codes.size, permission: source.permission });
      });
    }

    const fonts = new Map<string, EmbeddedFont>();
    const taken = new Set<string>();
    for (const [key, groups] of families) {
      const [family, bold, italic] = key.split('|');
      // Browsers call every weight of a web font by one name: the heavier one is its bold.
      groups.sort((a, b) => b.uses - a.uses);
      const usual = groups.find(g => g.thick < 0.115) ?? groups[0];
      for (const g of [usual, ...groups.filter(x => x !== usual)]) {
        const heavy = bold === 'true' || (g !== usual && g.thick > usual.thick * 1.18) || (g.thick > 0.135 && !/black|heavy|mono|courier/i.test(family));
        const base = clean(g.thick > 0.08 ? family.replace(/ (Thin|ExtraLight|Light)\b/, '') : family);
        const slot = `${heavy ? 'Bold' : ''}${italic === 'true' ? 'Italic' : ''}` || 'Regular';
        let name = base;
        for (let i = 2; taken.has(`${name}|${slot}`); i++) name = `${base} ${i}`;
        taken.add(`${name}|${slot}`);
        for (const w of g.words) Object.assign(w, { name, bold: heavy, italic: italic === 'true' });
        const data = writeTrueType(g.glyphs, { family: name, bold: heavy, italic: italic === 'true', permission: g.permission });
        const entry = fonts.get(name) ?? { name, files: [] };
        fonts.set(name, entry);
        entry.files.push(scramble(data, slot as EmbeddedFont['files'][number]['slot']));
      }
    }
    const hindi = [false, true].flatMap((bold) => {
      const face = getFallbackFace('devanagari', bold, false);
      return face && this.hindi.has(bold) ? [scramble(face.bytes.slice(), bold ? 'Bold' : 'Regular')] : [];
    });
    if (hindi.length) fonts.set(OWN_HINDI, { name: OWN_HINDI, files: hindi });
    return [...fonts.values()];
  }
}

/** Names as they can stand in a font file; at most 31 letters, or older Windows programs miss the font. */
const clean = (name: string) => name.replace(/[^a-zA-Z0-9 _-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 28).trim() || 'Embedded';
