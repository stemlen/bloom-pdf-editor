/** Read a PDF page into display space: upright, origin top-left, y downwards. */

import {
  interpretPage, type ClipPathNode, type DisplayItem, type GlyphPosition, type ImageItem, type PathItem, type ShadingItem, type TextRun,
} from '../../content/interpreter';
import { listPageLinks } from '../../editor/link';
import { buildDocumentFlow } from '../../flow';
import { visualFontSize } from '../../flow/metrics';
import { getFallbackFace, loadFallbackFonts } from '../../fonts/embedded-fallback';
import { shapeText } from '../../fonts/shaper';
import { loadPageFonts, type FontData } from '../../fonts/font-parser';
import { getPageContentBytes, getResource, resolveRef } from '../../parser/parser';
import { PDFDict, PDFStream, type PDFDocumentData, type PDFPageInfo, type PDFRef } from '../../types';
import { loadMetrics, OWN_HINDI, standIn, wordCharWidth, wordFontFor, type WordFont } from './fonts';
import { isBlank, letterWidths, looksBold, readable, type FontBook } from './embed';
import { gradientShape } from './gradient';
import { rasterize } from '../../render/renderer';
import { encodePng, mediaFor } from './media';
import {
  EM_GAP, type Char, type CharStyle, type FillRect, type HRule, type PageModel, type Picture, type Row, type Segment,
  type Shape, type SideText, type VRule, roman,
} from './model';

type M = { a: number; b: number; c: number; d: number; e: number; f: number };
const mul = (m: M, n: M): M => ({
  a: m.a * n.a + m.b * n.c, b: m.a * n.b + m.b * n.d,
  c: m.c * n.a + m.d * n.c, d: m.c * n.b + m.d * n.d,
  e: m.e * n.a + m.f * n.c + n.e, f: m.e * n.b + m.f * n.d + n.f,
});

