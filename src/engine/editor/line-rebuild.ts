/**
 * Line rebuild — commits a text edit by re-setting only the lines it changes.
 *
 * The old approach rewrote each text operator in place, painted a white box over
 * the old words and then nudged the neighbours. That erased table rules and
 * coloured cells, and pushed long lines into the next column.
 *
 * Here every glyph the edit keeps is drawn again with its own character code,
 * font, colour and spacing; only typed characters are encoded anew. The line is
 * then laid out the way it was set — left, centred, right or justified — inside
 * the room it has. Words that no longer fit wrap to the next line of the
 * paragraph. All other bytes of the content stream stay exactly as they were.
 *
 * Returns null for text it does not handle (shaped scripts, /ActualText spans,
 * rotated lines), so callers can fall back to the per-run editor.
 */

import { parseContentStream, type CSInstruction } from '../content/operator-lexer';
import {
  interpretPage,
  type GlyphPosition,
  type ImageItem,
  type PathItem,
  type TextRun,
} from '../content/interpreter';
import { appendIsolatedContent } from '../content/append-isolation';
import { loadFont, type FontData } from '../fonts/font-parser';
import { ensureFallbackFont } from '../fonts/font-augmentation';
import { drawsCode } from '../fonts/font-repair';
import { DEVANAGARI, ensureEmbeddedFallback, shapeWithFallback } from '../fonts/embedded-fallback';
import { buildDocumentFlow } from '../flow';
import type { TextLine } from '../flow/types';
import { resolveRunStyleFlags } from '../flow/metrics';
import { ensureStandard14Font, resolveStyledFontName } from '../flow/style-edit';
import { resolveRef } from '../parser/parser';
import {
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRef,
  PDFString,
  type PDFPageInfo,
} from '../types';
import { compileInstructions, encodeTextForFont, isEncodingLossy } from './text-editor';
import { hasComplexScriptText } from './indic-cluster-encoder';

type M = [number, number, number, number, number, number];
const ID: M = [1, 0, 0, 1, 0, 0];
const mul = (m: M, n: M): M => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
const num = (o: PDFObject | undefined) => (o instanceof PDFNumber ? o.value : 0);
const isShow = (op: string) => op === 'Tj' || op === 'TJ' || op === "'" || op === '"';

export interface LineRebuildOptions {
  /** CSS-style [r,g,b] (0–1) painted over the scan under an edited OCR line. */
  coverColor?: [number, number, number];
}

export interface LineRebuildResult {
  bytes: Uint8Array;
  /** Typed code points no available font can draw. */
  missing: number[];
  /** True when words moved to another line of the paragraph. */
  wrapped: boolean;
}

/** A drawn character: one kept glyph or one typed character. */
interface Atom {
  text: string;
  /** Character code bytes as hex; null for a gap with no glyph (virtual space). */
  hex: string | null;
  /** Advance in ems without letter-spacing. */
  w: number;
  /** What the glyph itself moves the pen by, where that isn't `w` (a space set narrower or wider). */
  adv?: number;
  /** Page points per em. */
  em: number;
  /** Resource name of the font to draw with. */
  font: string;
  /** Instruction whose graphics state (colour, render mode…) the glyph uses. */
  op: number;
  /** Source glyph for kept atoms. */
  src?: PageGlyph;
  /** Every glyph of a letter cluster or shaped word, placed relative to x, y (page points). */
  parts?: Array<{ hex: string; dx: number; dy: number; w: number; font: string; op: number; seq?: number }>;
  /** Text to record for copy and search when the glyphs alone don't spell it. */
  actual?: string;
  /** Horizontal compression applied to make a line fit (1 = none). */
  squeeze?: number;
  /** Letter size compared with what the operator sets (1 = same); `em` includes it. */
  scale?: number;
  /** Set on the glyphs of a shaped word while writing it out. */
  inSpan?: boolean;
  spanEnd?: boolean;
  /** The glyph this one stands in for, when only its look changed. */
  was?: PageGlyph;
  /** Colour to draw it in, if not the one already set. */
  color?: [number, number, number];
  /** Position chosen by layout. */
  x: number;
  y: number;
}

interface PageGlyph {
  g: GlyphPosition;
  run: TextRun;
}

interface TextState {
  ctm: M;
  tlm: M;
  font: string;
  size: number;
  tc: number;
  tw: number;
  tz: number;
  ts: number;
  tl: number;
  tr: number;
}

const isSpace = (a: { text: string }) => a.text === ' ' || a.text === '\u00a0';
const glyphEm = (g: GlyphPosition) => Math.hypot(g.tRm.a, g.tRm.b);
const glyphAdvance = (g: GlyphPosition) => g.textSpaceWidth * glyphEm(g);

