/** Runs the assistant's tools on the open document, with the same engine calls as the editor's own buttons. */
import type { AcroFormWidget, DocumentFlow, PDFDocumentData, TextLine } from '@/engine';
import { insertTextBox, layoutTextBox, loadTextBoxFonts, unsupportedStandardFontChars, unsupportedTextBoxChars, type TextBoxStyle } from '@/engine/editor/text-box';
import { getFallbackFace } from '@/engine/fonts/embedded-fallback';
import { shapeText } from '@/engine/fonts/shaper';
import { loadPageFonts } from '@/engine/fonts/font-parser';
import { rasterizeTextLine } from '@/lib/complexTextRaster';
import { plural } from '@/lib/format';
import { watermarkFitScale, watermarkNaturalSize } from '@/lib/watermarkFit';
import { TOOL_INPUTS, type ToolInput, type ToolName } from './request';

type Engine = typeof import('@/engine');

/** What the editor does for the assistant. */
export interface AiHost {
  engine: Engine;
  /** The open document; page changes can replace the object, so ask each time. */
  doc: () => PDFDocumentData;
  /** Write a page's turn into the page, so positions are the ones on screen. */
  upright: (page: number) => Promise<void>;
  /** Get a page ready to be changed, and remember how it was for Undo. */
  touch: (page: number) => Promise<void>;
  /** Show what a tool has changed so far. */
  changed: () => void;
  confirmDelete: (pages: number[]) => Promise<boolean>;
  pages: {
    delete: (page: number) => void;
    rotate: (page: number, degrees: number) => void;
    move: (from: number, to: number) => void;
    insertBlank: (at: number) => void;
  };
  /** The page as a JPEG, base64. */
  picture: (page: number) => Promise<string>;
}

/** `image` is a JPEG, base64. */
type ToolResult = string | { image: string };
export interface ToolReply { text: string; image?: string; failed?: boolean }

/** A problem the assistant should hear about and work around. */
class ToolProblem extends Error {}

interface SeenLine { x: number; baseline: number; text: string }

/** One conversation's view of the document: the line numbers it was given. */
export class AiTools {
  private seen = new Map<number, SeenLine[]>();
  /** Pages were deleted, moved, turned or added; the editor can't undo that. */
  pagesChanged = false;

  constructor(private host: () => AiHost) {}