const COMPLEX = /[\u0900-\u0dff\u0e00-\u0fff\u1000-\u109f\u1780-\u17ff]/;
const hex = (c: readonly number[] | null | undefined) =>
  (c ?? [0, 0, 0]).map(v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();

export async function collectPage(doc: PDFDocumentData, index: number, book?: FontBook): Promise<PageModel> {
  const page = doc.pages[index];
  const crop = page.cropBox.width > 0 && page.cropBox.height > 0 ? page.cropBox : page.mediaBox;
  const turn = ((page.rotate % 360) + 360) % 360;
  const [W, H] = [crop.width, crop.height];
  // Word stops at 22 inches: posters are made to fit, everything on them alike.
  const k = Math.min(1, 1583 / Math.max(W, H));
  // User space → upright page, still y-up, origin at the bottom-left.
  const turned: M = turn === 90 ? { a: 0, b: -1, c: 1, d: 0, e: -crop.y, f: W + crop.x }
    : turn === 180 ? { a: -1, b: 0, c: 0, d: -1, e: W + crop.x, f: H + crop.y }
      : turn === 270 ? { a: 0, b: 1, c: -1, d: 0, e: H + crop.y, f: -crop.x }
        : { a: 1, b: 0, c: 0, d: 1, e: -crop.x, f: -crop.y };
  const upright = k < 1 ? mul(turned, { a: k, b: 0, c: 0, d: k, e: 0, f: 0 }) : turned;
  const width = (turn % 180 ? H : W) * k;
  const height = (turn % 180 ? W : H) * k;

  const layers = readLayers(getPageContentBytes(page, doc.objects), page, doc, upright, []);

  const model: PageModel = { width, height, rows: [], hRules: [], vRules: [], fills: [], shapes: [], pictures: [], sideTexts: [] };
  const pointIn = (m: M) => (x: number, y: number): [number, number] => [x * m.a + y * m.c + m.e, height - (x * m.b + y * m.d + m.f)];
  const point = pointIn(upright);

  // ── Text ──
  const fonts = new Map<string, FontData>();
  const runs: TextRun[] = layers.flatMap((layer, n) => layer.text.map((r) => {
    // Each form has its own font names.
    const fontName = n === 0 ? r.fontName : `${r.fontName}@${n}`;
    const font = layer.fonts.get(r.fontName);
    if (font) fonts.set(fontName, font);
    return { ...turnRun(clipRun(font ? realSpaces(r, font) : r), layer.matrix), fontName };
  })).filter(r => r.fillAlpha > 0.02 && r.glyphs.length > 0
    && r.x < width && r.x + r.width > -1 && r.y < height && r.y > -r.fontSize);
  dropCovered(runs);
  const heavy = [...dropDoubles(runs), ...runs.filter(r => r.outlined)];
  const isUpright = (r: TextRun) => {
    const { a, b } = r.glyphs[0].tRm;
    return a > 0 && Math.abs(b) < 0.02 * a;
  };
  const wordFonts = new Map<FontData | string, WordFont>();
  const dataOf = (r: TextRun) => fonts.get(r.fontName) ?? r.fontName;
  const indic = new Set(runs.filter(r => COMPLEX.test(r.text)).map(r => dataOf(r)));
  const fontOf = (r: TextRun) => {
    const key = dataOf(r);
    let f = wordFonts.get(key);
    if (!f) {
      f = wordFontFor(r.fontName, typeof key === 'string' ? undefined : key, indic.has(key));
      // Joined scripts need shaping rules that cut-down fonts have lost: those use a font of the system.
      if (typeof key !== 'string' && !indic.has(key)) {
        if (!f.common) f = book?.add(key, f) ?? f;
        else if (!readable(key)) f = book?.add(key, { ...f, name: `${f.name} Embedded` }) ?? f;
      }
      if (typeof key !== 'string' && indic.has(key)) {
        if (!f.bold && looksBold(key)) f.bold = true;
        if (f.name === OWN_HINDI) book?.hindi.add(f.bold);
      }
      wordFonts.set(key, f);
    }
    return f;
  };
  runs.forEach(fontOf);
  // Fonts that stay behind: how wide their letters are is still known.
  for (const [key, f] of wordFonts) {
    if (typeof key === 'string' || f.widths || (f.metrics && !f.rare && key.baseFont) || indic.has(key)) continue;
    const widths = letterWidths(key);
    if (f.rare || !key.baseFont) await standIn(f, widths);
    else f.widths = widths;
  }
  await loadMetrics([...wordFonts.values()].flatMap(f => (heavy.length && f.metrics ? [f, boldOf(f)] : [f])));
  const hindi = new Set([...wordFonts.values()].filter(f => f.name === OWN_HINDI));
  if (hindi.size) await matchHindi(hindi, runs, fontOf);

  for (const r of heavy) Object.assign(r, { heavy: true });
  const flat = wholeSyllables(runs.filter(isUpright));
  const lines = buildDocumentFlow(flat).lines;
  const all: Array<{ chars: Char[]; baseline: number; line: number }> = [];
  lines.forEach((line, i) => {
    const joined = line.segments.map(s => s.text).join('');
    const chars = joined === line.text
      ? line.segments.flatMap(s => runChars(s.run, s.text, fontOf(s.run), height - line.baseline, height))
      : spreadChars(line.text, line.runs, line.x, line.rightEdge, fontOf);
    if (chars.some(c => c.t.trim())) all.push({ chars: chars.sort((p, q) => p.x0 - q.x0), baseline: height - line.baseline, line: i });
  });
  model.rows = buildRows(all);
  model.sideTexts = sideTexts(runs.filter(r => !isUpright(r)), fontOf, height);

  // ── Vector art and pictures ──
  let id = 0;
  for (const { item, matrix, page: owner, outer } of layers.flatMap(l => l.items)) {
    id++;
    const at = pointIn(matrix);
    const clip = intersect(outer.map(o => clipBounds(o.clips, pointIn(o.matrix))), clipBounds(item.clipPaths, at));
    if (item.type === 'path' && item.fillPattern) {
      const picture = await patternPicture(item, matrix, height, owner, doc, clip, id);
      if (picture) model.pictures.push(picture);
    }
    if (item.type === 'path') readPath(item, at, clip, Math.sqrt(Math.abs(matrix.a * matrix.d - matrix.b * matrix.c)), model, id);
    else if (item.type === 'shading') {
      const shape = gradientShape(item, owner, doc.objects, at, clip, id);
      if (shape) model.shapes.push(shape);
    } else if (item.type === 'image') {
      const picture = await readImage(item, matrix, height, owner, doc, id, clip);
      if (picture) model.pictures.push(picture);
    }
  }
  // Pictures under text go behind it; so does everything drawn as art.
  for (const p of model.pictures) {
    const over = model.rows.filter(r => r.baseline > p.y + 2 && r.baseline < p.y + p.h && r.x1 > p.x + 2 && r.x0 < p.x + p.w - 2);
    // A scan covers its own OCR text, which stays searchable underneath.
    p.behind = over.some(r => r.chars.some(c => c.t.trim() && !c.style.hidden));
  }

  drawnBullets(model);
  numberedItems(model.rows);
  decorate(model);
  for (const link of listPageLinks(doc, index)) {
    const url = safeUrl(link.url);
    if (!url) continue;
    const [ax, ay] = point(link.rect.x, link.rect.y);
    const [bx, by] = point(link.rect.x + link.rect.width, link.rect.y + link.rect.height);
    const [x0, x1, y0, y1] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
    for (const row of model.rows) {
      const mid = row.baseline - row.size * 0.3;
      if (mid < y0 || mid > y1) continue;
      restyle(row, x0, x1, { link: url });
    }
  }
  return model;
}

/** The bundled Hindi font in the size at which its words are as long as those of the PDF's font. */
async function matchHindi(fonts: Set<WordFont>, runs: TextRun[], fontOf: (r: TextRun) => WordFont): Promise<void> {
  for (const font of fonts) {
    await loadFallbackFonts(null, { bold: font.bold, italic: false }, '\u0905');
    const face = getFallbackFace('devanagari', font.bold, false);
    if (!face) continue;
    let [have, want] = [0, 0];
    for (const r of runs.filter(x => fontOf(x) === font && /[\u0900-\u097f]/.test(x.text)).slice(0, 400)) {
      const shaped = shapeText(face, r.text.trim());
      const inked = r.glyphs.filter(g => !g.virtual && (g.unicode.trim() || g.actualText));
      if (!shaped || inked.length === 0) continue;
      const last = inked[inked.length - 1].tRm;
      const size = visualFontSize(r);
      want += (last.e - inked[0].tRm.e) / size + inked[inked.length - 1].textSpaceWidth;
      have += shaped.reduce((n, g) => n + g.advance, 0);
    }
    if (have > 1 && want / have > 0.75 && want / have < 1.25) font.zoom = want / have;
  }
}

/** A second, unseen copy of text that is on the page anyway. A scan's own is all there is, so it stays. */
function dropCovered(runs: TextRun[]): void {
  const seen = runs.filter(r => !r.invisible);
  if (seen.length === 0) return;
  for (let i = runs.length - 1; i >= 0; i--) {
    const r = runs[i];
    if (!r.invisible) continue;
    const size = visualFontSize(r);
    const y = r.glyphs[0].tRm.f;
    const under = seen.filter(o => Math.abs(o.glyphs[0].tRm.f - y) < size * 0.6 && o.x < r.x + r.width && o.x + o.width > r.x)
      .reduce((n, o) => n + Math.min(o.x + o.width, r.x + r.width) - Math.max(o.x, r.x), 0);
    if (under > r.width * 0.4) runs.splice(i, 1);
  }
}

/** Letters cut off by the edge of the box they are in don't show. */
function clipRun(r: TextRun): TextRun {
  if (!r.clipPaths?.length || r.glyphs.length === 0) return r;
  const [x0, y0, x1, y1] = clipBounds(r.clipPaths, (x, y) => [x, y]);
  const shown = (g: GlyphPosition) => {
    const [x, y] = [g.tRm.e + (g.tRm.a * g.textSpaceWidth) / 2 + g.tRm.c * 0.3, g.tRm.f + (g.tRm.b * g.textSpaceWidth) / 2 + g.tRm.d * 0.3];
    return x > x0 - 0.5 && x < x1 + 0.5 && y > y0 - 0.5 && y < y1 + 0.5;
  };
  const glyphs = r.glyphs.filter(shown);
  if (glyphs.length === r.glyphs.length || r.glyphs.some(g => g.actualText)) return r;
  if (glyphs.length === 0) return { ...r, glyphs };
  const last = glyphs[glyphs.length - 1];
  return { ...r, glyphs, text: glyphs.map(g => g.unicode).join(''), x: glyphs[0].tRm.e, width: Math.abs(last.tRm.e - glyphs[0].tRm.e) + last.width };
}

/** Spaces under a code of their own, which otherwise read as nothing at all. */
function realSpaces(r: TextRun, font: FontData): TextRun {
  const named = readable(font) || !font.fontBytes;
  /** A letter without a name, under a code that would pass for a space or a line end. */
  const nameless = (g: GlyphPosition) => !named && /^[\u0000-\u001f\u007f-\u009f]$/.test(g.unicode) && !g.actualText;
  const odd = (g: GlyphPosition) => /^[\u0000-\u001f\u007f-\u009f\ufffd]?$/.test(g.unicode) && !g.virtual && !g.actualText && isBlank(font, g.charCode);
  if (!r.glyphs.some(g => odd(g) || nameless(g))) return r;
  const joined = r.glyphs.map(g => g.unicode).join('') === r.text;
  const glyphs = r.glyphs.map(g => (odd(g) ? { ...g, unicode: ' ' } : nameless(g) ? { ...g, unicode: String.fromCharCode(0xe000 + g.charCode) } : g));
  return { ...r, glyphs, text: joined ? glyphs.map(g => g.unicode).join('') : r.text };
}

/** Bold made by drawing the same letters twice, a hair apart: keep one, and say which are bold. */
function dropDoubles(runs: TextRun[]): TextRun[] {
  const seen = new Map<string, Array<{ x: number; y: number; em: number; run: TextRun }>>();
  const heavy: TextRun[] = [];
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    const inked = run.glyphs.filter(g => !g.virtual && g.unicode.trim());
    if (inked.length === 0) continue;
    const at = inked.map(g => ({ g, em: Math.hypot(g.tRm.a, g.tRm.b) || 1, key: `${g.charCode}/${run.fontName}/${Math.round(g.tRm.f / 4)}` }));
    let twin: TextRun | null = null;
    const twins = at.filter(({ g, em, key }) => {
      const near = [key, key.replace(/-?\d+$/, n => String(+n - 1)), key.replace(/-?\d+$/, n => String(+n + 1))].flatMap(k => seen.get(k) ?? [])
        .find(o => Math.abs(o.x - g.tRm.e) < em * 0.07 && Math.abs(o.y - g.tRm.f) < em * 0.07 && Math.abs(o.em - em) < em * 0.02);
      if (near) twin = near.run;
      return near;
    });
    if (twin && twins.length >= at.length * 0.8) {
      heavy.push(twin);
      runs.splice(i--, 1);
      continue;
    }
    for (const { g, em, key } of at) seen.set(key, [...(seen.get(key) ?? []), { x: g.tRm.e, y: g.tRm.f, em, run }]);
  }
  return heavy;
}