/** Which characters of `next` survive from `prev` (longest common subsequence). */
export function diffKeep(prev: string[], next: string[]): Int32Array {
  const keep = new Int32Array(next.length).fill(-1);
  let head = 0;
  while (head < prev.length && head < next.length && prev[head] === next[head]) {
    keep[head] = head;
    head++;
  }
  let tail = 0;
  while (
    tail < prev.length - head && tail < next.length - head
    && prev[prev.length - 1 - tail] === next[next.length - 1 - tail]
  ) {
    keep[next.length - 1 - tail] = prev.length - 1 - tail;
    tail++;
  }
  const a = prev.slice(head, prev.length - tail);
  const b = next.slice(head, next.length - tail);
  if (a.length === 0 || b.length === 0 || a.length * b.length > 400_000) return keep;
  // Whole words only: stray letter matches would mix old and new glyphs.
  const wa = tokens(a);
  const wb = tokens(b);
  const table = Array.from({ length: wa.length + 1 }, () => new Uint16Array(wb.length + 1));
  for (let i = wa.length - 1; i >= 0; i--) {
    for (let j = wb.length - 1; j >= 0; j--) {
      table[i][j] = wa[i].text === wb[j].text
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  for (let i = 0, j = 0; i < wa.length && j < wb.length;) {
    if (wa[i].text === wb[j].text) {
      for (let k = 0; k < wa[i].length; k++) keep[head + wb[j].start + k] = head + wa[i].start + k;
      i++;
      j++;
    } else if (table[i + 1][j] >= table[i][j + 1]) i++;
    else j++;
  }
  return keep;
}

function tokens(chars: string[]): Array<{ text: string; start: number; length: number }> {
  const out: Array<{ text: string; start: number; length: number }> = [];
  for (let i = 0; i < chars.length;) {
    let j = i + 1;
    const space = /\s/.test(chars[i]);
    while (j < chars.length && /\s/.test(chars[j]) === space) j++;
    out.push({ text: chars.slice(i, j).join('\u0000'), start: i, length: j - i });
    i = j;
  }
  return out;
}

export function rebuildLineEdit(
  contentBytes: Uint8Array,
  page: PDFPageInfo,
  objects: Map<string, PDFObject>,
  line: TextLine,
  newText: string,
  options: LineRebuildOptions = {},
): LineRebuildResult | null {
  // Right-to-left text needs reordering, which this layout does not do.
  if (/[\u0590-\u08ff\ufb1d-\ufeff]/.test(newText + line.text)) return null;

  const { instructions, ctx } = readPage(contentBytes, page, objects);

  // ── The edited line, as laid out on the page now ──
  const current = sameLine(line, ctx);
  if (!current) return null;

  const simple = hasComplexScriptText(newText) || hasComplexScriptText(line.text) ? null : atomsOf(current, ctx);
  const oldAtoms = simple ?? clusterAtoms(current, ctx);
  if (!oldAtoms) return null;

  const invisible = current.runs.some(r => r.invisible);
  if (invisible) return rebuildHiddenLine(contentBytes, instructions, current, newText, ctx, options);
  const edited = simple ? applyTyping(simple, newText, current, ctx) : applyWords(oldAtoms, newText, current, ctx);
  if (!edited) return null;

  const layout = layoutEdit(current, oldAtoms, edited, ctx);
  adjustDecorations(instructions, current, oldAtoms, layout.placed, ctx);
  settleActualText(instructions, oldAtoms, layout.placed);

  const bytes = emit(contentBytes, instructions, layout, ctx);
  if (!bytes) return null;
  return { bytes, missing: ctx.missing, wrapped: layout.wrapped };
}

export interface LineLook {
  color?: [number, number, number];
  bold?: boolean;
  italic?: boolean;
}

/**
 * Change the colour or weight of part of a line, and of nothing else. Null for
 * text it can't handle.
 */
export function restyleLine(
  contentBytes: Uint8Array, page: PDFPageInfo, objects: Map<string, PDFObject>, line: TextLine, start: number, end: number, look: LineLook,
): Uint8Array | null {
  const { instructions, ctx } = readPage(contentBytes, page, objects);
  const current = sameLine(line, ctx);
  if (!current || current.runs.some(r => r.invisible)) return null;
  const complex = hasComplexScriptText(current.text);
  const old = (complex ? null : atomsOf(current, ctx)) ?? clusterAtoms(current, ctx);
  if (!old) return null;
  const whole = start <= 0 && end >= current.text.length;
  if (!whole && old.reduce((n, a) => n + a.text.length, 0) !== current.text.length) return null;

  let at = 0;
  const picked = old.map(a => {
    const from = at;
    at += a.text.length;
    return whole || (from < end && at > start) || (a.text === '' && from > start && from < end);
  });
  const reweigh = look.bold !== undefined || look.italic !== undefined;
  let faces = 0;
  const next: Atom[] = [];
  for (let i = 0; i < old.length; i++) {
    const a = old[i];
    if (!picked[i]) { next.push(a); continue; }
    const painted: Atom = look.color ? { ...a, color: look.color } : a;
    const now = resolveRunStyleFlags(a.font, fontOf(ctx, a.font) ?? undefined);
    const want = { bold: look.bold ?? now.bold, italic: look.italic ?? now.italic };
    if (!reweigh || a.hex === null || (want.bold === now.bold && want.italic === now.italic)) { next.push(painted); continue; }
    if (complex) {
      // Joined letters are set again a word at a time.
      let to = i + 1;
      while (to < old.length && picked[to] && !isSpace(old[to])) to++;
      const word = old.slice(i, to).map(x => x.text).join('');
      const style: Atom = { ...painted, parts: undefined, src: undefined, actual: undefined };
      const set = hasComplexScriptText(word) ? shapeWord(word, style, ctx, want) : null;
      if (hasComplexScriptText(word) && !set) return null;
      next.push(...(set ? [set] : Array.from(word, ch => inFace(ch, style, want, ctx) ?? style)));
      i = to - 1;
      faces++;
      continue;
    }
    const set = inFace(a.text, painted, want, ctx);
    if (!set) {
      // Ligatures go letter by letter where the new cut has none.
      const letters = Array.from(a.text.replace(/[\ufb00-\ufb06]/g, c => c.normalize('NFKC')), ch => inFace(ch, painted, want, ctx));
      if (letters.length > 1 && letters.every(l => l !== null)) {
        next.push(...letters.map((l, k) => (k === 0 ? { ...l, was: a.src } : l)));
        faces++;
        continue;
      }
    }
    next.push(set ? { ...set, was: a.src } : painted);
    if (set && isSpace(a)) next[next.length - 1] = { ...set, was: a.src, adv: a.adv ?? a.w };
    if (set) faces++;
  }
  if (!look.color && faces === 0) return reweigh ? contentBytes : null;

  let layout: Layout = { placed: next, changed: [current], wrapped: false };
  if (faces > 0) {
    layout = layoutEdit(current, old, next, ctx);
    adjustDecorations(instructions, current, old, layout.placed, ctx);
  }
  settleActualText(instructions, old, layout.placed);
  return emit(contentBytes, instructions, layout, ctx);
}

/** A letter in the bold, italic or plain cut of its font: one the page has, else the closest there is. */
function inFace(text: string, style: Atom, want: { bold: boolean; italic: boolean }, ctx: Ctx): Atom | null {
  const base: Atom = { ...style, src: undefined, parts: undefined, adv: undefined, actual: undefined };
  const font = fontOf(ctx, style.font);
  const family = familyOf(font);
  for (const name of new Set(ctx.pageGlyphs.map(p => p.run.fontName))) {
    const other = fontOf(ctx, name);
    if (name === style.font || !other || familyOf(other) !== family) continue;
    const flags = resolveRunStyleFlags(name, other);
    if (flags.bold !== want.bold || flags.italic !== want.italic) continue;
    const enc = encodeOne(text, other, ctx, name);
    if (enc) return { ...base, font: name, hex: enc.hex, w: enc.w };
  }
  if (Array.from(text).length !== 1) return null;
  if (font && !font.fontBytes && font.standardMetrics) {
    const name = ensureStandard14Font(ctx.page, ctx.objects, resolveStyledFontName(font.baseFont, want.bold, want.italic));
    ctx.fonts.delete(name ?? '');
    const enc = name ? encodeOne(text, fontOf(ctx, name), ctx, name) : null;
    if (name && enc) return { ...base, font: name, hex: enc.hex, w: enc.w };
  }
  const embedded = ensureEmbeddedFallback(ctx.page, ctx.objects, font, want, text);
  if (embedded) return { ...base, font: embedded.name, hex: embedded.hex, w: embedded.width };
  const code = winAnsiCode(text);
  if (code === null) return null;
  const name = ensureFallbackFont(ctx.page, ctx.objects, want);
  ctx.fonts.delete(name);
  return { ...base, font: name, hex: code.toString(16).padStart(2, '0'), w: (fontOf(ctx, name)?.widths.get(code) ?? 556) / 1000 };
}

/** The operators that set the fill (or line) colour in effect at an instruction. */
export function colorOpsAt(ins: CSInstruction[], index: number, stroke = false): CSInstruction[] {
  const [space, plain, set] = stroke ? ['CS', /^(G|RG|K)$/, /^(SC|SCN)$/] : ['cs', /^(g|rg|k)$/, /^(sc|scn)$/];
  let now: CSInstruction[] = [];
  const stack: CSInstruction[][] = [];
  for (let i = 0; i < index; i++) {
    const { operator } = ins[i];
    if (operator === 'q') stack.push(now);
    else if (operator === 'Q') now = stack.pop() ?? now;
    else if (operator === space || plain.test(operator)) now = [ins[i]];
    else if (set.test(operator)) now = [...now.filter(n => n.operator === space), ins[i]];
  }
  return now.length > 0 ? now : [{ operator: stroke ? 'G' : 'g', operands: [new PDFNumber(0)], offset: 0 }];
}

/** The page as it is now: what every edit here starts from. */
function readPage(contentBytes: Uint8Array, page: PDFPageInfo, objects: Map<string, PDFObject>): { instructions: CSInstruction[]; ctx: Ctx } {
  const instructions = parseContentStream(contentBytes);
  const interpreted = interpretPage(contentBytes, page, objects);
  const pageGlyphs: PageGlyph[] = [];
  const bySeq = new Map<number, PageGlyph>();
  for (const run of interpreted.textRuns) {
    for (const g of run.glyphs) {
      if (g.virtual || g.seq === undefined || g.op === undefined) continue;
      const pg = { g, run };
      pageGlyphs.push(pg);
      bySeq.set(g.seq, pg);
    }
  }
  return {
    instructions,
    ctx: {
      page,
      objects,
      pageGlyphs,
      bySeq,
      lines: buildDocumentFlow(interpreted.textRuns).lines.map(trimEdges),
      paths: interpreted.displayList.filter((d): d is PathItem => d.type === 'path'),
      images: interpreted.displayList.filter((d): d is ImageItem => d.type === 'image'),
      fonts: new Map(),
      missing: [],
      pageRight: page.mediaBox.x + page.mediaBox.width,
      pageLeft: page.mediaBox.x,
    },
  };
}

/** The line on the page now that `line` was read from, or null if it has changed since. */
function sameLine(line: TextLine, ctx: Ctx): TextLine | null {
  const first = line.runs.flatMap(r => r.glyphs).find(g => g.seq !== undefined && !g.virtual);
  if (!first || ctx.bySeq.get(first.seq!)?.g.charCode !== first.charCode) return null;
  const now = ctx.lines.find(l => l.runs.some(r => r.glyphs.some(g => g.seq === first.seq)));
  return now?.text === line.text ? now : null;
}

// ─── Whole paragraphs ───────────────────────────────────────────────────────

export interface ParagraphOptions {
  /** New text; line breaks in it are kept. Without it the words stay as they are. */
  text?: string;
  /** Move the right edge by this many points. */
  widen?: number;
  /** The most lines it may take. */
  maxLines?: number;
  /** How small letters may get when there is no room otherwise (1 = never smaller). */
  minScale?: number;
}

export type ParagraphResult =
  | { bytes: Uint8Array; missing: number[]; lines: number; scale: number }
  /** There is no room. `letters` is about how many would fit. */
  | { bytes: null; lines: number; letters: number };

/** All lines of the paragraph that `line` belongs to. */
export function paragraphLines(contentBytes: Uint8Array, page: PDFPageInfo, objects: Map<string, PDFObject>, line: TextLine): TextLine[] {
  const { ctx } = readPage(contentBytes, page, objects);
  const now = sameLine(line, ctx);
  return now ? columnOf(now, ctx, Math.max(1.2, now.fontSize * 0.12)) : [line];
}

/**
 * Set a paragraph anew: same fonts, sizes, colours, indent, alignment and line
 * spacing, with other words or another width. Null for text it can't handle.
 */
export function rebuildParagraph(
  contentBytes: Uint8Array, page: PDFPageInfo, objects: Map<string, PDFObject>, given: TextLine[], options: ParagraphOptions,
): ParagraphResult | null {
  const { instructions, ctx } = readPage(contentBytes, page, objects);
  const lines = given.map(l => sameLine(l, ctx)).filter((l): l is TextLine => !!l).sort((a, b) => b.baseline - a.baseline);
  if (lines.length === 0 || lines.length < given.length || lines.some(l => l.runs.some(r => r.invisible))) return null;
  // Side by side, they are cells or columns.
  if (lines.some((l, i) => i > 0 && lines[i - 1].baseline - l.baseline < l.fontSize * 0.6)) return null;
  const lineText = lines.map(l => l.text.trim()).join(' ');
  if (/[\u0590-\u08ff\ufb1d-\ufeff]/.test((options.text ?? '') + lineText)) return null;

  // ── What is there, as one long line with natural word gaps ──
  const complex = hasComplexScriptText(options.text ?? '') || hasComplexScriptText(lineText);
  const drawn: Atom[][] = [];
  let old: Atom[] = [];
  for (const l of lines) {
    const own = (complex ? null : atomsOf(l, ctx)) ?? clusterAtoms(l, ctx);
    if (!own || own.length === 0) return null;
    drawn.push(own);
    old = joinLines(old, trimStart(trimEnd(own)), a => spaceLike(a, l, ctx), ctx);
  }
  // As the lines read once they are one: without the hyphens of words split over two lines.
  const oldText = complex ? lineText : old.map(a => a.text).join('');
  const text = (options.text ?? oldText).trim();
  if (!text) return null;

  const first = lines[0];
  const near = Math.max(1.2, first.fontSize * 0.12);
  const right = Math.max(...lines.map(l => l.rightEdge));
  const onEdge = (l: TextLine) => Math.abs(l.rightEdge - right) < near;
  const body = lines.slice(0, -1);
  const justified = body.length > 0 && body.every(onEdge)
    && (body.length > 1 || first.isJustified || ctx.lines.filter(l => !lines.includes(l) && onEdge(l)).length > 1);
  const found = blockFor(first, ctx);
  const align: Align = justified ? 'justify' : found.align === 'justify' ? 'left' : found.align;

  const oneLine = { ...first, text: oldText, runs: lines.flatMap(l => l.runs) };
  const plain = text.replace(/\s+/g, ' ');
  const edited = plain === oldText.replace(/\s+/g, ' ') && options.text === undefined ? old.map(a => ({ ...a }))
    : complex ? applyWords(old, plain, oneLine, ctx) : applyTyping(old, plain, oneLine, ctx);
  if (!edited || edited.length === 0) return null;
  let all = edited.map((a): Atom => (!isSpace(a) || (align !== 'justify' && a.src) ? a
    : a.src ? { ...a, src: undefined, w: naturalSpace(a, ctx) } : a.w < 1.2 ? { ...a, w: Math.min(a.w, 0.3) } : a));

  // ── A number or bullet stays where it is, and the lines hang beside it ──
  let hang = lines[1]?.x ?? first.x;
  let marker: Atom[] = [];
  const startsAt = drawn[0].findIndex((a, i) => i > 0 && !isSpace(a) && isSpace(drawn[0][i - 1]));
  if (isMarkerStart(first) && startsAt > 0 && first.text.trim().split(/\s+/)[0] === plain.split(' ')[0]) {
    const textX = drawn[0][startsAt].x;
    if (lines.length === 1 || Math.abs(textX - hang) < first.fontSize) {
      const end = all.findIndex(isSpace);
      if (end > 0) {
        marker = all.slice(0, end);
        all = trimStart(all.slice(end));
        if (lines.length === 1) hang = textX;
      }
    }
  }
  const firstLeft = marker.length > 0 ? drawn[0][startsAt].x : first.x;

  // Line breaks in the text, found again by counting words.
  const parts: Atom[][] = [];
  const counts = text.split(/\n/).map(t => t.trim().split(/\s+/).filter(Boolean).length);
  if (marker.length > 0) counts[0]--;
  let rest = all;
  counts.forEach((count, i) => {
    if (count <= 0) return;
    let words = 0;
    let to = 0;
    while (to < rest.length && (words < count || !isSpace(rest[to]))) {
      if (!isSpace(rest[to]) && (to + 1 === rest.length || isSpace(rest[to + 1]))) words++;
      to++;
    }
    if (i === counts.length - 1) to = rest.length;
    parts.push(trimEnd(rest.slice(0, to)));
    rest = trimStart(rest.slice(to));
  });

  // ── Where it may go ──
  const edge = ctx.pageRight - 4;
  const ownRight = align === 'left' ? Math.max(right, found.right) : right;
  const wide = options.widen === undefined ? ownRight : Math.max(hang + first.fontSize * 3, Math.min(edge, right + options.widen));
  const pitch = lines.length > 1 ? (first.baseline - lines[lines.length - 1].baseline) / (lines.length - 1) : found.pitch;
  const left = align === 'center' && options.widen === undefined ? found.left : Math.min(first.x, hang);
  const block: Block = { lines, align, left, right: align === 'center' && options.widen === undefined ? found.right : wide, pitch, wrapLeft: hang };
  const tracking = trackingOf(old);

  const flow = (scale: number): Array<{ atoms: Atom[]; ends: boolean }> => {
    const out: Array<{ atoms: Atom[]; ends: boolean }> = [];
    for (const part of parts) {
      let carry = scale === 1 ? part : part.map(a => ({ ...a, scale, em: a.em * scale }));
      while (carry.length > 0) {
        const from = align === 'center' || align === 'right' ? block.left : out.length === 0 ? firstLeft : hang;
        const room = block.right - from;
        // Justified lines are also set a little tight when that saves a word.
        const words = spaceCount(carry.slice(0, breakPoint(carry, tracking, room) || carry.length));
        const slack = align === 'justify' ? words * 0.03 * carry[0].em : 0;
        if (measure(carry, tracking).width <= room + slack + 0.75) { out.push({ atoms: carry, ends: true }); break; }
        const cut = breakPoint(carry, tracking, room + slack);
        if (cut <= 0) {
          // One word wider than the space: it has to be narrowed.
          const word = carry.findIndex((a, i) => i > 0 && isSpace(a));
          const to = word < 0 ? carry.length : word;
          out.push({ atoms: squeezeAtoms(carry.slice(0, to), tracking, room), ends: to === carry.length });
          carry = trimStart(carry.slice(to));
          continue;
        }
        out.push({ atoms: carry.slice(0, cut), ends: false });
        carry = trimStart(carry.slice(cut));
      }
    }
    return out;
  };
  const baselineOf = (n: number, scale: number) => (scale === 1 && n < lines.length ? lines[n].baseline : first.baseline - pitch * scale * n);
  const allowed = (count: number, scale: number) => {
    if (count > (options.maxLines ?? Infinity)) return false;
    const lowest = lines[lines.length - 1].baseline;
    for (let n = 1; n < count; n++) {
      if (baselineOf(n, scale) >= lowest - 0.5) continue;
      if (!roomBelow({ ...block, pitch: pitch * scale }, lines.length, baselineOf(n - 1, scale), ctx)) return false;
    }
    return true;
  };
  let scale = 1;
  let set = flow(1);
  const naturalLines = set.length;
  while (!allowed(set.length, scale) && scale - 0.02 >= (options.minScale ?? 1)) {
    scale = Math.round((scale - 0.02) * 100) / 100;
    set = flow(scale);
  }
  if (!allowed(set.length, scale)) {
    let fit = options.maxLines ?? naturalLines;
    while (fit > 1 && !allowed(fit, 1)) fit--;
    const width = parts.reduce((n, p) => n + measure(p, tracking).width, 0);
    return { bytes: null, lines: naturalLines, letters: Math.floor(plain.length * Math.min(1, (fit * (block.right - hang) * 0.95) / width)) };
  }

  const placed: Atom[] = [];
  if (marker.length > 0) {
    const m = measure(marker, 0);
    marker.forEach((a, i) => placed.push({ ...a, x: first.x + m.x[i], y: first.baseline }));
  }
  set.forEach(({ atoms, ends }, n) => {
    const from = n === 0 ? firstLeft : hang;
    const full = !ends || measure(atoms, tracking).width > block.right - from;
    place(atoms, placed, block, from, baselineOf(n, scale), tracking, align === 'justify' && full);
  });
  lines.forEach((l, i) => adjustDecorations(instructions, l, drawn[i], placed, ctx));
  settleActualText(instructions, old, placed);
  const bytes = emit(contentBytes, instructions, { placed, changed: lines, wrapped: true }, ctx);
  return bytes && { bytes, missing: ctx.missing, lines: set.length, scale };
}

/** Line extents without the invisible spaces many PDFs leave at line ends. */
function trimEdges(line: TextLine): TextLine {
  const inked = line.runs.flatMap(r => r.glyphs).filter(g => !g.virtual && (g.unicode === '' || g.unicode.trim() !== ''));
  if (inked.length === 0) return line;
  const x = Math.min(...inked.map(g => g.tRm.e));
  const rightEdge = Math.max(...inked.map(g => g.tRm.e + glyphAdvance(g)));
  return { ...line, x, rightEdge, width: rightEdge - x };
}

interface Ctx {
  page: PDFPageInfo;
  objects: Map<string, PDFObject>;
  pageGlyphs: PageGlyph[];
  bySeq: Map<number, PageGlyph>;
  lines: TextLine[];
  paths: PathItem[];
  images: ImageItem[];
  fonts: Map<string, FontData | null>;
  missing: number[];
  words?: Set<string>;
  pageRight: number;
  pageLeft: number;
}

function fontOf(ctx: Ctx, name: string): FontData | null {
  const cached = ctx.fonts.get(name);
  if (cached !== undefined) return cached;
  const dictRef = ctx.page.resources.get('Font');
  const dict = dictRef ? resolveRef(dictRef, ctx.objects) : null;
  const ref = dict instanceof PDFDict ? dict.get(name) : undefined;
  const obj = ref ? resolveRef(ref, ctx.objects) : null;
  const font = obj instanceof PDFDict ? loadFont(name, obj, ctx.objects) : null;
  ctx.fonts.set(name, font);
  return font;
}

/** The line's glyphs as atoms, or null if its text does not map 1:1 to glyphs. */
function atomsOf(line: TextLine, ctx: Ctx): Atom[] | null {
  const out: Atom[] = [];
  for (const run of line.runs) {
    if (run.text !== run.glyphs.map(g => g.unicode).join('')) return null;
    for (const g of run.glyphs) {
      if (g.actualText || glyphEm(g) < 0.1) return null;
      if (Math.abs(g.tRm.b) > 1e-3 * Math.abs(g.tRm.a) || g.tRm.a <= 0) return null;
      if (g.virtual) {
        const prev = out[out.length - 1];
        if (!prev) return null;
        out.push({ ...prev, text: ' ', hex: null, w: g.textSpaceWidth, x: g.tRm.e, src: undefined });
        continue;
      }
      const src = ctx.bySeq.get(g.seq!);
      if (!src) return null;
      out.push(atomFromGlyph(src, ctx));
    }
  }
  return out;
}

function atomFromGlyph(src: PageGlyph, ctx: Ctx): Atom {
  const { g, run } = src;
  const wide = fontOf(ctx, run.fontName)?.isComposite ?? false;
  return {
    text: g.unicode,
    hex: g.charCode.toString(16).padStart(wide ? 4 : 2, '0'),
    w: g.textSpaceWidth,
    adv: g.textSpaceWidth,
    em: glyphEm(g),
    font: run.fontName,
    op: g.op!,
    src,
    x: g.tRm.e,
    y: g.tRm.f,
  };
}

const lastSeq = (a: Atom) => a.parts?.[a.parts.length - 1].seq ?? a.src?.g.seq;

/**
 * A line of joined script as letter clusters. Producers tag each cluster with
 * its text (/ActualText); the first glyph carries it and the rest are blank.
 */
function clusterAtoms(line: TextLine, ctx: Ctx): Atom[] | null {
  const out: Atom[] = [];
  for (const g of line.runs.flatMap(r => r.glyphs)) {
    if (glyphEm(g) < 0.1 || Math.abs(g.tRm.b) > 1e-3 * Math.abs(g.tRm.a) || g.tRm.a <= 0) return null;
    const prev = out[out.length - 1];
    if (g.virtual) {
      if (!prev) return null;
      out.push({ ...prev, text: ' ', hex: null, w: g.textSpaceWidth, x: g.tRm.e, src: undefined, parts: undefined });
      continue;
    }
    const src = ctx.bySeq.get(g.seq!);
    if (!src) return null;
    const a = atomFromGlyph(src, ctx);
    const part = { hex: a.hex!, dx: 0, dy: 0, w: a.w, font: a.font, op: a.op, seq: g.seq };
    if (a.text === '' && prev?.src) {
      prev.parts ??= [{ hex: prev.hex!, dx: 0, dy: 0, w: prev.w, font: prev.font, op: prev.op, seq: prev.src.g.seq }];
      prev.parts.push({ ...part, dx: a.x - prev.x, dy: a.y - prev.y });
      prev.w = Math.max(prev.w, (a.x - prev.x) / prev.em + a.w);
    } else out.push(a);
  }
  return out;
}

// ─── Typing ─────────────────────────────────────────────────────────────────

/** The edited line: surviving glyphs plus newly encoded characters. */
function applyTyping(old: Atom[], newText: string, line: TextLine, ctx: Ctx): Atom[] {
  // One entry per character; a ligature glyph contributes several.
  const oldChars: string[] = [];
  const owner: number[] = [];
  old.forEach((a, i) => {
    for (const ch of a.text) {
      oldChars.push(ch);
      owner.push(i);
    }
  });
  const nextChars = Array.from(newText);
  const keep = diffKeep(oldChars, nextChars);

  // A ligature survives only if all of its characters do, in order.
  const whole = old.map(() => true);
  const at = new Map<number, number>();
  keep.forEach((o, i) => { if (o >= 0) at.set(o, i); });
  for (let c = 0; c < oldChars.length; c++) {
    if (!at.has(c)) whole[owner[c]] = false;
    else if (c > 0 && owner[c - 1] === owner[c] && at.get(c) !== (at.get(c - 1) ?? -9) + 1) whole[owner[c]] = false;
  }

  const out: Atom[] = [];
  let lastOld = -1; // last old character index passed
  let pending = '';
  let pendingStyle: Atom | null = null;
  const flush = () => {
    if (pending && pendingStyle) out.push(...typedAtoms(pending, pendingStyle, line, ctx));
    pending = '';
    pendingStyle = null;
  };
  for (let i = 0; i < nextChars.length; i++) {
    const o = keep[i];
    if (o >= 0 && whole[owner[o]]) {
      flush();
      if (o === 0 || owner[o - 1] !== owner[o]) out.push({ ...old[owner[o]] });
      lastOld = o;
      continue;
    }
    if (!pendingStyle) {
      // Replacing text keeps the style of what it replaces; a plain insertion
      // continues the text on its left.
      let nextKept = oldChars.length;
      for (let k = i; k < nextChars.length; k++) {
        if (keep[k] >= 0 && whole[owner[keep[k]]]) { nextKept = keep[k]; break; }
      }
      const replaced = old.slice(owner[lastOld + 1] ?? old.length, owner[nextKept] ?? old.length)
        .find(a => !isSpace(a));
      const left = lastOld >= 0 ? old[owner[lastOld]] : null;
      const leftLetter = lastOld >= 0 ? [...old].slice(0, owner[lastOld] + 1).reverse().find(a => !isSpace(a)) : null;
      pendingStyle = replaced ?? leftLetter ?? left ?? old.find(a => !isSpace(a)) ?? old[0];
      // Typing after a bullet continues the item's text, not the bullet's font.
      if (pendingStyle && isMarker(pendingStyle)) {
        pendingStyle = old.find((a, k) => k > old.indexOf(pendingStyle!) && !isSpace(a) && !isMarker(a)) ?? pendingStyle;
      }
    }
    pending += nextChars[i];
  }
  flush();
  return out;
}

/** The edited line word by word: unchanged words keep their glyphs, others are shaped anew. */
function applyWords(old: Atom[], newText: string, line: TextLine, ctx: Ctx): Atom[] | null {
  const groups: Atom[][] = [];
  old.forEach((a, i) => {
    if (i > 0 && isSpace(a) === isSpace(old[i - 1])) groups[groups.length - 1].push(a);
    else groups.push([a]);
  });
  const split = (t: string) => t.match(/\s+|\S+/g) ?? [];
  const before = split(line.text);
  const after = split(newText);
  // The glyphs' own text can be scrambled; the line's text is the repaired one.
  const aligned = before.length === groups.length
    && before.every((t, i) => /\s/.test(t[0]) === isSpace(groups[i][0]));
  const keep = aligned ? diffKeep(before, after) : new Int32Array(after.length).fill(-1);

  const letters = old.filter(a => !isSpace(a));
  if (letters.length === 0) return null;
  const out: Atom[] = [];
  let at = 0; // next old group
  for (let i = 0; i < after.length; i++) {
    if (keep[i] >= 0) {
      out.push(...groups[keep[i]].map(a => ({ ...a })));
      at = keep[i] + 1;
      continue;
    }
    const replaced = aligned ? groups[at] : undefined;
    const style = (replaced && !isSpace(replaced[0]) ? replaced[0] : undefined)
      ?? [...out].reverse().find(a => !isSpace(a)) ?? letters[0];
    const plain: Atom = { ...style, parts: undefined, src: undefined, actual: undefined };
    if (!hasComplexScriptText(after[i])) {
      out.push(...typedAtoms(after[i], plain, line, ctx));
      continue;
    }
    const word = shapeWord(after[i], plain, ctx);
    if (!word) return null;
    out.push(word);
  }
  return out;
}

function shapeWord(
  text: string, style: Atom, ctx: Ctx, flags = resolveRunStyleFlags(style.font, fontOf(ctx, style.font) ?? undefined),
): Atom | null {
  if (!DEVANAGARI.test(text)) return null;
  const shaped = shapeWithFallback(ctx.page, ctx.objects, flags, text);
  if (!shaped || shaped.glyphs.length === 0) return null;
  const parts = shaped.glyphs.map(g => ({
    hex: g.gid.toString(16).padStart(4, '0'),
    dx: g.dx * style.em,
    dy: g.dy * style.em,
    w: g.advance,
    font: shaped.name,
    op: style.op,
  }));
  return {
    ...style, adv: undefined, text, actual: text, font: shaped.name, hex: parts[0].hex, parts,
    w: shaped.glyphs.reduce((sum, g) => sum + g.advance, 0),
  };
}

const isMarker = (a: Atom) => /^[\u2022\u2023\u25aa\u25ab\u25cf\u25cb\u25e6\u25a0\u25a1\u2756\u27a2\u2713\uf000-\uf0ff]$/.test(a.text);

function typedAtoms(text: string, style: Atom, line: TextLine, ctx: Ctx): Atom[] {
  const font = fontOf(ctx, style.font);
  const spaceW = lineSpace(line);
  return Array.from(text).map((ch): Atom => {
    const base: Atom = { ...style, text: ch, src: undefined, hex: null, w: 0, adv: undefined };
    if (ch === '\t' || ch === ' ' || ch === '\u00a0') {
      const enc = encodeOne(' ', font, ctx, style.font);
      return enc
        ? { ...base, text: ' ', hex: enc.hex, w: spaceW ?? enc.w, adv: enc.w }
        : { ...base, text: ' ', hex: null, w: spaceW ?? 0.25 };
    }
    const own = encodeOne(ch, font, ctx, style.font);
    if (own) return { ...base, hex: own.hex, w: own.w };
    // The same family may be on the page in a fuller subset.
    const family = familyOf(font);
    const flags = resolveRunStyleFlags(style.font, font ?? undefined);
    for (const name of new Set(ctx.pageGlyphs.map(p => p.run.fontName))) {
      const other = fontOf(ctx, name);
      if (name === style.font || !other || familyOf(other) !== family) continue;
      const otherFlags = resolveRunStyleFlags(name, other);
      if (otherFlags.bold !== flags.bold || otherFlags.italic !== flags.italic) continue;
      const enc = encodeOne(ch, other, ctx, name);
      if (enc) return { ...base, font: name, hex: enc.hex, w: enc.w };
    }
    const embedded = ensureEmbeddedFallback(ctx.page, ctx.objects, font, flags, ch);
    if (embedded) return { ...base, font: embedded.name, hex: embedded.hex, w: embedded.width };
    const name = ensureFallbackFont(ctx.page, ctx.objects, flags);
    ctx.fonts.delete(name);
    const code = winAnsiCode(ch);
    if (code === null) ctx.missing.push(ch.codePointAt(0)!);
    const byte = code ?? 0x3f;
    return {
      ...base,
      font: name,
      hex: byte.toString(16).padStart(2, '0'),
      w: (fontOf(ctx, name)?.widths.get(byte) ?? 556) / 1000,
    };
  });
}

const familyOf = (f: FontData | null) =>
  (f?.baseFont ?? '').replace(/^.*\+/, '').replace(/[-,].*$/, '').replace(/(PS)?MT$/i, '').toLowerCase();

const CP1252: Record<string, number> = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89,
  'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95,
  '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
};

function winAnsiCode(ch: string): number | null {
  const cp = ch.codePointAt(0)!;
  if ((cp >= 0x20 && cp < 0x7f) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  return CP1252[ch] ?? null;
}

function encodeOne(ch: string, font: FontData | null, ctx: Ctx, name: string): { hex: string; w: number } | null {
  // A glyph the page already draws in this font is proof enough.
  const seen = ctx.pageGlyphs.find(p => p.run.fontName === name && p.g.unicode === ch);
  if (seen) {
    return {
      hex: seen.g.charCode.toString(16).padStart(font?.isComposite ? 4 : 2, '0'),
      w: seen.g.textSpaceWidth,
    };
  }
  if (!font) return null;
  // A ligature or accent pair is one code or none; it can't be written as its letters here.
  if (Array.from(ch).length > 1) return null;
  const enc = encodeTextForFont(ch, font);
  if (isEncodingLossy(ch, enc, font)) return null;
  const bytes = (enc.pdfString as PDFHexString | PDFString).toBytes();
  const code = font.isComposite ? (bytes[0] << 8) | bytes[1] : bytes[0];
  const width = font.widths.get(code);
  if (!drawsCode(font, code, ch)) return null;
  // Subsets list unused codes with a zero or absent width: nothing would be drawn.
  if (font.fontBytes && !width && !font.isComposite) return null;
  if (font.fontBytes && !font.isComposite && font.toUnicode.size > 0 && !font.toUnicode.has(code)) return null;
  return {
    hex: code.toString(16).padStart(font.isComposite ? 4 : 2, '0'),
    w: (width ?? font.defaultWidth) / 1000,
  };
}

// ─── Layout ─────────────────────────────────────────────────────────────────

/** Typical word gap of a line in ems (median), or null if it has none. */
function lineSpace(line: TextLine): number | null {
  const gaps: number[] = [];
  const glyphs = line.runs.flatMap(r => r.glyphs);
  for (let i = 1; i + 1 < glyphs.length; i++) {
    if (glyphs[i].unicode !== ' ' || glyphs[i + 1].unicode === ' ' || glyphs[i - 1].unicode === ' ') continue;
    const em = glyphEm(glyphs[i]);
    const gap = (glyphs[i + 1].tRm.e - glyphs[i].tRm.e) / em;
    if (gap > 0.05 && gap < 1.2) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  return gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : null;
}

type Align = 'left' | 'right' | 'center' | 'justify';

interface Block {
  /** The edited line first, then the lines its text can wrap onto. */
  lines: TextLine[];
  align: Align;
  left: number;
  right: number;
  /** Distance between baselines when a line must be added. */
  pitch: number;
  /** Left edge for an added line. */
  wrapLeft: number;
}

interface Layout {
  placed: Atom[];
  changed: TextLine[];
  wrapped: boolean;
}

/** x offsets of each atom from the first, with kerning and tracking kept. */
function measure(atoms: Atom[], tracking: number): { x: number[]; width: number } {
  const x: number[] = [];
  let pen = 0;
  for (let i = 0; i < atoms.length; i++) {
    x.push(pen);
    const a = atoms[i];
    const b = atoms[i + 1];
    const k = a.squeeze ?? 1;
    const follows = a.src && b?.src && b.src.g.seq === lastSeq(a)! + 1
      && Math.abs(a.src.g.tRm.f - b.src.g.tRm.f) < a.em * 0.5;
    if (follows) {
      const gap = (b.src!.g.tRm.e - a.src!.g.tRm.e) * (a.scale ?? 1);
      if (gap >= 0 && gap < a.em * (a.w + 1.2)) {
        pen += gap * k;
        continue;
      }
    }
    pen += (a.w * a.em + (b ? tracking * a.em : 0)) * k;
  }
  const last = atoms[atoms.length - 1];
  return { x, width: last ? x[x.length - 1] + last.w * last.em * (last.squeeze ?? 1) : 0 };
}

/** Extra space the line adds after every letter, in ems. */
function trackingOf(atoms: Atom[]): number {
  const extra: number[] = [];
  for (let i = 0; i + 1 < atoms.length; i++) {
    const a = atoms[i];
    const b = atoms[i + 1];
    if (!a.src || !b.src || isSpace(a) || isSpace(b)) continue;
    extra.push((b.x - a.x) / a.em - a.w);
  }
  if (extra.length < 2) return 0;
  extra.sort((p, q) => p - q);
  const mid = extra[Math.floor(extra.length / 2)];
  return Math.abs(mid) > 0.012 && mid < 0.6 ? mid : 0;
}

function layoutEdit(line: TextLine, oldAtoms: Atom[], edited: Atom[], ctx: Ctx): Layout {
  const block = blockFor(line, ctx);
  const tracking = trackingOf(oldAtoms);
  const placed: Atom[] = [];
  const changed: TextLine[] = [];
  // Justified lines carry stretched spaces: start again from natural ones.
  const relax = (atoms: Atom[]) => (block.align !== 'justify' ? atoms : atoms.map(a => (
    isSpace(a) && a.src ? { ...a, src: undefined, w: naturalSpace(a, ctx) } : isSpace(a) && !a.hex && a.w < 1.2 ? { ...a, w: 0.25 } : a
  )));
  let carry = relax(edited);
  let wrapped = false;

  for (let n = 0; ; n++) {
    const target = block.lines[n];
    const isEdited = n === 0;
    if (!isEdited && target) {
      const own = atomsOf(target, ctx) ?? clusterAtoms(target, ctx);
      // A line that can't be re-set can't take words from above: squeeze instead.
      if (!own) {
        placed.push(...squeezeInto(carry, placed, block, tracking));
        break;
      }
      const above = trimEnd(carry);
      carry = joinLines(above, relax(trimStart(own)), a => relax([spaceLike(a, target, ctx)])[0], ctx);
    }
    const baseline = target?.baseline ?? block.lines[block.lines.length - 1].baseline - block.pitch * (n - block.lines.length + 1);
    const left = target ? target.x : block.wrapLeft;
    if (target) changed.push(target);

    const lineTracking = isEdited ? tracking : trackingOf(carry.filter(a => a.src));
    const hasMore = n + 1 < block.lines.length;
    const room = block.right - (block.align === 'right' || block.align === 'center' ? block.left : left);
    const natural = measure(trimEnd(carry), lineTracking);
    const slack = block.align === 'justify' ? spaceCount(carry) * 0.07 * (carry[0]?.em ?? 0) : 0;

    if (carry.length === 0) break;
    if (natural.width <= room + slack + 0.75) {
      // Fits. A justified line keeps its right edge unless it ends a paragraph.
      const wasFull = target ? Math.abs(target.rightEdge - block.right) < Math.max(1.5, target.fontSize * 0.12) : false;
      place(carry, placed, block, left, baseline, lineTracking, block.align === 'justify' && wasFull);
      break;
    }
    // Too long: keep what fits here, carry the rest down.
    const cut = breakPoint(carry, lineTracking, room + slack);
    const canAdd = hasMore || roomBelow(block, n, baseline, ctx);
    if (cut <= 0 || !canAdd || n > 60) {
      const fit = squeezeAtoms(carry, lineTracking, room);
      place(fit, placed, block, left, baseline, lineTracking, false);
      break;
    }
    place(carry.slice(0, cut), placed, block, left, baseline, lineTracking, block.align === 'justify');
    carry = trimStart(carry.slice(cut));
    wrapped = true;
  }
  return { placed, changed: changed.length > 0 ? changed : [line], wrapped };
}

const trimEnd = (a: Atom[]) => {
  let n = a.length;
  while (n > 0 && isSpace(a[n - 1])) n--;
  return a.slice(0, n);
};
const trimStart = (a: Atom[]) => {
  let n = 0;
  while (n < a.length && isSpace(a[n])) n++;
  return a.slice(n);
};
const spaceCount = (a: Atom[]) => trimEnd(a).filter(isSpace).length;

function spaceLike(near: Atom, line: TextLine, ctx: Ctx): Atom {
  const enc = encodeOne(' ', fontOf(ctx, near.font), ctx, near.font);
  return { ...near, text: ' ', src: undefined, hex: enc?.hex ?? null, adv: enc?.w, w: enc?.w ?? Math.min(lineSpace(line) ?? 0.25, 0.3) };
}

/**
 * Two lines as one. A hyphen that only marks where a word was split goes; one
 * that belongs there ("trace-based") stays, with no gap after it.
 */
function joinLines(above: Atom[], below: Atom[], space: (near: Atom) => Atom, ctx: Ctx): Atom[] {
  const last = above[above.length - 1];
  if (!last || below.length === 0) return [...above, ...below];
  const before = above[above.length - 2];
  if (!/^[-\u00ad\u2010]$/.test(last.text) || !before || isSpace(before)) return [...above, space(last), ...below];
  const text = (atoms: Atom[]) => atoms.map(a => a.text).join('').normalize('NFKC');
  const head = /(?:^|[^\p{L}])(\p{L}*\p{Ll})$/u.exec(text(above.slice(-40, -1)))?.[1];
  const tail = /^(\p{Ll}+)/u.exec(text(below.slice(0, 40)))?.[1];
  if (!head || !tail) return [...above, ...below];
  const known = wordsOn(ctx);
  const [a, b] = [head.toLowerCase(), tail];
  const compound = last.text !== '\u00ad' && (known.has(`${a}-${b}`) || (!known.has(a + b) && a.length > 2 && b.length > 2 && known.has(a) && known.has(b)));
  return [...(compound ? above : above.slice(0, -1)), ...below];
}

/** Every word on the page as it is written within a line. */
function wordsOn(ctx: Ctx): Set<string> {
  return ctx.words ??= new Set(ctx.lines.flatMap(l => {
    // The piece before a hyphen at a line's end and the one after it are not words.
    const found = l.text.normalize('NFKC').toLowerCase().trim().match(/\p{L}+(?:-\p{L}+)*-?/gu) ?? [];
    return found.filter(w => !w.endsWith('-')).flatMap(w => [w, ...w.split('-')]);
  }));
}

/** A space's own width, or the gap it stands for when that is a tab stop. */
function naturalSpace(a: Atom, ctx: Ctx): number {
  const next = ctx.bySeq.get(lastSeq(a)! + 1);
  const gap = next && next.g.tRm.f === a.src!.g.tRm.f ? (next.g.tRm.e - a.src!.g.tRm.e) / a.em : 0;
  return gap > 1.4 ? gap : a.w;
}

/** Number of atoms (whole words) that fit in `room`; 0 if not even one word does. */
function breakPoint(atoms: Atom[], tracking: number, room: number): number {
  const m = measure(atoms, tracking);
  let best = 0;
  for (let i = 1; i < atoms.length; i++) {
    if (!isSpace(atoms[i]) || isSpace(atoms[i - 1])) continue;
    const end = m.x[i - 1] + atoms[i - 1].w * atoms[i - 1].em;
    if (end > room + 0.75) break;
    best = i;
  }
  return best;
}

/** Condense a line that has nowhere to wrap, normally to 80%, further only
 * when the text would otherwise run over its neighbour. */
function squeezeAtoms(atoms: Atom[], tracking: number, room: number): Atom[] {
  const width = measure(trimEnd(atoms), tracking).width;
  const k = Math.max(0.5, Math.min(1, room / Math.max(width, 1)));
  return k > 0.999 ? atoms : atoms.map(a => ({ ...a, squeeze: k }));
}

function squeezeInto(atoms: Atom[], placed: Atom[], block: Block, tracking: number): Atom[] {
  const y = placed.length > 0 ? placed[placed.length - 1].y : block.lines[0].baseline;
  const onLine = placed.filter(a => Math.abs(a.y - y) < 0.01);
  const all = [...onLine, ...atoms];
  const fit = squeezeAtoms(all, tracking, block.right - block.lines[0].x);
  const m = measure(fit, tracking);
  placed.splice(placed.length - onLine.length, onLine.length);
  return fit.map((a, i) => ({ ...a, x: block.lines[0].x + m.x[i], y }));
}

function place(
  atoms: Atom[], out: Atom[], block: Block, left: number, baseline: number, tracking: number, stretch: boolean,
): void {
  const m = measure(atoms, tracking);
  const width = measure(trimEnd(atoms), tracking).width;
  let x0 = left;
  if (block.align === 'right') x0 = block.right - width;
  else if (block.align === 'center') x0 = (block.left + block.right) / 2 - width / 2;
  let perSpace = 0;
  const spaces = spaceCount(atoms);
  if (stretch && spaces > 0) {
    const extra = (block.right - left - width) / spaces;
    const em = atoms[0].em;
    // A short remainder is left ragged instead of being torn apart.
    if (extra < em * 0.9 && extra > -em * 0.16) perSpace = extra;
  }
  let shift = 0;
  const end = trimEnd(atoms).length;
  atoms.forEach((a, i) => {
    // Superscripts and other raised glyphs keep their offset from the baseline.
    const rise = a.src ? (a.src.g.tRm.f - nearestBaseline(a.src, block)) * (a.scale ?? 1) : 0;
    out.push({ ...a, x: x0 + m.x[i] + shift, y: baseline + rise });
    if (isSpace(a) && i < end) shift += perSpace;
  });
}

function nearestBaseline(src: PageGlyph, block: Block): number {
  let best = src.g.tRm.f;
  let dist = src.g.fontSize * 0.6;
  for (const l of block.lines) {
    const d = Math.abs(l.baseline - src.g.tRm.f);
    if (d < dist) { dist = d; best = l.baseline; }
  }
  return best;
}

// ─── Block detection ────────────────────────────────────────────────────────

const words = (l: TextLine) => l.text.trim().split(/\s+/).length;

function firstWordWidth(l: TextLine): number {
  const glyphs = l.runs.flatMap(r => r.glyphs);
  let end = 0;
  for (const g of glyphs) {
    if (g.unicode === ' ') break;
    end = g.tRm.e + glyphAdvance(g);
  }
  return Math.max(0, end - l.x);
}

/** The paragraph below `line`, its alignment and the width it may use. */
function blockFor(line: TextLine, ctx: Ctx): Block {
  const fs = line.fontSize;
  const near = Math.max(1.2, fs * 0.12);
  const column = columnOf(line, ctx, near);
  const at = column.indexOf(line);

  // Extents of the contiguous lines set to the same margins.
  const right = Math.max(...column.map(l => l.rightEdge));
  const left = Math.min(...column.map(l => l.x));
  const isPara = column.length > 1;
  // A line runs on into the next one when the next word would not have fitted.
  const runsOn = (a: TextLine, b: TextLine) =>
    a.rightEdge + (lineSpace(a) ?? 0.25) * fs * 0.85 + firstWordWidth(b) > right - near;

  const lines = [line];
  let full = 0;
  if (isPara) {
    for (let i = at; i + 1 < column.length && runsOn(column[i], column[i + 1]); i++) lines.push(column[i + 1]);
    full = column.filter(l => Math.abs(l.rightEdge - right) < near).length;
  }
  const pitch = isPara
    ? Math.abs(column[Math.max(0, at - 1)].baseline - column[Math.max(0, at - 1) + 1].baseline)
    : fs * 1.25;

  const limits = limitsFor(line, ctx);
  if (isPara) {
    const leftVaries = column.filter(l => Math.abs(l.x - left) > near).length;
    const ragged = column.filter(l => Math.abs(l.rightEdge - right) > near).length;
    const centred = column.every(l => Math.abs((l.x + l.rightEdge) / 2 - (left + right) / 2) < near);
    if (centred && leftVaries > 0 && ragged > 0) {
      return { lines, align: 'center', left: Math.min(left, limits.left), right: Math.max(right, Math.min(limits.right, left + right - limits.left)), pitch, wrapLeft: left };
    }
    if (leftVaries >= column.length - 1 && ragged === 0) {
      return { lines, align: 'right', left: limits.left, right, pitch, wrapLeft: left };
    }
    // Justified: two or more lines share the right edge exactly, or this one
    // does and its spaces are visibly stretched.
    const last = column[column.length - 1];
    const bodyFull = column.slice(0, -1).filter(l => Math.abs(l.rightEdge - right) < near).length;
    const justified = column.length >= 3
      ? bodyFull >= Math.max(2, (column.length - 1) * 0.6)
      : full >= 1 && column[0] !== last && Math.abs(column[0].rightEdge - right) < near && line.isJustified;
    return {
      lines,
      align: justified ? 'justify' : 'left',
      left,
      // Ragged paragraphs may use a little more than their longest line.
      right: justified ? right : Math.min(Math.max(right, right + slackRight(column, right)), Math.max(right, limits.right)),
      pitch,
      wrapLeft: at + 1 < column.length ? column[at + 1].x : at > 0 ? line.x : left,
    };
  }

  const align = alignOfSingle(line, ctx, limits, near);
  return {
    lines,
    align,
    left: align === 'center' ? 2 * centerOf(line) - limits.right > limits.left ? 2 * centerOf(line) - limits.right : limits.left : limits.left,
    right: align === 'right' ? line.rightEdge
      : align === 'center' ? Math.min(limits.right, 2 * centerOf(line) - limits.left)
        : Math.max(limits.right, line.rightEdge),
    pitch,
    wrapLeft: line.x,
  };
}

const centerOf = (l: TextLine) => (l.x + l.rightEdge) / 2;

/** How far past its longest line a ragged paragraph's true margin can lie. */
function slackRight(column: TextLine[], right: number): number {
  let slack = Infinity;
  for (let i = 0; i + 1 < column.length; i++) {
    const over = column[i].rightEdge + 0.2 * column[i].fontSize + firstWordWidth(column[i + 1]) - right;
    if (over > 0) slack = Math.min(slack, over);
  }
  return Number.isFinite(slack) ? slack * 0.9 : 0;
}

/** Contiguous lines above and below that belong to the same text column. */
function columnOf(line: TextLine, ctx: Ctx, near: number): TextLine[] {
  const fs = line.fontSize;
  const out = [line];
  for (const dir of [-1, 1] as const) {
    let cur = line;
    let pitch = 0;
    for (;;) {
      const next = ctx.lines
        .filter(l => l !== cur && !out.includes(l)
          && (cur.baseline - l.baseline) * dir > fs * 0.7
          && (cur.baseline - l.baseline) * dir < fs * 2.1
          && Math.min(l.rightEdge, cur.rightEdge) - Math.max(l.x, cur.x) > 0)
        .sort((a, b) => Math.abs(cur.baseline - a.baseline) - Math.abs(cur.baseline - b.baseline))[0];
      if (!next || Math.abs(next.fontSize - fs) > fs * 0.06) break;
      const step = Math.abs(cur.baseline - next.baseline);
      if (pitch > 0 && Math.abs(step - pitch) > fs * 0.12) break;
      const upper = dir > 0 ? cur : next;
      const lower = dir > 0 ? next : cur;
      // Numbers and labels stacked in a table are not a paragraph.
      if (words(upper) < 3 || upper.width < fs * 9) break;
      if (isMarkerStart(lower)) break;
      // A line in another face (a bold title under a list item) starts something new.
      // Some programs give one face a new name on every line, so compare the faces themselves.
      const face = (name: string) => fontOf(ctx, name)?.baseFont.replace(/^[A-Z]{6}\+/, '') || name;
      const faces = new Set(upper.runs.filter(r => r.text.trim()).map(r => face(r.fontName)));
      if (!lower.runs.some(r => r.text.trim() && faces.has(face(r.fontName)))) break;
      const sameLeft = Math.abs(upper.x - lower.x) < near;
      const sameRight = Math.abs(upper.rightEdge - lower.rightEdge) < near;
      const sameCentre = Math.abs(centerOf(upper) - centerOf(lower)) < near;
      // First lines may be indented, but a list item's lines hang under its text.
      const indented = Math.abs(upper.x - lower.x) < fs * 3.2 && !hasMarkerBeside(upper, ctx);
      if (!sameLeft && !sameRight && !sameCentre && !indented) break;
      if (ruleBetween(upper, lower, ctx)) break;
      pitch = pitch || step;
      if (dir > 0) out.push(next);
      else out.unshift(next);
      cur = next;
      // An indented first line starts its paragraph; so does a list marker.
      if (dir < 0 && (isMarkerStart(next) || (!sameLeft && !sameCentre && !sameRight))) break;
    }
  }
  return trimToParagraph(out, line);
}

/** Cut the column where a line plainly ends a paragraph (its next word had room). */
function trimToParagraph(column: TextLine[], line: TextLine): TextLine[] {
  const right = Math.max(...column.map(l => l.rightEdge));
  const ends = (i: number) => {
    const a = column[i];
    const b = column[i + 1];
    return a.rightEdge + 0.36 * a.fontSize + firstWordWidth(b) < right - a.fontSize * 0.4;
  };
  const at = column.indexOf(line);
  let from = at;
  while (from > 0 && !ends(from - 1)) from--;
  let to = at;
  while (to + 1 < column.length && !ends(to)) to++;
  return column.slice(from, to + 1);
}

const isMarkerStart = (l: TextLine) =>
  /^\s*([\u2022\u2023\u25aa\u25ab\u25cf\u25cb\u25e6\u25a0\u2013\u2014\uf000-\uf0ff-]\s|\(?[0-9]{1,3}[.)]\s|\(?[a-zA-Z][.)]\s)/.test(l.text);

function hasMarkerBeside(line: TextLine, ctx: Ctx): boolean {
  return ctx.lines.some(l => l !== line && Math.abs(l.baseline - line.baseline) < line.fontSize * 0.4
    && l.rightEdge < line.x + 1 && line.x - l.rightEdge < line.fontSize * 4 && l.text.trim().length <= 4);
}

function ruleBetween(upper: TextLine, lower: TextLine, ctx: Ctx): boolean {
  return ctx.paths.some(p => {
    if (p.width < Math.min(upper.width, lower.width) * 0.5) return false;
    const thin = p.height < 2.5;
    const ys = thin ? [p.y + p.height / 2] : [p.y, p.y + p.height];
    return p.x < lower.x + 2 && p.x + p.width > lower.x + lower.width * 0.5
      && ys.some(y => y < upper.baseline - upper.fontSize * 0.3 && y > lower.baseline + lower.fontSize * 0.55);
  });
}

/** Free horizontal room around a line: neighbours, table rules, boxes, page margin. */
function limitsFor(line: TextLine, ctx: Ctx): { left: number; right: number } {
  const fs = line.fontSize;
  const top = line.baseline + fs * 0.7;
  const bottom = line.baseline - fs * 0.15;
  const mid = (top + bottom) / 2;
  const contentRight = Math.max(...ctx.lines.map(l => l.rightEdge));
  const contentLeft = Math.min(...ctx.lines.map(l => l.x));
  const margin = Math.max(12, Math.min(contentLeft - ctx.pageLeft, 72));
  let right = Math.max(contentRight, ctx.pageRight - margin);
  let left = contentLeft;

  for (const l of ctx.lines) {
    if (l === line || l.baseline > top + l.fontSize * 0.1 || l.baseline + l.fontSize * 0.7 < bottom) continue;
    if (l.x > line.rightEdge - 1) right = Math.min(right, l.x - fs * 0.45);
    if (l.rightEdge < line.x + 1) left = Math.max(left, l.rightEdge + fs * 0.45);
  }
  const edge = (x: number) => {
    if (x > line.rightEdge - 1) right = Math.min(right, x - Math.min(5, Math.max(1.5, fs * 0.25)));
    if (x < line.x + 1) left = Math.max(left, x + Math.min(5, Math.max(1.5, fs * 0.25)));
  };
  for (const p of ctx.paths) {
    if (p.paintType === 'none' || p.y > mid || p.y + p.height < mid) continue;
    if (p.width < 3) edge(p.x + p.width / 2);
    // Boxes and cell fills around the line: stay inside them.
    else if (p.x < line.x + 1 && p.x + p.width > line.rightEdge - 1 && p.height < fs * 40) {
      edge(p.x);
      edge(p.x + p.width);
    }
  }
  for (const i of ctx.images) {
    if (i.y > mid || i.y + i.height < mid) continue;
    if (i.x > line.rightEdge - 1) right = Math.min(right, i.x - 2);
    if (i.x + i.width < line.x + 1) left = Math.max(left, i.x + i.width + 2);
  }
  return { left: Math.min(left, line.x), right: Math.max(right, line.rightEdge) };
}

function alignOfSingle(line: TextLine, ctx: Ctx, limits: { left: number; right: number }, near: number): Align {
  const others = ctx.lines.filter(l => l !== line && Math.abs(l.width - line.width) > near);
  const lefts = others.filter(l => Math.abs(l.x - line.x) < near).length;
  const rights = others.filter(l => Math.abs(l.rightEdge - line.rightEdge) < near).length;
  const centres = others.filter(l => Math.abs(centerOf(l) - centerOf(line)) < near && Math.abs(l.x - line.x) > near).length;
  const pageCentre = (ctx.pageLeft + ctx.pageRight) / 2;
  const contentRight = Math.max(...ctx.lines.map(l => l.rightEdge));
  if (lefts > 0 && lefts >= rights && lefts >= centres) return 'left';
  const centredOnPage = Math.abs(centerOf(line) - pageCentre) < Math.max(near, 2) && line.x - ctx.pageLeft > 60;
  const centredInBox = Math.abs(centerOf(line) - (limits.left + limits.right) / 2) < near
    && line.x - limits.left > line.fontSize * 0.8;
  if (centredOnPage || (centredInBox && rights === 0) || (centres > 0 && centres >= rights)) return 'center';
  if (rights > 0 || (Math.abs(line.rightEdge - contentRight) < near && line.x - limits.left > line.fontSize * 3)) return 'right';
  return 'left';
}

/** True if a new line can be set under line `n` without touching anything. */
function roomBelow(block: Block, n: number, baseline: number, ctx: Ctx): boolean {
  if (n + 1 < block.lines.length) return true;
  const fs = block.lines[0].fontSize;
  const y = baseline - block.pitch;
  const top = y + fs * 0.75;
  const bottom = y - fs * 0.25;
  const l = block.wrapLeft;
  const r = block.right;
  if (bottom < ctx.page.mediaBox.y + 14) return false;
  const hits = (x0: number, x1: number, y0: number, y1: number) => x0 < r && x1 > l && y0 < top && y1 > bottom;
  if (ctx.lines.some(t => !block.lines.includes(t)
    && hits(t.x, t.rightEdge, t.baseline - t.fontSize * 0.2, t.baseline + t.fontSize * 0.8))) return false;
  if (ctx.images.some(i => hits(i.x, i.x + i.width, i.y, i.y + i.height)
    && !(i.y < bottom && i.y + i.height > top && i.x <= l && i.x + i.width >= r))) return false;
  const base = block.lines[0].baseline;
  return !ctx.paths.some(p => {
    if (p.paintType === 'none' || !hits(p.x, p.x + p.width, p.y, p.y + p.height)) return false;
    // A background that already contains the text also contains the new line.
    const around = p.y <= bottom && p.y + p.height >= base && p.x <= l + 1 && p.x + p.width >= r - 1;
    return !around;
  });
}

// ─── Underlines and links ───────────────────────────────────────────────────

/** Move underlines, strike-throughs and link areas along with the words they mark. */
function adjustDecorations(ins: CSInstruction[], line: TextLine, old: Atom[], placed: Atom[], ctx: Ctx): void {
  const first = old.filter(a => a.src && !isSpace(a));
  if (first.length === 0) return;
  const fs = line.fontSize;
  const moved = new Map<number, Atom>();
  const glyphOf = (a: Atom) => a.src ?? a.was;
  for (const a of placed) { const g = glyphOf(a); if (g) moved.set(g.g.seq!, a); }
  const endOf = (a: Atom) => a.x + a.w * a.em;

  /** New [left, right] for a mark that spanned [x0, x1], or null to leave it. */
  const remap = (x0: number, x1: number): [number, number] | null => {
    const covered = first.filter(a => (a.x + endOf(a)) / 2 > x0 && (a.x + endOf(a)) / 2 < x1);
    if (covered.length === 0) return null;
    const a = covered[0];
    const b = covered[covered.length - 1];
    if (Math.abs(a.x - x0) > fs * 0.45 || Math.abs(endOf(b) - x1) > fs * 0.45) return null;
    const kept = covered.map(c => moved.get(c.src!.g.seq!)).filter((c): c is Atom => !!c && Math.abs(c.y - line.baseline) < fs * 0.5);
    if (kept.length === 0) return null;
    // Letters typed inside the marked words are marked too.
    const from = placed.indexOf(kept[0]);
    const to = placed.indexOf(kept[kept.length - 1]);
    let start = from;
    let end = to;
    if (glyphOf(kept[0]) !== a.src) while (start > 0 && !isSpace(placed[start - 1]) && !glyphOf(placed[start - 1])) start--;
    while (end + 1 < placed.length && !isSpace(placed[end + 1]) && !glyphOf(placed[end + 1])) end++;
    return [placed[start].x - (a.x - x0), endOf(placed[end]) + (x1 - endOf(b))];
  };

  let ctm: M = ID;
  const stack: M[] = [];
  const low = line.baseline - fs * 0.4;
  const high = line.baseline + fs * 0.45;
  for (let i = 0; i < ins.length; i++) {
    const { operator, operands } = ins[i];
    if (operator === 'q') stack.push(ctm);
    else if (operator === 'Q') ctm = stack.pop() ?? ctm;
    else if (operator === 'cm' && operands.length === 6) ctm = mul(operands.map(num) as M, ctm);
    else if (Math.abs(ctm[1]) + Math.abs(ctm[2]) < 1e-9 && ctm[0] !== 0) {
      const X = (x: number) => x * ctm[0] + ctm[4];
      const Y = (y: number) => y * ctm[3] + ctm[5];
      const back = (x: number) => (x - ctm[4]) / ctm[0];
      if (operator === 're' && operands.length === 4) {
        const [x, y, w, h] = operands.map(num);
        const cy = Y(y + h / 2);
        if (Math.abs(h * ctm[3]) > fs * 0.16 || cy < low || cy > high) continue;
        // Clip rectangles are not marks.
        if (/^W/.test(ins[i + 1]?.operator ?? '')) continue;
        const flip = w * ctm[0] < 0;
        const next = remap(Math.min(X(x), X(x + w)), Math.max(X(x), X(x + w)));
        if (!next) continue;
        const [l, r] = flip ? [next[1], next[0]] : next;
        replaceOperands(ins, i, [back(l), y, back(r) - back(l), h]);
      } else if (operator === 'm' && ins[i + 1]?.operator === 'l' && /^[sSbB]/.test(ins[i + 2]?.operator ?? '')) {
        const [x0, y0] = operands.map(num);
        const [x1, y1] = ins[i + 1].operands.map(num);
        if (Math.abs(Y(y0) - Y(y1)) > 0.2 || Y(y0) < low || Y(y0) > high) continue;
        const flip = X(x1) < X(x0);
        const next = remap(Math.min(X(x0), X(x1)), Math.max(X(x0), X(x1)));
        if (!next) continue;
        const [l, r] = flip ? [next[1], next[0]] : next;
        replaceOperands(ins, i, [back(l), y0]);
        replaceOperands(ins, i + 1, [back(r), y1]);
      }
    }
  }

  const annots = resolveMaybe(ctx.page.dict.get('Annots'), ctx.objects);
  if (!(annots instanceof PDFArray)) return;
  for (const item of annots.items) {
    const dict = resolveMaybe(item, ctx.objects);
    if (!(dict instanceof PDFDict) || dict.getName('Subtype') !== 'Link') continue;
    const rect = resolveMaybe(dict.get('Rect'), ctx.objects);
    if (!(rect instanceof PDFArray) || rect.items.length < 4) continue;
    const r = rect.items.map(num);
    const [x0, x1] = [Math.min(r[0], r[2]), Math.max(r[0], r[2])];
    const [y0, y1] = [Math.min(r[1], r[3]), Math.max(r[1], r[3])];
    if (line.baseline + fs * 0.3 < y0 || line.baseline + fs * 0.3 > y1 || y1 - y0 > fs * 2.2) continue;
    const next = remap(x0, x1);
    if (next) dict.set('Rect', new PDFArray([next[0], y0, next[1], y1].map(v => new PDFNumber(v))));
  }
}

const resolveMaybe = (o: PDFObject | undefined, objects: Map<string, PDFObject>) =>
  (o instanceof PDFRef ? resolveRef(o, objects) : o);

const touched = new WeakSet<CSInstruction>();
/** Operator name in the source bytes, for instructions replaced by another operator. */
const renamed = new WeakMap<CSInstruction, string>();
function replaceOperands(ins: CSInstruction[], i: number, values: number[]): void {
  ins[i] = { ...ins[i], operands: values.map(v => new PDFNumber(v)) };
  touched.add(ins[i]);
}

/**
 * Keep /ActualText spans truthful: drop those whose glyphs are gone, and move
 * new text that would sit inside a surviving span to just after it.
 */
function settleActualText(ins: CSInstruction[], old: Atom[], placed: Atom[]): void {
  const spanOf = new Map<number, { open: number; close: number }>();
  const stack: Array<{ open: number; close: number; actual: boolean }> = [];
  for (let i = 0; i < ins.length; i++) {
    const { operator, operands } = ins[i];
    if (operator === 'BMC' || operator === 'BDC') {
      stack.push({ open: i, close: -1, actual: operands[1] instanceof PDFDict && operands[1].has('ActualText') });
    } else if (operator === 'EMC') {
      const span = stack.pop();
      if (span) span.close = i;
    } else if (isShow(operator)) {
      const span = stack.find(s => s.actual);
      if (span) spanOf.set(i, span);
    }
  }
  if (spanOf.size === 0) return;
  const opsOf = (a: Atom) => a.parts?.map(p => p.op) ?? [a.op];
  const kept = new Set(placed.filter(a => a.src).flatMap(opsOf).map(op => spanOf.get(op)));
  for (const a of old) {
    for (const op of opsOf(a)) {
      const span = spanOf.get(op);
      if (!span || kept.has(span) || ins[span.open].operator === 'BMC') continue;
      ins[span.open] = { operator: 'BMC', operands: [ins[span.open].operands[0]], offset: ins[span.open].offset };
      renamed.set(ins[span.open], 'BDC');
      touched.add(ins[span.open]);
    }
  }
  for (const a of placed) {
    const span = a.src ? undefined : spanOf.get(a.op);
    if (!span || !kept.has(span) || span.close < 0) continue;
    a.op = span.close;
    if (a.parts) a.parts = a.parts.map(p => ({ ...p, op: span.close }));
  }
}

// ─── Emission ───────────────────────────────────────────────────────────────

const n6 = (v: number) => {
  const s = v.toFixed(6).replace(/\.?0+$/, '');
  return s === '-0' || s === '' ? '0' : s;
};
const latin1 = new TextDecoder('latin1');
const nm = (name: string) => latin1.decode(
  compileInstructions([{ operator: '', operands: [new PDFName(name)], offset: 0 }]),
).trim();

function emit(bytes: Uint8Array, ins: CSInstruction[], layout: Layout, ctx: Ctx): Uint8Array | null {
  // Every operator that drew part of a changed line is replaced, along with
  // operators that relied on where those left the pen.
  const ops = new Set<number>();
  const inChanged = new Set<number>();
  for (const l of layout.changed) {
    for (const r of l.runs) {
      for (const g of r.glyphs) {
        if (g.virtual || g.seq === undefined) continue;
        inChanged.add(g.seq);
        ops.add(g.op!);
      }
    }
  }
  const placed = layout.placed.flatMap(flatten);
  for (const a of placed) ops.add(a.op);
  let stale = false;
  for (let i = 0; i < ins.length; i++) {
    const op = ins[i].operator;
    if (op === 'BT' || op === 'ET' || op === 'Td' || op === 'TD' || op === 'Tm' || op === 'T*' || op === "'" || op === '"') stale = false;
    if (stale && isShow(op)) ops.add(i);
    if (ops.has(i)) stale = true;
  }

  // Text of other lines drawn by those operators goes back where it was.
  const atoms = [...placed];
  for (const pg of ctx.pageGlyphs) {
    if (ops.has(pg.g.op!) && !inChanged.has(pg.g.seq!)) atoms.push(atomFromGlyph(pg, ctx));
  }
  const byOp = new Map<number, Atom[]>();
  for (const a of atoms) {
    if (a.hex === null) continue;
    const list = byOp.get(a.op) ?? [];
    list.push(a);
    byOp.set(a.op, list);
  }

  const states = textStates(ins, ops);
  const replacements = new Map<number, string>();
  for (const i of ops) {
    const st = states.get(i);
    if (!st) return null;
    const own = byOp.get(i) ?? [];
    const outlined = [1, 2, 5, 6].includes(st.tr);
    const back = own.some(a => a.color) ? [...colorOpsAt(ins, i), ...(outlined ? colorOpsAt(ins, i, true) : [])] : [];
    replacements.set(i, emitOp(ins[i], st, own, ctx, latin1.decode(compileInstructions(back)).trim(), outlined));
  }
  return splice(bytes, ins, replacements);
}

/** One entry per drawn glyph; a shaped word keeps its text on the first one. */
function flatten(a: Atom): Atom[] {
  if (!a.parts) return [a];
  const size = a.scale ?? 1;
  const k = (a.squeeze ?? 1) * size;
  return a.parts.map((p, i) => ({
    ...a, parts: undefined, hex: p.hex, w: p.w, adv: p.w, font: p.font, op: p.op,
    x: a.x + p.dx * k, y: a.y + p.dy * size, actual: a.actual && i === 0 ? a.actual : undefined,
    spanEnd: a.actual !== undefined && i === a.parts!.length - 1, inSpan: a.actual !== undefined,
  }));
}

const utf16 = (s: string) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16).padStart(4, '0')).join('');

/** `color` puts the colour back that was set before. */
function emitOp(instr: CSInstruction, st: TextState, atoms: Atom[], ctx: Ctx, color: string, outlined: boolean): string {
  let out = '';
  // ' and " move to the next line before showing; " also sets the spacing.
  if (instr.operator === '"') out += `${n6(num(instr.operands[0]))} Tw ${n6(num(instr.operands[1]))} Tc T*\n`;
  else if (instr.operator === "'") out += 'T*\n';
  else if (instr.operator === 'EMC') out += 'EMC\n';
  if (atoms.length === 0) return out;

  const lin = mul([st.tlm[0], st.tlm[1], st.tlm[2], st.tlm[3], 0, 0], [st.ctm[0], st.ctm[1], st.ctm[2], st.ctm[3], 0, 0]);
  const h = st.tz / 100;
  const em = Math.hypot(lin[0], lin[1]) * st.size * h;
  const det = st.ctm[0] * st.ctm[3] - st.ctm[1] * st.ctm[2];
  if (!em || !det) return out;

  if (st.tc) out += '0 Tc ';
  if (st.tw) out += '0 Tw ';
  let font = st.font;
  let size = 1;
  let tz = st.tz;
  let paint = '';

  for (let i = 0; i < atoms.length;) {
    const a = atoms[i];
    const own = a.color?.map(n6).join(' ') ?? '';
    if (own !== paint) {
      out += own ? `${own} rg ${outlined ? `${own} RG ` : ''}` : `${color} `;
      paint = own;
    }
    const type3 = !!fontOf(ctx, a.font)?.charProcs?.size;
    // Text sized by its own operator keeps that size when it wraps elsewhere.
    const squeeze = a.squeeze ?? 1;
    const scale = a.scale ?? 1;
    const unit = em * squeeze * scale;
    let j = i;
    let body = '';
    let hex = '';
    let pen = a.x;
    const flushHex = () => { if (hex) { body += `<${hex}>`; hex = ''; } };
    for (; j < atoms.length; j++) {
      const b = atoms[j];
      if (j > i && (type3 || b.actual || (b.color?.map(n6).join(' ') ?? '') !== own || !!b.inSpan !== !!a.inSpan || b.font !== a.font || (b.scale ?? 1) !== scale || (b.squeeze ?? 1) !== squeeze || Math.abs(b.y - a.y) > 0.005
        || b.x < pen - em * 2 || b.x > pen + em * 40)) break;
      const adjust = Math.round(-((b.x - pen) / unit) * 1000 * 100) / 100;
      if (j > i && Math.abs(adjust) >= 0.02) {
        flushHex();
        body += n6(adjust);
        pen += (-adjust / 1000) * unit;
      }
      hex += b.hex;
      pen += (b.adv ?? b.w) * unit;
    }
    flushHex();
    // Text matrix that puts the origin at the page point (x, y).
    const px = a.x - st.ts * lin[2] - st.ctm[4];
    const py = a.y - st.ts * lin[3] - st.ctm[5];
    const e = (px * st.ctm[3] - py * st.ctm[2]) / det;
    const f = (py * st.ctm[0] - px * st.ctm[1]) / det;
    if (a.font !== font || scale !== size) {
      out += `${nm(a.font)} ${n6(st.size * scale)} Tf `;
      font = a.font;
      size = scale;
    }
    if (st.tz * squeeze !== tz) {
      tz = st.tz * squeeze;
      out += `${n6(tz)} Tz `;
    }
    if (a.actual) out += `/Span <</ActualText <FEFF${utf16(a.actual)}>>> BDC\n`;
    out += `${st.tlm.slice(0, 4).map(n6).join(' ')} ${n6(e)} ${n6(f)} Tm [${body}] TJ\n`;
    if (atoms[j - 1].spanEnd) out += 'EMC\n';
    i = j;
  }
  if (paint) out += `${color} `;
  if (font !== st.font || size !== 1) out += `${nm(st.font)} ${n6(st.size)} Tf `;
  if (tz !== st.tz) out += `${n6(st.tz)} Tz `;
  if (st.tc) out += `${n6(st.tc)} Tc `;
  if (st.tw) out += `${n6(st.tw)} Tw `;
  // Later Td/T* operators are relative to the line matrix: put it back.
  return `${out}${st.tlm.map(n6).join(' ')} Tm\n`;
}

/** Text state in effect when each instruction in `at` shows its text. */
function textStates(ins: CSInstruction[], at: Set<number>): Map<number, TextState> {
  const out = new Map<number, TextState>();
  let s: TextState = { ctm: ID, tlm: ID, font: '', size: 0, tc: 0, tw: 0, tz: 100, ts: 0, tl: 0, tr: 0 };
  const stack: TextState[] = [];
  const move = (x: number, y: number) => { s.tlm = mul([1, 0, 0, 1, x, y], s.tlm); };
  for (let i = 0; i < ins.length; i++) {
    const { operator, operands: o } = ins[i];
    switch (operator) {
      case 'q': stack.push({ ...s }); break;
      case 'Q': { const p = stack.pop(); if (p) s = p; break; }
      case 'cm': s.ctm = mul(o.map(num) as M, s.ctm); break;
      case 'BT': s.tlm = ID; break;
      case 'Tf': s.font = o[0] instanceof PDFName ? o[0].name : s.font; s.size = num(o[1]); break;
      case 'Tc': s.tc = num(o[0]); break;
      case 'Tw': s.tw = num(o[0]); break;
      case 'Tz': s.tz = num(o[0]); break;
      case 'Tr': s.tr = num(o[0]); break;
      case 'Ts': s.ts = num(o[0]); break;
      case 'TL': s.tl = num(o[0]); break;
      case 'Td': move(num(o[0]), num(o[1])); break;
      case 'TD': s.tl = -num(o[1]); move(num(o[0]), num(o[1])); break;
      case 'Tm': s.tlm = o.map(num) as M; break;
      case 'T*': move(0, -s.tl); break;
      case "'": move(0, -s.tl); break;
      case '"': s.tw = num(o[0]); s.tc = num(o[1]); move(0, -s.tl); break;
    }
    if (at.has(i)) out.set(i, { ...s });
  }
  return out;
}

const WS = new Set([0, 9, 10, 12, 13, 32]);

/** Replace whole instructions in the byte stream, keeping every other byte. */
function splice(bytes: Uint8Array, ins: CSInstruction[], replacements: Map<number, string>): Uint8Array {
  const end = (i: number): number => {
    if (ins[i].operator === 'BI') return -1;
    let p = ins[i].offset;
    while (p < bytes.length && WS.has(bytes[p])) p++;
    const operator = renamed.get(ins[i]) ?? ins[i].operator;
    for (let k = 0; k < operator.length; k++) {
      if (bytes[p + k] !== operator.charCodeAt(k)) return -1;
    }
    return p + operator.length;
  };
  const latin1 = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0) & 0xff);
  const text = (i: number): Uint8Array | null => {
    const r = replacements.get(i);
    if (r !== undefined) return latin1(`\n${r}`);
    return touched.has(ins[i]) ? compileInstructions([ins[i]]) : null;
  };

  const parts: Uint8Array[] = [];
  let from = 0;
  let exact = true;
  for (let i = 0; i < ins.length; i++) {
    const t = text(i);
    if (!t) continue;
    const start = i === 0 ? 0 : end(i - 1);
    const stop = end(i);
    if (start < from || stop < 0) { exact = false; break; }
    parts.push(bytes.subarray(from, start), latin1('\n'), t);
    from = stop;
  }
  if (exact) parts.push(latin1('\n'), bytes.subarray(from));
  else {
    // An inline image next to the edit hides the byte positions: rewrite it all.
    parts.length = 0;
    ins.forEach((inst, i) => parts.push(text(i) ?? compileInstructions([inst])));
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ─── Hidden OCR text ────────────────────────────────────────────────────────

/**
 * Edit a line of a scan's hidden text layer: the scan still shows the old words,
 * so cover them with the paper colour and set the new text visibly on top.
 */
function rebuildHiddenLine(
  bytes: Uint8Array, ins: CSInstruction[], line: TextLine, newText: string, ctx: Ctx, options: LineRebuildOptions,
): LineRebuildResult | null {
  const erased = emit(bytes, ins, { placed: [], changed: [line], wrapped: false }, ctx);
  if (!erased) return null;
  const flags = resolveRunStyleFlags(line.runs[0].fontName, fontOf(ctx, line.runs[0].fontName) ?? undefined);
  const size = line.fontSize;
  const style: Atom = { text: '', hex: null, w: 0, em: size, font: '', op: -1, x: 0, y: 0 };
  const serifLike = fontOf(ctx, line.runs[0].fontName);
  const atoms = Array.from(newText).map((ch): Atom => {
    const e = ensureEmbeddedFallback(ctx.page, ctx.objects, serifLike, flags, ch);
    if (e) return { ...style, text: ch, font: e.name, hex: e.hex, w: e.width };
    const name = ensureFallbackFont(ctx.page, ctx.objects, flags);
    ctx.fonts.delete(name);
    const code = winAnsiCode(ch);
    if (code === null) ctx.missing.push(ch.codePointAt(0)!);
    return { ...style, text: ch, font: name, hex: (code ?? 0x3f).toString(16).padStart(2, '0'), w: (fontOf(ctx, name)?.widths.get(code ?? 0x3f) ?? 556) / 1000 };
  });
  // Unedited words must stay as wide as they are printed on the scan.
  const room = limitsFor(line, ctx).right - line.x;
  const width = atoms.reduce((s, a) => s + a.w * a.em, 0);
  const perEm = Array.from(line.text).length > 0 ? line.width / Math.max(1, oldWidth(line.text, atoms, newText)) : size;
  const scale = Math.max(0.6, Math.min(1.25, Math.min(perEm / size, room / Math.max(width, 1))));
  const [r, g, b] = options.coverColor ?? [1, 1, 1];
  let body = `q ${n6(r)} ${n6(g)} ${n6(b)} rg ${n6(line.x - size * 0.1)} ${n6(line.baseline - size * 0.28)} ${n6(line.width + size * 0.2)} ${n6(size * 1.2)} re f\n`;
  body += `0 0 0 rg BT 1 0 0 1 ${n6(line.x)} ${n6(line.baseline)} Tm ${n6(scale * 100)} Tz\n`;
  let font = '';
  for (const a of atoms) {
    if (a.font !== font) { font = a.font; body += `${nm(font)} ${n6(size)} Tf `; }
    body += `<${a.hex}> Tj `;
  }
  body += '\nET Q\n';
  return {
    bytes: appendIsolatedContent(erased, new TextEncoder().encode(`\n${body}`)),
    missing: ctx.missing,
    wrapped: false,
  };
}

/** Width in ems of `text` when set with the metrics used for `atoms`. */
function oldWidth(text: string, atoms: Atom[], newText: string): number {
  const w = new Map(Array.from(newText).map((ch, i) => [ch, atoms[i].w]));
  return Array.from(text).reduce((s, ch) => s + (w.get(ch) ?? 0.5), 0);
}