  async run(name: string, raw: unknown): Promise<ToolReply> {
    if (!Object.hasOwn(TOOL_INPUTS, name)) return { text: `There is no tool called ${name}.`, failed: true };
    const schema = TOOL_INPUTS[name as ToolName];
    let parsed = schema.safeParse(raw);
    if (!parsed.success) parsed = schema.safeParse(unquoted(raw, parsed.error.issues.map(i => i.path)));
    if (!parsed.success) {
      return { text: JSON.stringify({ INVALID_INPUT: JSON.stringify(raw).slice(0, 2000), problems: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`) }), failed: true };
    }
    try {
      const said = await (this[name as ToolName] as (input: unknown) => Promise<ToolResult>).call(this, parsed.data);
      return typeof said === 'string' ? { text: said } : { text: 'The page as it looks now.', image: said.image };
    } catch (err) {
      if (!(err instanceof ToolProblem)) console.error(`[AI] ${name} failed:`, err);
      return { text: err instanceof ToolProblem ? err.message : `That didn't work: ${err instanceof Error ? err.message : 'unknown problem'}`, failed: true };
    } finally {
      if (name !== 'read_pages' && name !== 'look_at_page') this.host().changed();
    }
  }

  // ─── Reading ──────────────────────────────────────────────────────────────

  private index(page: number): number {
    const count = this.host().doc().pages.length;
    if (page > count) throw new ToolProblem(`There is no page ${page}: the document has ${plural(count, 'page')}.`);
    return page - 1;
  }

  private flow(p: number): DocumentFlow {
    const { engine, doc } = this.host();
    const page = doc().pages[p];
    return engine.buildDocumentFlow(engine.interpretPage(engine.getPageContentBytes(page, doc().objects), page, doc().objects).textRuns);
  }

  /** A page's lines and fields as text, numbered for replace_lines and style_lines. */
  async describe(pageNumber: number): Promise<string> {
    const p = this.index(pageNumber);
    await this.host().upright(p);
    const { engine, doc } = this.host();
    const box = doc().pages[p].mediaBox;
    const lines = this.flow(p).lines.filter(l => l.text.trim());
    this.seen.set(p, lines.map(l => ({ x: l.x, baseline: l.baseline, text: l.text })));
    const out = [`<page number="${pageNumber}" width="${Math.round(box.width)}" height="${Math.round(box.height)}">`];
    lines.forEach((l, i) => {
      const top = box.y + box.height - l.baseline - l.fontSize * 0.8;
      const more = i > 0 && continues(lines[i - 1], l, lines) ? `, continues line ${i}` : '';
      out.push(`${i + 1}. (${Math.round(l.x - box.x)}, ${Math.round(top)}) ${Number(l.fontSize.toFixed(1))}pt${more}: ${l.text}`);
    });
    if (!lines.length) out.push('No readable text. It may be a scan or a picture: use look_at_page.');
    const fields = engine.detectFormFieldsOnPage(doc(), p);
    if (fields.length) out.push('Form fields:', ...describeFields(engine, fields));
    out.push('</page>');
    return out.join('\n');
  }

  private async read_pages({ from, to }: ToolInput<'read_pages'>) {
    if (to < from) throw new ToolProblem('"to" must not be before "from".');
    this.index(from);
    const wanted = Math.min(to, this.host().doc().pages.length);
    let last = Math.min(from + 19, wanted);
    const out: string[] = [];
    let letters = 0;
    for (let n = from; n <= last; n++) {
      out.push(await this.describe(n));
      letters += out[out.length - 1].length;
      // Enough for one answer: the rest can be asked for next.
      if (letters > 40000) last = n;
      // Let the screen breathe between long pages.
      await new Promise(r => setTimeout(r, 0));
    }
    if (last < wanted) out.push(`Stopped after page ${last} of ${this.host().doc().pages.length}. Ask for the next pages if you need them.`);
    return out.join('\n');
  }

  private async look_at_page({ page }: ToolInput<'look_at_page'>): Promise<ToolResult> {
    return { image: await this.host().picture(this.index(page)) };
  }

  // ─── Text ─────────────────────────────────────────────────────────────────

  private seenLines(p: number, first: number, last: number): SeenLine[] {
    const seen = this.seen.get(p);
    if (!seen) throw new ToolProblem(`Read page ${p + 1} first, to get its line numbers.`);
    if (last < first || last > seen.length) throw new ToolProblem(`Page ${p + 1} has lines 1 to ${seen.length}.`);
    return seen.slice(first - 1, last);
  }

  /** The line as it is now; its text may have changed since it was read. */
  private current(flow: DocumentFlow, line: SeenLine): TextLine | null {
    const near = flow.lines.filter(l => l.text.trim() && Math.abs(l.baseline - line.baseline) < 1.5 && Math.abs(l.x - line.x) < 3);
    return near.sort((a, b) => Math.abs(a.x - line.x) - Math.abs(b.x - line.x))[0] ?? null;
  }

  private async replace_lines({ page, changes }: ToolInput<'replace_lines'>) {
    const p = this.index(page);
    const groups = changes.map(c => ({ ...c, lines: this.seenLines(p, c.first_line, c.last_line) }));
    const used = new Set<number>();
    for (const c of changes) {
      for (let n = c.first_line; n <= c.last_line; n++) {
        if (used.has(n)) throw new ToolProblem(`Line ${n} is in two changes. Nothing was changed.`);
        used.add(n);
      }
    }
    await this.host().touch(p);
    const notes: string[] = [];
    let done = 0;
    for (const g of groups) {
      const name = g.first_line === g.last_line ? `Line ${g.first_line}` : `Lines ${g.first_line} to ${g.last_line}`;
      const note = await this.rewrite(p, g.lines, g.text.replace(/\r\n?/g, '\n').trim(), g.max_lines);
      if (note.done) done++;
      if (note.text) notes.push(`${name}: ${note.text}`);
    }
    if (!done) throw new ToolProblem(notes.join('\n'));
    return [`Changed ${done} of ${plural(groups.length, 'place')} on page ${page}.`, ...notes].join('\n');
  }

  private async rewrite(p: number, seen: SeenLine[], text: string, maxLines?: number): Promise<{ done: boolean; text?: string }> {
    const { engine, doc } = this.host();
    const page = doc().pages[p];
    const flow = this.flow(p);
    const lines = seen.flatMap(s => this.current(flow, s) ?? []);
    if (!lines.length) return { done: false, text: 'not on the page any more. Read the page again.' };
    const before = engine.getPageContentBytes(page, doc().objects);
    const { objects } = doc();
    const restore = () => engine.updatePageContent(page.contentRefs, before, objects);

    if (!text) {
      await this.clear(p, seen);
      return { done: true };
    }
    if (lines.length === 1 && !text.includes('\n')) {
      const line = lines[0];
      if (line.text === text) return { done: true, text: 'already says that.' };
      const room = this.roomRight(flow, line, p);
      const missing = await this.editLine(p, line, text, flow);
      if (!missing.length) {
        // Centred and right-aligned lines start somewhere else now.
        const after = this.flow(p).lines.find(l => Math.abs(l.baseline - line.baseline) < 1.5 && l.x < line.rightEdge && l.rightEdge > line.x && flat(l.text) === flat(text));
        // Nobody watches this edit being typed, so read back what the page says now.
        if (after && after.rightEdge <= room) return { done: true };
      }
      // Too long for its place, or its font lacks the letters: set it again, smaller or in another font.
      await restore();
      // One line stays one line if slightly smaller letters are enough.
      const one = await this.paragraph(p, [line], text, restore, maxLines ?? 1);
      if (one?.done || maxLines) return one ?? { done: false, text: 'this text can\'t be set in a given number of lines.' };
      return await this.paragraph(p, [line], text, restore) ?? this.block(p, seen, [line], text, room, restore);
    }
    const set = await this.paragraph(p, lines, text, restore, maxLines);
    if (set) return set;
    if (maxLines) return { done: false, text: 'this text can\'t be set in a given number of lines.' };
    return this.block(p, seen, lines, text, Math.max(...lines.map(l => l.rightEdge)), restore);
  }

  /** How far to the right a line can grow: up to its neighbour, or the page's own margin. */
  private roomRight(flow: DocumentFlow, line: TextLine, p: number): number {
    const box = this.host().doc().pages[p].mediaBox;
    const beside = flow.lines.filter(l => l !== line && l.text.trim() && l.x >= line.rightEdge - 1
      && Math.abs(l.baseline - line.baseline) < line.fontSize * 0.8).map(l => l.x - line.fontSize * 0.5);
    const widest = Math.max(...flow.lines.map(l => l.rightEdge), box.x + box.width - Math.max(18, line.x - box.x));
    // A letter or so more than before is no reason to lay it out again.
    return Math.min(...beside, Math.max(widest, line.rightEdge + Math.max(12, line.fontSize) * 1.5), box.x + Math.max(box.width - 6, line.rightEdge - box.x + 1));
  }

  /** Edit one line in place. Returns the characters that can't be shown; the page is then unchanged. */
  private async editLine(p: number, line: TextLine, text: string, flow: DocumentFlow): Promise<string[]> {
    const { engine, doc } = this.host();
    const page = doc().pages[p];
    const { objects } = doc();
    const fonts = loadPageFonts(page.resources, objects);
    await Promise.all([...new Set(line.runs.map(r => r.fontName))].map((name) => {
      const font = fonts.get(name);
      return engine.loadFallbackFonts(font, engine.resolveRunStyleFlags(name, font), text);
    }));
    const result = engine.applyLineTextEdit(engine.getPageContentBytes(page, objects), page, objects, line, text, flow, {
      oldText: line.text,
      caretAfter: text.length,
      coverColor: line.runs.some(r => r.invisible) ? [1, 1, 1] : undefined,
    });
    const missing = unsupportedStandardFontChars(result.missingCharCodes.map(c => String.fromCodePoint(c)).join(''));
    if (missing.length) return missing;
    if (result.needsFontAugmentation) {
      engine.augmentFontsForMissingGlyphs(doc(), p, String.fromCharCode(...result.missingCharCodes.filter(c => c < 0x10000)));
    }
    await engine.updatePageContent(page.contentRefs, result.newContentBytes, objects);
    return [];
  }

  private async clear(p: number, seen: SeenLine[]) {
    for (const s of seen) {
      const flow = this.flow(p);
      const line = this.current(flow, s);
      if (line) await this.editLine(p, line, '', flow);
    }
  }

  /** Lay a paragraph out again just as it was set: font, size, indent, alignment. Null if that can't be done here. */
  private async paragraph(p: number, lines: TextLine[], text: string, restore: () => Promise<unknown>, maxLines?: number): Promise<{ done: boolean; text?: string } | null> {
    const { engine, doc } = this.host();
    const page = doc().pages[p];
    const { objects } = doc();
    const fonts = loadPageFonts(page.resources, objects);
    await Promise.all([...new Set(lines.flatMap(l => l.runs.map(r => r.fontName)))].map((name) => {
      const font = fonts.get(name);
      return engine.loadFallbackFonts(font, engine.resolveRunStyleFlags(name, font), text);
    }));
    const others = this.flow(p).lines.filter(l => l.text.trim() && !lines.some(o => Math.abs(o.baseline - l.baseline) < 1.5 && Math.abs(o.x - l.x) < 3)).map(l => flat(l.text));
    const result = engine.rebuildParagraph(engine.getPageContentBytes(page, objects), page, objects, lines, { text, maxLines, minScale: maxLines ? 0.85 : 0.7 });
    if (!result) return null;
    if (!result.bytes) {
      return {
        done: false,
        text: `not changed: that text takes ${plural(result.lines, 'line')}, and there is room for ${maxLines ? plural(maxLines, 'line') : 'fewer'}. Shorten it to about ${result.letters} letters, spaces included.`,
      };
    }
    if (result.missing.length) return null;
    await engine.updatePageContent(page.contentRefs, result.bytes, objects);
    // Nobody watches this being typed, so read back what the page says now.
    const now = this.flow(p).lines.filter(l => l.text.trim()).map(l => flat(l.text));
    const joined = flat(text).replace(/\s/g, '');
    const all = now.join('').replace(/\s/g, '');
    if (!all.includes(joined) || others.some(o => !now.includes(o))) {
      await restore();
      return null;
    }
    // Of the words, not of a larger number or bullet before them.
    const last = lines[lines.length - 1].runs;
    const size = last[last.length - 1].glyphs[0]?.fontSize || lines[0].fontSize;
    return {
      done: true,
      text: `takes ${plural(result.lines, 'line')} now${lines.length !== result.lines ? ` instead of ${lines.length}` : ''}, ${result.scale < 0.99 ? `in smaller letters to fit (${(size * result.scale).toFixed(1)} instead of ${size.toFixed(1)} points)` : 'in the same size'}.`,
    };
  }

  /** Lay a paragraph out again in the space it had, in the closest font. */
  private async block(p: number, seen: SeenLine[], lines: TextLine[], text: string, right: number, restore: () => Promise<unknown>): Promise<{ done: boolean; text?: string }> {
    const { engine, doc } = this.host();
    const page = doc().pages[p];
    const { objects } = doc();
    const flow = this.flow(p);
    const sorted = [...lines].sort((a, b) => b.baseline - a.baseline);
    const [first, last] = [sorted[0], sorted[sorted.length - 1]];
    const left = Math.min(...lines.map(l => l.x));
    const width = right - left;
    const longest = (pick: (r: TextLine['runs'][0]) => string) => {
      const n = new Map<string, number>();
      for (const r of lines.flatMap(l => l.runs)) n.set(pick(r), (n.get(pick(r)) ?? 0) + r.text.trim().length);
      return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
    };
    const fontName = longest(r => r.fontName);
    const font = loadPageFonts(page.resources, objects).get(fontName);
    const flags = engine.resolveRunStyleFlags(fontName, font);
    const rgb = longest(r => (r.fillColor ?? [0, 0, 0]).join(',')).split(',').map(Number);
    const size = first.fontSize;
    const pitch = sorted.length > 1 ? (first.baseline - last.baseline) / (sorted.length - 1) / size : 1.2;
    const same = (v: number[]) => Math.max(...v) - Math.min(...v) < 2;
    const middles = sorted.map(l => l.x + l.rightEdge);
    const align: TextBoxStyle['align'] = sorted.length < 2 || same(sorted.map(l => l.x))
      ? (sorted.length > 2 && same(sorted.slice(0, -1).map(l => l.rightEdge)) ? 'justify' : 'left')
      : same(middles) ? 'center' : same(sorted.map(l => l.rightEdge)) ? 'right' : 'left';
    const style: Partial<TextBoxStyle> = {
      fontFamily: { serif: 'Times New Roman', caladea: 'Times New Roman', mono: 'Courier New' }[engine.fallbackFamilyFor(font) as string] ?? 'Helvetica',
      fontSize: size,
      color: hex(rgb), bold: flags.bold, italic: flags.italic, align,
      lineHeight: Math.min(2.5, Math.max(1, pitch)),
    };
    const lost = await cannotWrite(text, style);
    if (lost) return { done: false, text: lost };

    // The space the lines had, and any empty space under them.
    const under = flow.lines.filter(l => l.text.trim() && !lines.includes(l) && l.baseline < last.baseline - 1 && l.x < right && l.rightEdge > left);
    const floor = under.length ? Math.max(...under.map(l => l.baseline + l.fontSize)) : page.mediaBox.y + 18;
    let layout = layoutTextBox(text, style, width);
    if (sorted.length === 1 && !text.includes('\n')) {
      // One line should stay one line if slightly smaller letters are enough.
      for (let s = size; s >= size * 0.85 && layout.lines.length > 1; s -= 0.25) {
        const one = { ...style, fontSize: s };
        const tried = layoutTextBox(text, one, width);
        if (tried.lines.length === 1) { layout = tried; style.fontSize = s; }
      }
    }
    const fits = () => {
      const drop = layout.lines[layout.lines.length - 1].baseline - layout.lines[0].baseline;
      const bottom = first.baseline - drop - style.fontSize! * 0.25;
      return bottom >= Math.min(last.baseline - size * 0.3, floor) && Math.max(...layout.lines.map(l => l.width)) <= width + 0.5;
    };
    while (!fits() && style.fontSize! > size * 0.6) {
      style.fontSize = Math.max(size * 0.6, style.fontSize! - 0.25);
      style.lineHeight = Math.max(1.05, style.lineHeight! - 0.01);
      layout = layoutTextBox(text, style, width);
    }
    if (!fits()) return { done: false, text: 'the new text is too long for its place, even in smaller letters. Shorten it.' };

    await this.clear(p, seen);
    if (seen.some(s => { const l = this.current(this.flow(p), s); return l?.text === s.text; })) {
      await restore();
      return { done: false, text: 'the old text could not be taken off the page.' };
    }
    const bytes = insertTextBox(
      engine.isolateGraphicsState(new Uint8Array(engine.getPageContentBytes(page, objects))), page, objects,
      text, style, left, first.baseline + layout.lines[0].baseline, width,
    );
    await engine.updatePageContent(page.contentRefs, bytes, objects, true, page);
    const smaller = size - style.fontSize!;
    return { done: true, text: smaller > 0.3 ? `text size went from ${size.toFixed(1)} to ${style.fontSize!.toFixed(1)} points to fit.` : undefined };
  }

  private async find_and_replace({ find, replace, match_case }: ToolInput<'find_and_replace'>) {
    const { engine, doc } = this.host();
    const count = (p: number) => {
      const page = doc().pages[p];
      return engine.findTextMatches(engine.interpretPage(engine.getPageContentBytes(page, doc().objects), page, doc().objects).textRuns, find, match_case).length;
    };
    const hits = doc().pages.map((_, p) => ({ p, n: count(p) })).filter(h => h.n);
    if (!hits.length) throw new ToolProblem(`"${find}" is not in the document.`);
    // Work everything out first: all of it or none of it.
    const changes: Array<{ p: number; bytes: Uint8Array }> = [];
    for (const { p } of hits) {
      const page = doc().pages[p];
      const result = engine.findAndReplace(engine.getPageContentBytes(page, doc().objects), page, doc().objects, find, replace, match_case);
      if (result.missingCharCodes.length) throw new ToolProblem(`The document's fonts can't show some of those letters: ${[...new Set(result.missingCharCodes)].map(c => String.fromCodePoint(c)).join(' ')}. Use replace_lines instead. Nothing was changed.`);
      changes.push({ p, bytes: result.newContentBytes });
    }
    for (const { p } of changes) await this.host().touch(p);
    for (const { p } of changes) {
      // Getting the page ready can rewrite it, so the change is made on what is there now.
      const page = doc().pages[p];
      const { newContentBytes } = engine.findAndReplace(engine.getPageContentBytes(page, doc().objects), page, doc().objects, find, replace, match_case);
      await engine.updatePageContent(page.contentRefs, newContentBytes, doc().objects);
    }
    return `Replaced ${hits.reduce((n, h) => n + h.n, 0)} on pages ${hits.map(h => h.p + 1).join(', ')}.`;
  }

  private async style_lines({ page, first_line, last_line, size, color, ...flags }: ToolInput<'style_lines'>) {
    const p = this.index(page);
    const seen = this.seenLines(p, first_line, last_line);
    const style = { ...flags, ...(size ? { fontSize: size } : {}), ...(color ? { color: rgbOf(color) } : {}) };
    if (!Object.values(style).some(v => v !== undefined)) throw new ToolProblem('Say what to change: bold, italic, underline, size or color.');
    await this.host().touch(p);
    let done = 0;
    for (const s of seen) {
      const line = this.current(this.flow(p), s);
      if (!line) continue;
      await this.host().engine.applyStyleToSelectionOnPage(this.host().doc(), p, line, 0, line.text.length, style);
      done++;
    }
    if (!done) throw new ToolProblem('Those lines are not on the page any more. Read the page again.');
    return `Changed the look of ${plural(done, 'line')}.`;
  }

  private async add_text({ pages, text, place, x: givenX, y: givenY, width: givenWidth, size, align, bold, italic, serif, color }: ToolInput<'add_text'>) {
    const { engine, doc } = this.host();
    const total = doc().pages.length;
    const list = [...new Set(pages.map(n => this.index(n)))];
    const style: Partial<TextBoxStyle> = {
      fontSize: size, align: align ?? 'left', bold: !!bold, italic: !!italic, color: color ?? '#000000', fontFamily: serif ? 'Times New Roman' : 'Helvetica',
    };
    if (!place && (givenX === undefined || givenY === undefined)) throw new ToolProblem('Say where: place, or x and y.');
    if (!place && style.align !== 'left' && !givenWidth) throw new ToolProblem('Give a width for centred or right-aligned text, with x its left edge.');
    if (place) style.align = place.endsWith('left') ? 'left' : place.endsWith('right') ? 'right' : 'center';
    const lost = await cannotWrite(text, style);
    if (lost) throw new ToolProblem(lost);
    const words = (p: number) => text.replaceAll('{page}', String(p + 1)).replaceAll('{pages}', String(total));
    const spot = (p: number) => {
      if (!place) return { x: givenX!, y: givenY!, width: givenWidth };
      const { width: w, height: h } = this.shown(p);
      const width = w - 72;
      return { x: 36, y: place.startsWith('top') ? 24 : h - 24 - layoutTextBox(words(p), style, width).height, width };
    };
    const outside = list.filter((p) => {
      const { width: w, height: h } = this.shown(p);
      const { x, y, width } = spot(p);
      const box = layoutTextBox(words(p), style, width);
      return x < 0 || y < 0 || x + box.width > w + 1 || y + box.height > h + 1;
    });
    if (outside.length) throw new ToolProblem(`That runs off page ${outside.map(p => p + 1).join(', ')}. Page ${outside[0] + 1} is ${Math.round(this.shown(outside[0]).width)} by ${Math.round(this.shown(outside[0]).height)} points. Nothing was added.`);
    for (const p of list) {
      await this.host().touch(p);
      const page = doc().pages[p];
      const { mediaBox: m } = page;
      const { x, y, width } = spot(p);
      const bytes = insertTextBox(
        engine.isolateGraphicsState(new Uint8Array(engine.getPageContentBytes(page, doc().objects))), page, doc().objects,
        words(p), style, m.x + x, m.y + m.height - y, width,
      );
      await engine.updatePageContent(page.contentRefs, bytes, doc().objects, true, page);
    }
    return `Added the text to ${plural(list.length, 'page')}.${/\{pages?\}/.test(text) ? ` Page ${list[0] + 1} says: ${words(list[0])}` : ''}`;
  }

  /** Page size the way it is shown. */
  private shown(p: number): { width: number; height: number } {
    const { mediaBox: { width, height }, rotate } = this.host().doc().pages[p];
    return rotate % 180 ? { width: height, height: width } : { width, height };
  }

  private async mark_text({ style, items, color }: ToolInput<'mark_text'>) {
    const { engine, doc } = this.host();
    const missing: string[] = [];
    let marked = 0;
    for (const item of items) {
      const where = item.page ? [this.index(item.page)] : doc().pages.map((_, i) => i);
      let found = 0;
      for (const p of where) {
        const matches = () => {
          const page = doc().pages[p];
          return engine.findTextMatches(engine.interpretPage(engine.getPageContentBytes(page, doc().objects), page, doc().objects).textRuns, item.text, false);
        };
        if (!matches().length) continue;
        await this.host().touch(p);
        for (const match of matches()) {
          const b = engine.textMatchBounds(match);
          const quad = [b.x, b.y + b.height, b.x + b.width, b.y + b.height, b.x, b.y, b.x + b.width, b.y];
          if (style === 'redact') engine.markRedaction(doc(), p, quad);
          else {
            const num = engine.getNextObjNum(doc());
            const { dict } = engine.createAnnotationDict({
              type: ({ highlight: 'Highlight', underline: 'Underline', strikeout: 'StrikeOut' } as const)[style],
              rect: b, quadPoints: quad, opacity: style === 'highlight' ? 0.4 : 1,
              color: color ? rgbOf(color) : style === 'highlight' ? [1, 0.85, 0] : [0.85, 0.1, 0.1],
            }, num);
            engine.addAnnotationToPage(doc().pages[p].dict, dict, new engine.PDFRef(num + 1, 0), doc().objects);
          }
          found++;
        }
      }
      if (!found) missing.push(item.text);
      marked += found;
    }
    const lost = missing.length ? ` Not found: ${missing.map(t => `"${t}"`).join(', ')}. Give the text exactly as it is on the page, within one line.` : '';
    if (!marked) throw new ToolProblem(`Nothing was marked.${lost}`);
    return `Marked ${plural(marked, 'place')}${style === 'redact' ? ' for removal. The text is still there until the person presses "Remove for good"' : ''}.${lost}`;
  }

  // ─── Forms ────────────────────────────────────────────────────────────────

  private async fill_form({ answers }: ToolInput<'fill_form'>) {
    const { engine, doc } = this.host();
    const names = new Set(answers.map(a => a.field));
    const all = engine.listAllFormWidgets(doc());
    if (!all.length) throw new ToolProblem('This PDF has no form fields. add_form_fields can make them from the lines and boxes on a page.');
    const locked = new Set(all.filter(f => f.readOnly).map(f => f.fieldName));
    const wrong: string[] = [];
    const data: Record<string, string> = {};
    for (const { field, value } of answers) {
      const places = all.filter(f => f.fieldName === field);
      const options = places[0] ? choicesOf(engine, places) : null;
      if (locked.has(field)) wrong.push(`"${field}" is locked`);
      else if (places[0]?.fieldType === 'Sig') wrong.push(`"${field}" is for a signature: the person signs it`);
      else if (options && value && !options.includes(value) && !/^off$/i.test(value)) wrong.push(`"${field}" takes one of: ${options.join(' | ')}`);
      else data[field] = value;
    }
    const pages = doc().pages.flatMap((_, p) => (engine.detectFormFieldsOnPage(doc(), p).length ? [p] : []));
    // Totals can be on any page with fields.
    if (Object.keys(data).some(n => all.some(f => f.fieldName === n))) for (const p of pages) await this.host().touch(p);
    const { filled, unknown } = engine.applyFormData(doc(), data);
    if (unknown.length) wrong.push(`no field called ${unknown.map(n => `"${n}"`).join(', ')}`);
    for (const f of engine.listAllFormWidgets(doc())) {
      if (names.has(f.fieldName) && typeof f.value === 'string' && !engine.fitsFormat(f.value, f.format)) {
        wrong.push(`"${f.fieldName}" expects ${f.format?.type === 'date' ? `a date like ${f.format.pattern}` : 'a number'}`);
      }
    }
    if (!filled) throw new ToolProblem(`Nothing was filled in: ${wrong.join('; ')}.`);
    return `Filled in ${plural(filled, 'field')}.${wrong.length ? ` Problems: ${wrong.join('; ')}.` : ''}`;
  }

  private async add_form_fields({ pages }: ToolInput<'add_form_fields'>) {
    const { engine, doc } = this.host();
    const made: AcroFormWidget[] = [];
    for (const n of new Set(pages)) {
      const p = this.index(n);
      if (!(await engine.findFormFields(doc(), p)).length) continue;
      await this.host().touch(p);
      engine.createFormFields(doc(), p, await engine.findFormFields(doc(), p));
      made.push(...engine.detectFormFieldsOnPage(doc(), p));
    }
    if (!made.length) throw new ToolProblem('No lines or boxes to fill in were found on those pages.');
    return `Fields on those pages now:\n${describeFields(engine, made).join('\n')}`;
  }

  // ─── Pages ────────────────────────────────────────────────────────────────

  private async add_watermark({ text, pages, opacity, color }: ToolInput<'add_watermark'>) {
    const { engine, doc } = this.host();
    const list = pages?.length ? [...new Set(pages.map(n => this.index(n)))] : doc().pages.map((_, i) => i);
    for (const p of list) await this.host().touch(p);
    const natural = watermarkNaturalSize('text', text, 100, null, 'rectangle');
    const fit = Math.min(1, ...list.map(p => watermarkFitScale(natural.width, natural.height, 45, doc().pages[p].mediaBox.width, doc().pages[p].mediaBox.height)));
    const fontSize = Math.max(8, Math.round(72 * fit));
    const rgb = rgbOf(color ?? '#888888');
    const bytes = engine.applyWatermarks(doc(), [{
      id: `ai-${Date.now()}`, type: 'text', text, opacity: (opacity ?? 25) / 100, blendMode: 'Normal', color: rgb, rotation: 45, tile: false,
      layer: 'above', fontName: 'Helvetica', fontSize, position: 'center', pageIndices: list,
      raster: engine.isWinAnsiEncodable(text) ? undefined : rasterizeTextLine(text, fontSize, rgb) ?? undefined,
    }], () => engine.getNextObjNum(doc()));
    for (const [p, b] of bytes) await engine.updatePageContent(doc().pages[p].contentRefs, b, doc().objects);
    return `Added the watermark to ${plural(list.length, 'page')}.`;
  }

  private async change_pages({ action, pages, degrees, to }: ToolInput<'change_pages'>) {
    const host = this.host();
    const total = host.doc().pages.length;
    if (action === 'insert_blank') {
      if (pages[0] > total + 1) throw new ToolProblem(`The document has ${plural(total, 'page')}.`);
      host.pages.insertBlank(pages[0] - 1);
    } else {
      const list = [...new Set(pages.map(n => this.index(n)))].sort((a, b) => a - b);
      if (action === 'delete') {
        if (list.length >= total) throw new ToolProblem('A PDF needs at least one page.');
        if (!(await host.confirmDelete(list.map(p => p + 1)))) throw new ToolProblem('The person said no. The pages are still there.');
        for (const p of list.reverse()) this.host().pages.delete(p);
      } else if (action === 'rotate') {
        if (degrees !== 90 && degrees !== 180 && degrees !== 270) throw new ToolProblem('degrees must be 90, 180 or 270.');
        for (const p of list) this.host().pages.rotate(p, degrees);
      } else {
        if (!to || list.length !== 1) throw new ToolProblem('Give one page and "to", the number it should have.');
        host.pages.move(list[0], this.index(to));
      }
    }
    this.seen.clear();
    const now = this.host().doc().pages.length;
    if ((action === 'insert_blank' && now <= total) || (action === 'delete' && now >= total)) throw new Error('the pages could not be changed.');
    this.pagesChanged = true;
    return `Done. The document has ${plural(this.host().doc().pages.length, 'page')} now.`;
  }
}

/** Some models write numbers, lists and yes or no as text ("90"): where that was refused, take what it says. */
function unquoted(raw: unknown, paths: PropertyKey[][]): unknown {
  const copy = structuredClone(raw);
  for (const path of paths) {
    let at = copy as Record<PropertyKey, unknown>;
    for (const key of path.slice(0, -1)) at = at?.[key] as Record<PropertyKey, unknown>;
    const key = path[path.length - 1];
    const value = at?.[key];
    if (typeof value !== 'string') continue;
    try {
      const said = JSON.parse(value.trim());
      if (typeof said !== 'string') at[key] = said;
    } catch { /* it really is text */ }
  }
  return copy;
}

/** The line before ran to the edge, so this one goes on with its sentence. */
function continues(before: TextLine, line: TextLine, all: TextLine[]): boolean {
  // The next point of a list.
  if (/^\s*([\u2022\u25aa\u25cf\u25cb\u25a0\u2013-]|\(?([0-9\u0966-\u096f]{1,3}|[a-zA-Z])[.)])\s/.test(line.text)) return false;
  const drop = before.baseline - line.baseline;
  if (Math.abs(before.fontSize - line.fontSize) > 0.6 || drop <= 0 || drop > line.fontSize * 2 || Math.abs(before.x - line.x) > line.fontSize * 3) return false;
  const edge = Math.max(...all.filter(l => Math.abs(l.x - line.x) < line.fontSize * 3 && Math.abs(l.fontSize - line.fontSize) < 0.6).map(l => l.rightEdge));
  // The next word would not have fitted.
  const word = line.width * (line.text.trim().split(/\s+/)[0].length / Math.max(1, line.text.trim().length));
  return before.rightEdge - before.x > line.fontSize * 15 && before.rightEdge + word + line.fontSize * 1.5 >= edge;
}

function choicesOf(engine: Engine, places: AcroFormWidget[]): string[] | null {
  const kind = engine.kindOf(places[0]);
  if (kind === 'radio') return places.map(f => f.exportValue ?? f.onState ?? '');
  if (kind === 'checkbox') return ['Yes', 'Off', ...places.flatMap(f => [f.exportValue ?? [], f.onState ?? []].flat())];
  // A dropdown that lets people type takes anything.
  if (kind === 'list' || (kind === 'dropdown' && !(places[0].choiceFlags & (1 << 18)))) return places[0].options;
  return null;
}

function describeFields(engine: Engine, fields: AcroFormWidget[]): string[] {
  const byName = new Map<string, AcroFormWidget[]>();
  for (const f of fields) if (engine.kindOf(f) !== 'button') byName.set(f.fieldName, [...byName.get(f.fieldName) ?? [], f]);
  return [...byName].map(([name, places]) => {
    const [f] = places;
    const kind = engine.kindOf(f);
    const on = places.find(w => w.value === true);
    const value = kind === 'radio' ? on?.exportValue ?? '' : kind === 'checkbox' ? (on ? 'Yes' : 'Off') : Array.isArray(f.value) ? f.value.join(', ') : String(f.value ?? '');
    const options = kind === 'checkbox' ? null : choicesOf(engine, places) ?? (kind === 'dropdown' ? f.options : null);
    return `- "${name}" (${[kind, f.required && 'must be filled in', f.readOnly && 'locked', options && `options: ${options.join(' | ')}`].filter(Boolean).join('; ')}): ${value || 'empty'}`;
  });
}

/** Load the letters a text needs; says what is wrong when some can't be shown. */
async function cannotWrite(text: string, style: Partial<TextBoxStyle>): Promise<string | null> {
  await loadTextBoxFonts(text, style);
  if (/[\u0900-\u097f]/.test(text)) {
    // Without the shaper the letters would come out one by one, not joined.
    const face = getFallbackFace('devanagari', !!style.bold, false);
    if (!face || !shapeText(face, 'क')) return 'the Hindi letters could not be loaded. The person should check their internet connection and try again.';
  }
  const lost = unsupportedTextBoxChars(text, style);
  return lost.length ? `these characters can't be written with the available fonts: ${lost.slice(0, 20).join(' ')}` : null;
}

const flat = (s: string) => s.normalize('NFC').replace(/\s+/g, '');
const hex = (rgb: number[]) => `#${rgb.slice(0, 3).map(v => Math.round(Math.min(1, Math.max(0, v || 0)) * 255).toString(16).padStart(2, '0')).join('')}`;
const rgbOf = (c: string) => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255) as [number, number, number];