interface Outer { clips: ClipPathNode[]; matrix: M }
interface Placed { item: PathItem | ImageItem | ShadingItem; matrix: M; page: PDFPageInfo; outer: Outer[] }
interface Layer { matrix: M; text: TextRun[]; fonts: Map<string, FontData>; items: Placed[] }

/** Text a picture was drawn over, such as "place photo here". Scans keep theirs: it makes them searchable. */
function coveredRuns(displayList: DisplayItem[], page: PDFPageInfo, doc: PDFDocumentData): Set<TextRun> {
  const out = new Set<TextRun>();
  const { width, height } = page.mediaBox;
  displayList.forEach((item, at) => {
    if (item.type !== 'image') return;
    const { a, b, c, d, e, f } = item.ctm;
    if (Math.abs(b) + Math.abs(c) > 0.01 || Math.abs(a * d) > width * height * 0.5 || (item.fillAlpha ?? 1) < 1) return;
    const image = getResource(page.resources, 'XObject', item.name, doc.objects);
    if (!(image instanceof PDFStream) || ['SMask', 'Mask', 'ImageMask', 'SMaskInData'].some(k => image.dict.has(k))) return;
    const [x0, y0, x1, y1] = intersect([[Math.min(e, e + a), Math.min(f, f + d), Math.max(e, e + a), Math.max(f, f + d)]], clipBounds(item.clipPaths, (x, y) => [x, y]));
    for (const run of displayList.slice(0, at)) {
      if (run.type !== 'text' || run.invisible || run.glyphs.length === 0) continue;
      const base = run.glyphs[0].tRm.f;
      const size = visualFontSize(run);
      if (run.x > x0 - 1 && run.x + run.width < x1 + 1 && base > y0 - 1 && base + size * 0.7 < y1 + 1) out.add(run);
    }
  });
  return out;
}

/** The page's content and that of every form placed on it (logos, stamps, embedded pages), in drawing order. */
function readLayers(bytes: Uint8Array, page: PDFPageInfo, doc: PDFDocumentData, matrix: M, outer: Outer[], depth = 0): Layer[] {
  const { displayList, textRuns } = interpretPage(bytes, page, doc.objects);
  const layer = (text: TextRun[]): Layer => ({ matrix, text, fonts: text.length ? loadPageFonts(page.resources, doc.objects) : new Map(), items: [] });
  const covered = coveredRuns(displayList, page, doc);
  const out = [layer(covered.size ? textRuns.filter(r => !covered.has(r)) : textRuns)];
  for (const item of displayList) {
    if (item.type === 'path' || item.type === 'image' || item.type === 'shading') {
      if (out[out.length - 1].matrix !== matrix) out.push(layer([]));
      out[out.length - 1].items.push({ item, matrix, page, outer });
    }
    if (item.type !== 'form' || depth > 8) continue;
    const form = getResource(page.resources, 'XObject', item.name, doc.objects);
    if (!(form instanceof PDFStream)) continue;
    const own = form.dict.getArray('Matrix')?.asNumbers();
    const place = mul(item.ctm, matrix);
    const inner = own?.length === 6 ? mul({ a: own[0], b: own[1], c: own[2], d: own[3], e: own[4], f: own[5] }, place) : place;
    const resources = resolveRef(form.dict.get('Resources') as PDFRef, doc.objects);
    out.push(...readLayers(form.getBytes(), resources instanceof PDFDict ? { ...page, resources } : page, doc, inner,
      [...outer, { clips: item.clipPaths, matrix }, ...boxClip(form.dict, inner)], depth + 1));
  }
  return out;
}

/** A form shows nothing outside its box. */
function boxClip(dict: PDFDict, matrix: M): Outer[] {
  const b = dict.getArray('BBox')?.asNumbers();
  if (b?.length !== 4) return [];
  const segments: ClipPathNode['segments'] = [{ type: 'M', points: [b[0], b[1]] }, { type: 'L', points: [b[2], b[1]] }, { type: 'L', points: [b[2], b[3]] }, { type: 'L', points: [b[0], b[3]] }];
  return [{ clips: [{ segments } as ClipPathNode], matrix }];
}

/** Word refuses a whole file over one malformed address. */
function safeUrl(url: string | null): string | null {
  for (const candidate of [url, `https://${url}`]) {
    try {
      if (url) return new URL(candidate!).href;
    } catch { /* try the next one */ }
  }
  return null;
}

function turnRun(r: TextRun, m: M): TextRun {
  if (m.a === 1 && m.e === 0 && m.f === 0) return r;
  const glyphs = r.glyphs.map((g): GlyphPosition => ({ ...g, tRm: mul(g.tRm, m) }));
  const xs = glyphs.map(g => g.tRm.e);
  const ys = glyphs.map(g => g.tRm.f);
  const last = glyphs[glyphs.length - 1];
  if (last) {
    xs.push(last.tRm.e + last.tRm.a * last.textSpaceWidth);
    ys.push(last.tRm.f + last.tRm.b * last.textSpaceWidth);
  }
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return {
    ...r, glyphs, textMatrix: mul(r.textMatrix, m), x, y,
    width: Math.max(...xs) - x, height: Math.max(r.height, Math.max(...ys) - y),
  };
}

const LIGATURES: Record<string, string> = { '\ufb00': 'ff', '\ufb01': 'fi', '\ufb02': 'fl', '\ufb03': 'ffi', '\ufb04': 'ffl', '\ufb05': 'st', '\ufb06': 'st' };
/** Symbol-font bullets and box characters Word would show as empty squares. */
const SYMBOLS: Record<string, string> = {
  '\uf0b7': '•', '\uf0a7': '▪', '\uf0d8': '➢', '\uf0fc': '✓', '\uf076': '❖', '\uf0e0': '→', '\uf06f': '○', '\uf0a8': '□', '\uf0fe': '☑', '\u00ad': '-',
};

function cleanText(t: string, own = false): string {
  // A font that goes along keeps its icons.
  if (own && /^[\ue000-\uf8ff]$/.test(t)) return t;
  // Codes WinAnsi leaves open are bullets by definition.
  return t.replace(/[\u007f\u0081\u008d\u008f\u0090\u009d]/g, '•').replace(/[\ufb00-\ufb06]/g, c => LIGATURES[c]).replace(/[\uf000-\uf0ff\u00ad]/g, c => SYMBOLS[c] ?? '•')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[\u00a0\t\r\n]/g, ' ');
}

/** How much narrower or wider than its height the text is set. */
function squeeze(r: TextRun): number {
  const { a, b, c, d } = r.glyphs[0]?.tRm ?? { a: 1, b: 0, c: 0, d: 1 };
  const ratio = Math.hypot(a, b) / (Math.hypot(c, d) || 1);
  return ratio > 0.3 && ratio < 3 ? Math.round(ratio * 100) / 100 : 1;
}

function styleOf(r: TextRun & { heavy?: boolean }, font: WordFont): CharStyle {
  const stretch = squeeze(r) * (font.stretch ?? 1);
  return {
    font: font.name,
    size: Math.round(visualFontSize(r) * (font.zoom ?? 1) * 2) / 2,
    bold: font.bold || !!r.heavy,
    italic: font.italic,
    ...(r.heavy ? { heavy: true } : {}),
    color: blendOnWhite(hex(r.fillColor), r.fillAlpha),
    ...(stretch > 1.02 || stretch < 0.98 ? { stretch } : {}),
    ...(r.isUnderline ? { underline: true } : {}),
    ...(r.invisible ? { hidden: true } : {}),
    ...(font.substituted && font.metrics ? { fit: font } : {}),
    ...(font.metrics || font.widths ? { face: font } : {}),
  };
}

/**
 * A replacement text (/ActualText) sits on the first glyph drawn for it; the others follow
 * without any text. In Hindi that first glyph can be a thin vowel sign with the letter after
 * it, so give it the width of all of them, or the rest looks like a gap in the word.
 */
function wholeSyllables(runs: TextRun[]): TextRun[] {
  const out: TextRun[] = [];
  for (const run of runs) {
    const prev = out[out.length - 1];
    const last = prev?.glyphs[prev.glyphs.length - 1];
    let blank = 0;
    while (blank < run.glyphs.length && run.glyphs[blank].actualText && !run.glyphs[blank].unicode) blank++;
    if (blank > 0 && last?.actualText) {
      const em = Math.hypot(last.tRm.a, last.tRm.b) || 1;
      const part = run.glyphs.slice(0, blank);
      const end = Math.max(...part.map(g => g.tRm.e + g.textSpaceWidth * Math.hypot(g.tRm.a, g.tRm.b)));
      const beside = Math.abs(part[0].tRm.f - last.tRm.f) < em && part[0].tRm.e > last.tRm.e - em && end < last.tRm.e + em * 4;
      if (beside && end > last.tRm.e + last.textSpaceWidth * em) {
        const width = end - last.tRm.e;
        out[out.length - 1] = {
          ...prev, glyphs: [...prev.glyphs.slice(0, -1), { ...last, textSpaceWidth: width / em, width }],
          width: Math.max(prev.width, end - prev.x),
        };
      }
    }
    if (blank < run.glyphs.length) out.push(blank ? { ...run, glyphs: run.glyphs.slice(blank), x: run.glyphs[blank].tRm.e, width: run.width - (run.glyphs[blank].tRm.e - run.x) } : run);
  }
  return out;
}

/** The bold cut of a font, for text that is only drawn bold: its letters are wider. */
const bolds = new WeakMap<WordFont, WordFont>();
function boldOf(font: WordFont): WordFont {
  let bold = bolds.get(font);
  if (!bold) bolds.set(font, bold = { ...font, bold: true, substituted: true });
  return bold;
}

function runChars(r: TextRun & { heavy?: boolean }, text: string, own: WordFont, baseline: number, height: number): Char[] {
  const font = r.heavy && own.metrics && !own.bold ? boldOf(own) : own;
  const style = styleOf(r, font);
  if (font.pick) for (const g of r.glyphs) if (g.unicode && !g.virtual && !g.actualText) font.pick(g.charCode, cleanText(g.unicode, true));
  if (r.glyphs.map(g => g.unicode).join('') !== text) return spreadChars(text, [r], r.x, r.x + r.width, () => font);
  const rise = baseline - (height - r.glyphs[0].tRm.f);
  if (Math.abs(rise) > style.size * 0.12) style.rise = rise;

  // Letter-spacing, plus what it takes for the replacement font to run as wide as the original.
  const extra: number[] = [];
  for (let i = 0; i < r.glyphs.length; i++) {
    const g = r.glyphs[i];
    const n = r.glyphs[i + 1];
    if (g.virtual || !g.unicode.trim()) continue;
    const em = Math.hypot(g.tRm.a, g.tRm.b);
    let d = 0;
    if (n && !n.virtual && n.unicode.trim()) {
      const gap = n.tRm.e - g.tRm.e - g.textSpaceWidth * em;
      if (Math.abs(gap) < em * 0.7) d += gap;
      extra.push(d);
    }
  }
  extra.sort((a, b) => a - b);
  let spacing = extra.length > 1 ? extra[extra.length >> 1] : 0;
  if (Math.abs(spacing) < 0.1) spacing = 0;
  if (font.substituted && font.metrics) {
    let diff = 0;
    let n = 0;
    for (const g of r.glyphs) {
      if (g.virtual) continue;
      const letters = cleanText(g.unicode);
      let w = 0;
      for (const ch of letters) w += wordCharWidth(font, ch) ?? NaN;
      if (!letters.trim() || !Number.isFinite(w)) continue;
      diff += g.textSpaceWidth * Math.hypot(g.tRm.a, g.tRm.b) - w * style.size * squeeze(r);
      n += letters.length;
    }
    if (n > 0) spacing += diff / n;
  }
  spacing = Math.round(spacing * 20) / 20;
  if (spacing !== 0 && Math.abs(spacing) < style.size * 0.7) style.spacing = spacing;

  const out: Char[] = [];
  const cuts = new Map<WordFont, CharStyle>([[font, style]]);
  for (let i = 0; i < r.glyphs.length; i++) {
    let g = r.glyphs[i];
    const em = Math.hypot(g.tRm.a, g.tRm.b);
    const w = g.textSpaceWidth * em;
    let t = cleanText(g.unicode, !!font.pick);
    let look = style;
    if (font.pick && !g.virtual && !(g.actualText && !g.unicode)) {
      // Unnamed letters can sit on codes that would be tabs or line ends.
      const picked = font.pick(g.charCode, /^[\u0000-\u001f]$/.test(g.unicode) ? '' : t);
      t = picked.text;
      if (picked.word !== font) {
        if (!cuts.has(picked.word)) cuts.set(picked.word, { ...style, face: picked.word });
        look = cuts.get(picked.word)!;
      }
    }
    if (font.gap && t === ' ') {
      const n = r.glyphs[i + 1];
      const p = r.glyphs[i - 1];
      if (n && p && em > 0) font.gap((n.tRm.e - p.tRm.e - p.textSpaceWidth * em) / em);
    }
    // Blank glyphs continue the cluster before them.
    const before = out[out.length - 1];
    // A letter whose width the engine doesn't know leaves a "gap": part or all of that gap is the letter.
    if (t === ' ' && g.virtual && before && before.x1 - before.x0 < 0.01 && /[^\s\p{M}]/u.test(before.t)) {
      const gap = (r.glyphs[i + 1]?.tRm.e ?? g.tRm.e + w) - before.x0;
      before.x1 = before.x0 + (gap < style.size * 0.62 ? gap : gap - style.size * 0.25);
      if (gap < style.size * 0.62) continue;
      g = { ...g, tRm: { ...g.tRm, e: before.x1 } };
    }
    if (!t) { if (out.length) out[out.length - 1].x1 = Math.max(out[out.length - 1].x1, g.tRm.e + w); continue; }
    out.push({ t, x0: g.tRm.e, x1: g.tRm.e + w, style: look });
  }
  return out;
}

/** Characters spaced evenly, for text whose glyphs don't map to letters one by one. */
function spreadChars(text: string, runs: TextRun[], x0: number, x1: number, fontOf: (r: TextRun) => WordFont): Char[] {
  const letters = Array.from(cleanText(text));
  const step = (x1 - x0) / Math.max(1, letters.length);
  const styles = new Map(runs.map(r => [r, styleOf(r, fontOf(r))]));
  let previous = runs[0];
  return letters.map((t, i) => {
    const x = x0 + step * i;
    const over = runs.find(r => x + step / 2 >= r.x && x + step / 2 <= r.x + r.width);
    // Never change style in the middle of a word: its letters' places are guesses.
    if (over && (i === 0 || letters[i - 1] === ' ')) previous = over;
    return { t, x0: x, x1: x + step, style: styles.get(previous)! };
  });
}

function buildRows(all: Array<{ chars: Char[]; baseline: number; line: number }>): Row[] {
  all.sort((a, b) => a.baseline - b.baseline || a.chars[0].x0 - b.chars[0].x0);
  const groups: Array<typeof all> = [];
  for (const l of all) {
    const g = groups[groups.length - 1];
    const size = mainSize(l.chars);
    if (g && isScript(l, g[g.length - 1])) { g.push(l); continue; }
    // Superscripts and lines a hair off share a row, unless they'd overlap.
    if (g && l.baseline - g[0].baseline < Math.max(1, Math.min(size, mainSize(g[0].chars)) * 0.2)
      && !g.some(o => Math.min(right(o.chars), right(l.chars)) - Math.max(o.chars[0].x0, l.chars[0].x0) > size * 0.6)) g.push(l);
    else groups.push([l]);
  }
  return groups.map((g) => {
    g.sort((a, b) => a.chars[0].x0 - b.chars[0].x0);
    const owner: number[] = [];
    const chars: Char[] = [];
    const main = [...g].sort((a, b) => mainSize(b.chars) * b.chars.length - mainSize(a.chars) * a.chars.length)[0];
    const placed = g.flatMap(l => {
      // Marks spread along a line arrive as one text with gaps for the words between.
      const inside = l !== main && l.chars[0].x0 < right(main.chars) && right(l.chars) > main.chars[0].x0;
      return l.chars.filter(c => !inside || c.t.trim()).map(c => ({ c, line: l.line }));
    });
    if (g.length > 1) placed.sort((a, b) => a.c.x0 - b.c.x0);
    for (const [i, { c, line }] of placed.entries()) {
      // A space where a raised mark sits is not a space.
      if (!c.t.trim() && i > 0 && placed[i + 1] && placed[i + 1].c.x0 - placed[i - 1].c.x1 < c.style.size * 0.1) continue;
      chars.push(c);
      owner.push(line);
    }
    for (const l of g) {
      const rise = main.baseline - l.baseline;
      if (l === main || Math.abs(rise) < mainSize(main.chars) * 0.12) continue;
      const made = new Map<CharStyle, CharStyle>();
      for (const c of l.chars) {
        let next = made.get(c.style);
        if (!next) made.set(c.style, next = { ...c.style, rise });
        c.style = next;
      }
    }
    return makeRow(chars, main.baseline, (i) => owner[i] !== owner[i - 1]);
  });
}

/** A small raised or lowered bit touching the text beside it: x², H₂O, a footnote mark. */
function isScript(l: { chars: Char[]; baseline: number }, o: { chars: Char[]; baseline: number }): boolean {
  const [a, b] = [mainSize(l.chars), mainSize(o.chars)];
  if (Math.min(a, b) > Math.max(a, b) * 0.85 || Math.abs(l.baseline - o.baseline) > Math.max(a, b) * 0.5) return false;
  const [big, small] = a > b ? [l, o] : [o, l];
  const reach = Math.max(a, b) * 0.35;
  const x = small.chars[0].x0;
  return right(small.chars) - x < Math.max(a, b) * 6 && big.chars.some(c => c.t.trim() && Math.abs(c.x1 - x) < reach);
}

const right = (chars: Char[]) => Math.max(...chars.map(c => c.x1));

export function mainSize(chars: Char[]): number {
  const count = new Map<number, number>();
  for (const c of chars) if (c.t.trim()) count.set(c.style.size, (count.get(c.style.size) ?? 0) + c.t.length);
  return [...count].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? chars[0]?.style.size ?? 11;
}

export function makeRow(input: Char[], baseline: number, breaks: (i: number) => boolean = () => false): Row {
  let from = 0;
  let to = input.length;
  while (from < to && !input[from].t.trim()) from++;
  while (to > from && !input[to - 1].t.trim()) to--;
  const chars = input.slice(from, to);
  const size = mainSize(chars);
  const pieces: Array<[number, number]> = [];
  let start = 0;
  for (let i = 1; i < chars.length; i++) {
    if (!chars[i].t.trim()) continue;
    let p = i - 1;
    while (p > start && !chars[p].t.trim()) p--;
    const gap = chars[i].x0 - chars[p].x1;
    const split = breaks(from + i) || (p < i - 1 && breaks(from + p + 1));
    if (gap > size * EM_GAP || (split && gap > size * 0.75)) {
      pieces.push([start, p + 1]);
      start = i;
    }
  }
  if (chars.length) pieces.push([start, chars.length]);
  return { chars, pieces, baseline, size, x0: chars[0]?.x0 ?? 0, x1: chars.length ? right(chars) : 0 };
}

function sideTexts(runs: TextRun[], fontOf: (r: TextRun) => WordFont, height: number): SideText[] {
  const out: Array<SideText & { ux: number; uy: number; ex: number; ey: number }> = [];
  for (const r of runs) {
    const g0 = r.glyphs[0].tRm;
    const last = r.glyphs[r.glyphs.length - 1];
    const em = Math.hypot(g0.a, g0.b) || 1;
    const [ux, uy] = [g0.a / em, g0.b / em];
    const style = styleOf(r, fontOf(r));
    const text = cleanText(r.text);
    if (!text.trim()) continue;
    const ex = last.tRm.e + ux * last.textSpaceWidth * em;
    const ey = last.tRm.f + uy * last.textSpaceWidth * em;
    const chars = Array.from(text).map((t): Char => ({ t, x0: 0, x1: 0, style }));
    const prev = out[out.length - 1];
    const size = style.size;
    if (prev && Math.abs(prev.ux - ux) + Math.abs(prev.uy - uy) < 0.02
      && Math.abs((g0.e - prev.ex) * -uy + (g0.f - prev.ey) * ux) < size * 0.3
      && Math.abs((g0.e - prev.ex) * ux + (g0.f - prev.ey) * uy) < size * 1.2) {
      const gap = (g0.e - prev.ex) * ux + (g0.f - prev.ey) * uy;
      if (gap > size * 0.15 && !/ $/.test(prev.chars[prev.chars.length - 1].t)) prev.chars.push({ ...chars[0], t: ' ' });
      prev.chars.push(...chars);
      prev.length += gap + Math.hypot(ex - g0.e, ey - g0.f);
      [prev.ex, prev.ey] = [ex, ey];
      continue;
    }
    out.push({
      kind: 'side-text', x: g0.e, y: height - g0.f, w: 0, h: 0, chars, ux, uy, ex, ey,
      angle: (Math.atan2(uy, ux) * 180) / Math.PI, length: Math.hypot(ex - g0.e, ey - g0.f), height: size * 1.3, faint: r.fillAlpha < 0.9,
    });
  }
  // Bounds from the baseline's start: the box reaches one line up from it.
  return out.map(({ ux, uy, ex, ey, ...s }) => {
    void ex; void ey;
    const up = s.height * 0.8;
    const down = s.height * 0.2;
    const pts = [[0, up], [s.length, up], [0, -down], [s.length, -down]].map(([l, n]) => [
      s.x + l * ux - n * uy, s.y - (l * uy + n * ux)]);
    const xs = pts.map(p => p[0]);
    const ys = pts.map(p => p[1]);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { ...s, x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  });
}

// ─── Vector art ─────────────────────────────────────────────────────────────

const THIN = 2.6;

export type Bounds = [number, number, number, number];
const intersect = (boxes: Bounds[], last: Bounds): Bounds => boxes.reduce((a, b): Bounds =>
  [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])], last);

function clipBounds(clips: ClipPathNode[], point: (x: number, y: number) => [number, number]): Bounds {
  let box: Bounds = [-1e6, -1e6, 1e6, 1e6];
  for (const clip of clips) {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const s of clip.segments) for (let i = 0; i + 1 < s.points.length; i += 2) {
      const [x, y] = point(s.points[i], s.points[i + 1]);
      xs.push(x);
      ys.push(y);
    }
    if (xs.length) box = [Math.max(box[0], Math.min(...xs)), Math.max(box[1], Math.min(...ys)), Math.min(box[2], Math.max(...xs)), Math.min(box[3], Math.max(...ys))];
  }
  return box;
}

function readPath(item: PathItem, point: (x: number, y: number) => [number, number], clip: Bounds, scale: number, model: PageModel, id: number): void {
  if (item.paintType === 'none') return;
  // Patterns have no colour of their own to take over; leaving them out keeps what lies on them readable.
  const filled = item.paintType !== 'stroke' && item.fillColor !== null && item.fillAlpha > 0.02;
  const stroked = item.paintType !== 'fill' && item.strokeColor !== null && item.strokeAlpha > 0.02;
  if (!filled && !stroked) return;
  const fill = filled ? hex(item.fillColor) : undefined;
  const stroke = stroked ? hex(item.strokeColor) : undefined;
  const lw = Math.max(0.25, item.lineWidth * scale);

  // Subpaths one by one: a table is often a single path of many boxes.
  const subs: Segment[][] = [];
  for (const s of item.segments) {
    const points: number[] = [];
    for (let i = 0; i + 1 < s.points.length; i += 2) points.push(...point(s.points[i], s.points[i + 1]));
    if (s.type === 'M' || subs.length === 0) subs.push([]);
    subs[subs.length - 1].push({ type: s.type, points });
  }
  const rest: Segment[][] = [];
  for (const sub of subs) {
    const pts = sub.flatMap(s => (s.type === 'Z' ? [] : [s.points.slice(-2) as [number, number]]));
    if (pts.length < 2) continue;
    const xs = pts.map(p => p[0]);
    const ys = pts.map(p => p[1]);
    let [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const straight = sub.every(s => s.type !== 'C');
    const boxy = straight && pts.every(([x, y]) => (Math.abs(x - x0) < 0.3 || Math.abs(x - x1) < 0.3) && (Math.abs(y - y0) < 0.3 || Math.abs(y - y1) < 0.3));
    x0 = Math.max(x0, clip[0]); y0 = Math.max(y0, clip[1]); x1 = Math.min(x1, clip[2]); y1 = Math.min(y1, clip[3]);
    if (x1 < x0 || y1 < y0) continue;
    if (!boxy) { rest.push(sub); continue; }
    const [w, h] = [x1 - x0, y1 - y0];
    if (fill && (w > 0.05 || h > 0.05)) {
      if (h <= THIN && w > h * 2) model.hRules.push({ x0, x1, y: (y0 + y1) / 2, w: Math.max(h, 0.25), color: fill, id });
      else if (w <= THIN && h > w * 2) model.vRules.push({ x: (x0 + x1) / 2, y0, y1, w: Math.max(w, 0.25), color: fill, id });
      else if (w > 0.3 && h > 0.3) model.fills.push({ x: x0, y: y0, w, h, color: fill, alpha: item.fillAlpha, id });
    }
    if (stroke) {
      if (h < 0.3 && w > 0.3) model.hRules.push({ x0, x1, y: y0, w: lw, color: stroke, id });
      else if (w < 0.3 && h > 0.3) model.vRules.push({ x: x0, y0, y1, w: lw, color: stroke, id });
      else {
        const n = pts.length;
        const closed = n >= 4 || sub.some(s => s.type === 'Z');
        // Frames are drawings; only thin lines can be a table's.
        if (!closed || lw > 6) { rest.push(sub); continue; }
        model.hRules.push({ x0, x1, y: y0, w: lw, color: stroke, id }, { x0, x1, y: y1, w: lw, color: stroke, id });
        model.vRules.push({ x: x0, y0, y1, w: lw, color: stroke, id }, { x: x1, y0, y1, w: lw, color: stroke, id });
      }
    }
  }
  if (rest.length === 0) return;
  const path = rest.flat();
  const xs = path.flatMap(s => s.points.filter((_, i) => i % 2 === 0));
  const ys = path.flatMap(s => s.points.filter((_, i) => i % 2 === 1));
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const shape: Shape = {
    kind: 'shape', x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y, path, fill, fillAlpha: item.fillAlpha,
    stroke, strokeWidth: lw, id,
  };
  if (shape.x > clip[2] || shape.y > clip[3] || shape.x + shape.w < clip[0] || shape.y + shape.h < clip[1]) return;
  // Charts and logos draw many small paths alike: one shape for each run of them.
  const prev = model.shapes[model.shapes.length - 1];
  if (prev?.path && !prev.gradient && prev.id === id - 1 && prev.fill === fill && prev.stroke === stroke && prev.fillAlpha === shape.fillAlpha
    && prev.strokeWidth === lw && prev.path.length < 3000 && !(prev.fill && overlap(prev, shape))) {
    const [r, b] = [Math.max(prev.x + prev.w, x + shape.w), Math.max(prev.y + prev.h, y + shape.h)];
    prev.path.push(...path);
    prev.x = Math.min(prev.x, x);
    prev.y = Math.min(prev.y, y);
    prev.w = r - prev.x;
    prev.h = b - prev.y;
    prev.id = id;
  } else model.shapes.push(shape);
}

/** An area painted with a pattern, such as a picture in a round frame: Word gets it as a picture. */
async function patternPicture(
  item: PathItem, matrix: M, height: number, page: PDFPageInfo, doc: PDFDocumentData, clip: Bounds, id: number,
): Promise<Picture | null> {
  // Only for upright pages and forms: the pixels aren't turned.
  if (Math.abs(matrix.b) + Math.abs(matrix.c) > 1e-6 || matrix.a <= 0 || matrix.d <= 0) return null;
  const at = (x: number, y: number): [number, number] => [x * matrix.a + matrix.e, height - (y * matrix.d + matrix.f)];
  const [x0, y1] = at(item.x, item.y);
  const [x1, y0] = at(item.x + item.width, item.y + item.height);
  const [left, top, right, bottom] = intersect([[x0, y0, x1, y1]], clip);
  if (right - left < 1 || bottom - top < 1) return null;
  const box = { x: (left - matrix.e) / matrix.a, y: (height - bottom - matrix.f) / matrix.d, width: (right - left) / matrix.a, height: (bottom - top) / matrix.d };
  const pixels = await rasterize([item], page, doc.objects, box, Math.min(3, 2400 / Math.max(box.width, box.height)));
  if (!pixels) return null;
  const media = { bytes: encodePng(pixels.data, pixels.width, pixels.height), ext: 'png' as const, key: `pattern${page.index}/${id}/${left}/${top}` };
  return { kind: 'picture', x: left, y: top, w: right - left, h: bottom - top, rotation: 0, flipH: false, flipV: false, media, behind: false, id };
}

const overlap = (a: Shape, b: Shape) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

async function readImage(
  item: ImageItem, upright: M, height: number, page: PDFPageInfo, doc: PDFDocumentData, id: number, clip: Bounds,
): Promise<Picture | null> {
  const m = mul(item.ctm, upright);
  const w = Math.hypot(m.a, m.b);
  const h = Math.hypot(m.c, m.d);
  if (w < 0.5 || h < 0.5) return null;
  const media = await mediaFor(item, page, doc.objects);
  if (!media) return null;
  const cx = m.e + (m.a + m.c) / 2;
  const cy = height - (m.f + (m.b + m.d) / 2);
  const flipV = m.a * m.d - m.b * m.c < 0;
  // Word turns clockwise.
  let rotation = (-Math.atan2(m.b, m.a) * 180) / Math.PI;
  if (Math.abs(rotation) < 0.05) rotation = 0;
  const picture: Picture = {
    kind: 'picture', x: cx - w / 2, y: cy - h / 2, w, h, rotation, flipH: false, flipV, media, behind: false, id,
  };
  if (rotation === 0 && !flipV) {
    const x0 = Math.max(picture.x, clip[0]);
    const y0 = Math.max(picture.y, clip[1]);
    const x1 = Math.min(picture.x + w, clip[2]);
    const y1 = Math.min(picture.y + h, clip[3]);
    if (x1 <= x0 || y1 <= y0) return null;
    const crop: [number, number, number, number] = [(x0 - picture.x) / w, (y0 - picture.y) / h, (picture.x + w - x1) / w, (picture.y + h - y1) / h];
    if (crop.some(c => c > 0.004)) Object.assign(picture, { crop, x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  return picture;
}

/** "1. Fill in" looks like a title until "2. Send it" turns up with its text at the same place. */
function numberedItems(rows: Row[]): void {
  const found = rows.flatMap((row) => {
    const m = /^(\(?)(\d{1,3}|[a-z]|[ivx]{2,5})([.)]) +(?=\S)/i.exec(row.chars.map(c => (c.t.length === 1 ? c.t : 'x')).join(''));
    if (!m || row.chars[m[0].length].style.bold) return [];
    const digits = /\d/.test(m[2]);
    const x = row.chars[m[0].length].x0;
    const kind = (k: string) => `${m[1]}${k}${m[3]}`;
    // "i", "v" and "x" can be letters or roman numbers.
    const asRoman = /^[ivx]+$/i.test(m[2]) ? [{ row, kind: kind(m[2] < 'a' ? 'I' : 'i'), value: roman(m[2]), x }] : [];
    if (m[2].length > 1 && !digits) return asRoman;
    return [{ row, kind: kind(digits ? '1' : m[2] < 'a' ? 'A' : 'a'), value: digits ? Number(m[2]) : m[2].charCodeAt(0), x }, ...asRoman];
  });
  for (const a of found) {
    if (found.some(b => b.kind === a.kind && Math.abs(b.value - a.value) === 1 && Math.abs(b.x - a.x) < 1.5)) a.row.chars[0].numbered = true;
  }
}

/** Browsers draw list bullets as little circles and squares: turn them back into characters. */
function drawnBullets(model: PageModel): void {
  const take = (x: number, y: number, w: number, h: number, mark: string, color: string): boolean => {
    if (Math.abs(w - h) > 0.8) return false;
    const mid = y + h / 2;
    const row = model.rows.find(r => w > r.size * 0.12 && w < r.size * 0.55 && mid < r.baseline - r.size * 0.1 && mid > r.baseline - r.size * 0.6
      && r.x0 > x + w && r.x0 - x - w < r.size * 2);
    if (!row || !row.chars.length) return false;
    const style: CharStyle = { font: 'Arial', size: row.size, bold: false, italic: false, color };
    const i = model.rows.indexOf(row);
    model.rows[i] = makeRow([{ t: mark, x0: x, x1: x + w, style }, ...row.chars], row.baseline);
    return true;
  };
  model.shapes = model.shapes.filter(s => !s.path?.some(p => p.type === 'C') || s.path.filter(p => p.type === 'M').length !== 1
    || !take(s.x, s.y, s.w, s.h, s.fill ? '•' : '○', s.fill ?? s.stroke ?? '000000'));
  model.fills = model.fills.filter(f => !take(f.x, f.y, f.w, f.h, '▪', f.color));
}

// ─── Marks on text ──────────────────────────────────────────────────────────

/** Apply a style change to the characters whose centres lie in [x0, x1]. */
function restyle(row: Row, x0: number, x1: number, change: Partial<CharStyle>): boolean {
  const made = new Map<CharStyle, CharStyle>();
  let hit = false;
  for (const c of row.chars) {
    const mid = (c.x0 + c.x1) / 2;
    if (mid < x0 || mid > x1) continue;
    hit = true;
    let next = made.get(c.style);
    if (!next) made.set(c.style, next = { ...c.style, ...change });
    c.style = next;
  }
  return hit;
}

/** Underlines, strike-throughs and highlights become character formatting. */
function decorate(model: PageModel): void {
  const fits = (row: Row, x0: number, x1: number) => {
    const slack = row.size * 0.45;
    const inside = row.chars.filter(c => c.t.trim() && (c.x0 + c.x1) / 2 > x0 && (c.x0 + c.x1) / 2 < x1);
    if (inside.length === 0) return false;
    return Math.abs(inside[0].x0 - x0) < slack && Math.abs(inside[inside.length - 1].x1 - x1) < slack;
  };
  model.hRules = model.hRules.filter((rule) => {
    if (rule.w > 2.2) return true;
    // Part of a grid: a border, however close to the text.
    if (model.vRules.some(v => v.x > rule.x0 - 1.5 && v.x < rule.x1 + 1.5 && v.y0 < rule.y + 1.5 && v.y1 > rule.y - 1.5)) return true;
    for (const row of model.rows) {
      const drop = rule.y - row.baseline;
      if (drop > row.size * 0.3 || drop < -row.size * 0.45 || !fits(row, rule.x0, rule.x1)) continue;
      restyle(row, rule.x0, rule.x1, drop > -row.size * 0.1 ? { underline: true } : { strike: true });
      return false;
    }
    return true;
  });
  model.fills = model.fills.filter((f: FillRect) => {
    for (const row of model.rows) {
      if (f.h > row.size * 1.9 || row.baseline > f.y + f.h + 1 || row.baseline - row.size * 0.7 < f.y - 1) continue;
      if (f.w >= (row.x1 - row.x0) * 0.98 && f.w > row.x1 - row.x0 + row.size * 0.9) continue;
      if (!fits(row, f.x, f.x + f.w)) continue;
      if (f.color !== 'FFFFFF') restyle(row, f.x, f.x + f.w, { shade: blendOnWhite(f.color, f.alpha) });
      return false;
    }
    return true;
  });
}

export function blendOnWhite(color: string, alpha: number): string {
  if (alpha >= 0.99) return color;
  return [0, 2, 4].map((i) => {
    const v = parseInt(color.slice(i, i + 2), 16);
    return Math.round(v * alpha + 255 * (1 - alpha)).toString(16).padStart(2, '0');
  }).join('').toUpperCase();
}

export type { HRule, VRule };
