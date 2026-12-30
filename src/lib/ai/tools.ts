/** Runs the assistant's tools on the open document, with the same engine calls as the editor's own buttons. */
import type { AcroFormWidget, Annotation, DocumentFlow, ImageItem, Markup, PDFDocumentData, PDFRectangle, TextLine } from '@/engine';
import { insertTextBox, layoutTextBox, loadTextBoxFonts, unsupportedStandardFontChars, unsupportedTextBoxChars, type TextBoxStyle } from '@/engine/editor/text-box';
import { getFallbackFace } from '@/engine/fonts/embedded-fallback';
import { shapeText } from '@/engine/fonts/shaper';
import { sketch as knownSketch } from '@/engine/pen/sketches';
import { cannotWriteByHand, dividedStroke, smoothStroke, strokeBounds, unsteady, writeByHand, type Strokes } from '@/engine/pen/pen';
import { loadPageFonts } from '@/engine/fonts/font-parser';
import { rasterizeTextLine } from '@/lib/complexTextRaster';
import { plural } from '@/lib/format';
import { watermarkFitScale, watermarkNaturalSize } from '@/lib/watermarkFit';
import { blanksIn, freeArea, planPage, tidyBlocks } from './page-writer';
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
  /** Scroll to a page. */
  show: (page: number) => void;
  /** Keep a copy of a picture about to be removed. Asks first if it is most of the page; false if the person says no. */
  keepPicture: (page: number, picture: ImageItem) => Promise<boolean>;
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
export type Question = ToolInput<'ask_person'>['questions'][number];
export interface ToolReply { text: string; image?: string; failed?: boolean }

/** A problem the assistant should hear about and work around. */
class ToolProblem extends Error {}

interface SeenLine { x: number; baseline: number; text: string }

/** One conversation's view of the document: the line numbers it was given. */
export class AiTools {
  private seen = new Map<number, SeenLine[]>();
  private seenPictures = new Map<number, ImageItem[]>();
  private seenDrawings = new Map<number, Markup[]>();
  /** Pages were deleted, moved, turned or added; the editor can't undo that. */
  pagesChanged = false;

  /** Set by the chat: shows the questions, and gives an answer to each, what the person wrote instead, or null if they stopped. */
  askPerson?: (intro: string, questions: Question[]) => Promise<string[] | string | null>;
  /** Details were asked for in this conversation, so a blank that is left is the person's choice. */
  private asked = false;
  private blanksRefused = false;
  /** What write_document wrote last on a page, and the page before that. */
  private written = new Map<number, { before: Uint8Array; after: Uint8Array }>();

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
      if (!['read_pages', 'look_at_page', 'go_to_page', 'ask_person'].includes(name)) this.host().changed();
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
    const content = engine.getPageContentBytes(page, doc().objects);
    const { textRuns } = engine.interpretPage(content, page, doc().objects);
    // A watermark is no line of the page, and its letters must not end up between those of others.
    const own = new Set(engine.listOwnWatermarks(content).flatMap(w => w.text?.trim() || []));
    const slanted = (r: (typeof textRuns)[number]) => Math.abs(r.textMatrix.b) > 0.01 * Math.abs(r.textMatrix.a);
    return engine.buildDocumentFlow(own.size ? textRuns.filter(r => !(own.has(r.text.trim()) && (r.fillAlpha < 1 || slanted(r)))) : textRuns);
  }

  /** A page's lines and fields as text, numbered for replace_lines and style_lines. */
  async describe(pageNumber: number): Promise<string> {
    const p = this.index(pageNumber);
    await this.host().upright(p);
    const { engine, doc } = this.host();
    const box = doc().pages[p].mediaBox;
    // Watermarks have their own tool.
    const watermarks = this.watermarks(p);
    const lines = this.flow(p).lines.filter(l => l.text.trim() && !watermarks.some(w => w.text?.trim() === l.text.trim()));
    this.seen.set(p, lines.map(l => ({ x: l.x, baseline: l.baseline, text: l.text })));
    const out = [`<page number="${pageNumber}" width="${Math.round(box.width)}" height="${Math.round(box.height)}">`];
    lines.forEach((l, i) => {
      const top = box.y + box.height - l.baseline - l.fontSize * 0.8;
      const more = i > 0 && continues(lines[i - 1], l, lines) ? `, continues line ${i}` : '';
      out.push(`${i + 1}. (${Math.round(l.x - box.x)}, ${Math.round(top)}) ${Number(l.fontSize.toFixed(1))}pt${more}: ${l.text}`);
    });
    if (!lines.length) out.push(this.occupied(p).length ? 'No readable text. It may be a scan or a picture.' : 'This page is empty: there is nothing on it yet.');
    const place = (r: PDFRectangle) => `at (${Math.round(r.x - box.x)}, ${Math.round(box.y + box.height - r.y - r.height)}), ${Math.round(r.width)} by ${Math.round(r.height)} points`;
    const pictures = this.pictures(p);
    this.seenPictures.set(p, pictures);
    if (pictures.length) {
      out.push('Pictures:');
      pictures.forEach((it, i) => {
        const shape = it.width * it.height > box.width * box.height * 0.5 ? 'covers most of the page' : it.height > it.width * 1.1 ? 'upright' : it.width > it.height * 1.1 ? 'wide' : 'square';
        const kind = guess(it, box, lines);
        out.push(`- picture ${i + 1}${kind ? `, probably a ${kind}` : ''}: ${place(it)}, ${shape}${wordsBeside(it, lines)}`);
      });
    }
    const drawings = engine.listMarkups(doc(), p);
    this.seenDrawings.set(p, drawings);
    if (drawings.length) {
      out.push('Drawings and marks:');
      drawings.forEach((d, i) => out.push(`- drawing ${i + 1}: ${hex(d.color)} ${nameOf(d)} ${place(d.box)}, line ${Number(d.lineWidth.toFixed(1))} thick`));
    }
    for (const w of new Set(watermarks.map(w => w.text?.trim() || '(a picture)'))) out.push(`Watermark: ${w}`);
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

  private async go_to_page({ page }: ToolInput<'go_to_page'>) {
    this.host().show(this.index(page));
    return `Page ${page} is on the screen now.`;
  }

  // ─── Pictures and drawings ────────────────────────────────────────────────

  private pictures(p: number): ImageItem[] {
    const { engine, doc } = this.host();
    const page = doc().pages[p];
    return engine.interpretPage(engine.getPageContentBytes(page, doc().objects), page, doc().objects).displayList
      .filter((d): d is ImageItem => d.type === 'image' && d.width > 2 && d.height > 2);
  }

  /** A picture as it is now, by the number it was read with. */
  private pictureNow(p: number, number: number): ImageItem {
    const seen = this.seenPictures.get(p);
    if (!seen) throw new ToolProblem(`Read page ${p + 1} first, to get the numbers of its pictures.`);
    const was = seen[number - 1];
    if (!was) throw new ToolProblem(seen.length ? `Page ${p + 1} has pictures 1 to ${seen.length}.` : `Page ${p + 1} has no pictures.`);
    const off = (a: ImageItem) => Math.abs(a.x - was.x) + Math.abs(a.y - was.y) + Math.abs(a.width - was.width) + Math.abs(a.height - was.height);
    const now = this.pictures(p).filter(a => a.name === was.name).sort((a, b) => off(a) - off(b))[0];
    if (!now || off(now) > 2) throw new ToolProblem(`Picture ${number} is not there any more. Read the page again.`);
    return now;
  }

  private async change_object({ page, kind, number, shows, action, x, y, width, height, color, thickness }: ToolInput<'change_object'>) {
    const { engine, doc } = this.host();
    const p = this.index(page);
    if (action === 'move' && x === undefined && y === undefined) throw new ToolProblem('Say where to move it: x, y or both.');
    if (action === 'resize' && !width && !height) throw new ToolProblem('Give the new width or height.');
    if (action === 'restyle' && (kind === 'picture' || (!color && !thickness))) throw new ToolProblem('restyle is for drawings, with a color or a thickness.');
    const drawing = kind === 'drawing' ? this.seenDrawings.get(p)?.[number - 1] : undefined;
    if (kind === 'drawing' && !drawing) throw new ToolProblem(this.seenDrawings.has(p) ? `Page ${page} has no drawing ${number}.` : `Read page ${page} first, to get the numbers of its drawings.`);
    if (kind === 'picture') {
      this.pictureNow(p, number);
      if (!shows) throw new ToolProblem('Say in "shows" what the person asked for: photo, signature, logo or other.');
      // The wrong picture must not go because of a mixed-up number.
      const kinds = this.seenPictures.get(p)!.map(it => guess(it, doc().pages[p].mediaBox, this.flow(p).lines));
      const fit = kinds.flatMap((k, i) => (k === shows ? [i + 1] : []));
      if (shows !== 'other' && kinds[number - 1] !== shows && (fit.length || kinds[number - 1])) {
        throw new ToolProblem(`Nothing was changed. Picture ${number} is ${kinds[number - 1] ? `probably a ${kinds[number - 1]}` : 'something else'}${fit.length ? `; the ${shows} is probably picture ${fit.join(' or ')}` : ''}. If you aren't sure which one is meant, ask the person.`);
      }
    }
    await this.host().touch(p);

    const { mediaBox: m, dict } = doc().pages[p];
    const item = kind === 'picture' ? this.pictureNow(p, number) : null;
    const mark = drawing ? engine.readMarkup(drawing.ref, doc().objects) : null;
    const box: PDFRectangle | undefined = item ?? mark?.box;
    if (!box) throw new ToolProblem(`Drawing ${number} is not there any more. Read the page again.`);
    if (action === 'remove') {
      if (item) {
        if (!(await this.host().keepPicture(p, item))) throw new ToolProblem('The person said no. The picture is still there.');
        const count = this.pictures(p).length;
        await engine.deleteObject(doc(), p, editable(item));
        if (this.pictures(p).length >= count) throw new ToolProblem('The picture could not be taken off the page.');
      } else engine.removeAnnotationFromPage(dict, mark!.ref, doc().objects);
      return `Removed ${kind} ${number} from page ${page}. The other numbers stay as they were.`;
    }
    const to = { ...box, x: box.x, y: box.y, width: box.width, height: box.height };
    if (action === 'move') {
      if (x !== undefined) to.x = m.x + x;
      if (y !== undefined) to.y = m.y + m.height - y - box.height;
    } else if (action === 'resize') {
      to.width = width ?? box.width * (height! / box.height);
      to.height = height ?? box.height * (width! / box.width);
      to.y = box.y + box.height - to.height;
    }
    if (to.x < m.x - 1 || to.y < m.y - 1 || to.x + to.width > m.x + m.width + 1 || to.y + to.height > m.y + m.height + 1) {
      throw new ToolProblem(`That runs off the page, which is ${Math.round(m.width)} by ${Math.round(m.height)} points. Nothing was changed.`);
    }
    if (item) {
      // Also right for pictures that are turned or mirrored.
      const { a, b, c, d, e, f } = item.ctm;
      const [sx, sy] = [to.width / box.width, to.height / box.height];
      await engine.applyObjectTransform(doc(), p, editable(item), [a * sx, b * sy, c * sx, d * sy, to.x + (e - box.x) * sx, to.y + (f - box.y) * sy]);
      const now = this.pictures(p).find(i => i.name === item.name && Math.abs(i.x - to.x) + Math.abs(i.y - to.y) + Math.abs(i.width - to.width) < 2);
      if (!now) throw new ToolProblem('The picture could not be changed.');
      this.seenPictures.get(p)![number - 1] = now;
    } else {
      const ref = engine.changeMarkup(doc(), p, mark!.ref, action === 'restyle' ? { color: color ? rgbOf(color) : undefined, lineWidth: thickness } : { box: to });
      const now = ref && engine.readMarkup(ref, doc().objects);
      if (!now) throw new ToolProblem('The drawing could not be changed.');
      this.seenDrawings.get(p)![number - 1] = now;
    }
    if (action === 'restyle') return `Changed the look of drawing ${number} on page ${page}.`;
    return `${kind === 'picture' ? 'Picture' : 'Drawing'} ${number} on page ${page} is now at (${Math.round(to.x - m.x)}, ${Math.round(m.y + m.height - to.y - to.height)}), ${Math.round(to.width)} by ${Math.round(to.height)} points.`;
  }

  private async draw_shape({ page, shape, picture, text, x, y, width, height, to_x, to_y, color, fill, thickness }: ToolInput<'draw_shape'>) {
    const { engine, doc } = this.host();
    const p = this.index(page);
    const pointed = shape === 'line' || shape === 'arrow';
    if (picture !== undefined && text !== undefined) throw new ToolProblem('Say where in one way: picture or text.');
    // The picture or the words are where it goes; a guessed spot beside that doesn't matter.
    if (picture !== undefined || text !== undefined) x = y = undefined;
    else if (x === undefined && y === undefined) throw new ToolProblem('Say where: picture, text, or x and y.');
    if (x !== undefined || y !== undefined) {
      if (x === undefined || y === undefined) throw new ToolProblem('Give both x and y.');
      if (pointed && (to_x === undefined || to_y === undefined)) throw new ToolProblem(`Give to_x and to_y, where the ${shape} ends.`);
    }
    if (x !== undefined && y !== undefined) {
      const { mediaBox: b } = doc().pages[p];
      const [w, h] = [width ?? height ?? 16, height ?? width ?? 16];
      const hit = this.flow(p).lines.filter(l => l.text.trim()).filter((l) => {
        const [left, right, top, bottom] = [l.x - b.x, l.rightEdge - b.x, b.y + b.height - l.baseline - l.fontSize * 0.8, b.y + b.height - l.baseline + l.fontSize * 0.2];
        if (shape === 'arrow') return to_x! >= left - 2 && to_x! <= right + 2 && to_y! >= top - 2 && to_y! <= bottom + 2;
        if (pointed || shape === 'tick' || shape === 'cross') return false;
        return Math.max(0, Math.min(x! + w, right) - Math.max(x!, left)) * Math.max(0, Math.min(y! + h, bottom) - Math.max(y!, top)) > (right - left) * (bottom - top) * 0.3;
      });
      // Positions are only read off a list, so a guess mostly cuts through the words.
      if (hit.length === 1) throw new ToolProblem(`Nothing was drawn: "${hit[0].text.trim().slice(0, 80)}" is there. To draw at words, give those words as text instead of x and y.`);
    }
    if (picture !== undefined) this.pictureNow(p, picture);
    const words = () => {
      const at = doc().pages[p];
      return engine.findTextMatches(engine.interpretPage(engine.getPageContentBytes(at, doc().objects), at, doc().objects).textRuns, text!, false).map(engine.textMatchBounds);
    };
    if (text !== undefined && !words().length) throw new ToolProblem(`"${text}" is not on page ${page}. Give the words exactly as they are there, within one line.`);
    await this.host().touch(p);

    const { mediaBox: m } = doc().pages[p];
    const lineWidth = thickness ?? 2;
    const ink = rgbOf(color ?? (shape === 'tick' ? '#16a34a' : '#e5282e'));
    const small = 16;
    const targets: PDFRectangle[] = picture !== undefined ? [this.pictureNow(p, picture)] : text !== undefined ? words()
      : [{ x: m.x + x!, y: m.y + m.height - y! - (height ?? width ?? small), width: width ?? height ?? small, height: height ?? width ?? small }];
    const outside = (r: PDFRectangle) => r.x < m.x - 1 || r.y < m.y - 1 || r.x + r.width > m.x + m.width + 1 || r.y + r.height > m.y + m.height + 1;
    const made = targets.map((t): Annotation => {
      if (pointed) {
        if (x !== undefined) return engine.lineAnnotation({ x1: m.x + x, y1: m.y + m.height - y!, x2: m.x + to_x!, y2: m.y + m.height - to_y!, arrow: shape === 'arrow' }, ink, lineWidth);
        const middle = t.y + t.height / 2;
        if (shape === 'line') return engine.lineAnnotation({ x1: t.x, y1: text ? t.y - 1 : middle, x2: t.x + t.width, y2: text ? t.y - 1 : middle, arrow: false }, ink, lineWidth);
        // From the side with more room.
        const fromLeft = t.x - m.x > m.x + m.width - t.x - t.width;
        const tip = fromLeft ? t.x - 3 : t.x + t.width + 3;
        const tail = fromLeft ? Math.max(m.x + 6, tip - 60) : Math.min(m.x + m.width - 6, tip + 60);
        return engine.lineAnnotation({ x1: tail, y1: middle, x2: tip, y2: middle, arrow: true }, ink, lineWidth);
      }
      // Words need some air around them; a picture has its own edge.
      const [px, py] = text === undefined ? [0, 0] : shape === 'circle' ? [Math.max(6, t.width * 0.12), Math.max(4, t.height * 0.45)] : shape === 'rectangle' ? [3, 2] : [0, 0];
      let r = { x: t.x - px, y: t.y - py, width: t.width + px * 2, height: t.height + py * 2 };
      if (shape === 'tick' || shape === 'cross') {
        // Beside words, over the middle of a picture.
        if (text !== undefined) r = { x: t.x + t.width + 6, y: t.y, width: t.height, height: t.height };
        const at = (u: number, v: number) => [r.x + r.width * u, r.y + r.height * v];
        const inkPaths = shape === 'tick' ? [[...at(0, 0.45), ...at(0.35, 0.05), ...at(1, 0.95)]] : [[...at(0, 0), ...at(1, 1)], [...at(0, 1), ...at(1, 0)]];
        return { type: 'Ink', inkPaths, lineWidth, color: ink, opacity: 1, rect: { x: r.x - lineWidth, y: r.y - lineWidth, width: r.width + lineWidth * 2, height: r.height + lineWidth * 2 } };
      }
      return { type: shape === 'circle' ? 'Circle' : 'Square', rect: r, color: ink, opacity: 1, lineWidth, fillColor: fill ? rgbOf(fill) : null };
    });
    if (x !== undefined && (pointed ? [[x, y!], [to_x!, to_y!]].some(([u, v]) => u < 0 || v < 0 || u > m.width || v > m.height) : outside(targets[0]))) {
      throw new ToolProblem(`That runs off the page, which is ${Math.round(m.width)} by ${Math.round(m.height)} points. Nothing was drawn.`);
    }
    for (const a of made) this.addDrawing(p, a);
    const last = this.seenDrawings.get(p)!.length;
    const where = picture !== undefined ? `on picture ${picture}` : text !== undefined ? `at "${text}"${made.length > 1 ? `, in ${made.length} places` : ''}` : 'there';
    return `Drew ${shape === 'arrow' ? 'an' : 'a'} ${shape} ${where} on page ${page}. It is drawing ${made.length > 1 ? `${last - made.length + 1} to ${last}` : last}.`;
  }

  /** Puts a drawing on the page and returns its number. */
  private addDrawing(p: number, annotation: Annotation, subject?: string): number {
    const { engine, doc } = this.host();
    const ref = engine.addMarkup(doc(), p, annotation, subject);
    const now = engine.readMarkup(ref, doc().objects);
    if (now) this.seenDrawings.set(p, [...this.seenDrawings.get(p) ?? engine.listMarkups(doc(), p).filter(d => !d.ref.equals(ref)), now]);
    return this.seenDrawings.get(p)!.length;
  }

  private items(p: number) {
    const { engine, doc } = this.host();
    const page = doc().pages[p];
    return engine.interpretPage(engine.getPageContentBytes(page, doc().objects), page, doc().objects);
  }

  /** Refuses a colour that can't be told from what is behind it. */
  private mustShow(p: number, box: PDFRectangle, color: string | undefined) {
    if (!color) return;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    let paper: number[] | null = [1, 1, 1];
    for (const d of this.items(p).displayList) {
      if (d.type !== 'image' && d.type !== 'path') continue;
      if (x < d.x || x > d.x + d.width || y < d.y || y > d.y + d.height) continue;
      if (d.type === 'image') paper = null;
      else if ((d.paintType === 'fill' || d.paintType === 'both') && d.fillColor && d.fillAlpha > 0.5) paper = d.fillColor;
    }
    const light = (c: number[]) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
    const ink = rgbOf(color);
    if (paper && Math.abs(light(paper) - light(ink)) < 0.12 && Math.max(...ink.map((v, i) => Math.abs(v - paper![i]))) < 0.25) {
      throw new ToolProblem(`Nothing was written: ${color} can't be seen there, because the paper behind it is almost the same colour (${hex(paper as [number, number, number])}). Leave the colour out, or take one that stands out.`);
    }
  }

  /**
   * Finds room for something the pen makes. sizeAt gives its width and height
   * at a scale from 1 down; the answer is its lower left corner and that scale.
   */
  private room(
    p: number, sizeAt: (scale: number) => { width: number; height: number },
    { picture, drawing, near, side, x, y, over_text }: Pick<ToolInput<'write_by_hand'>, 'picture' | 'drawing' | 'near' | 'side' | 'x' | 'y' | 'over_text'>,
    /** Above and below words: in the middle instead of where they start. */
    middle = false,
  ): { x: number; y: number; scale: number; where: string } {
    const { engine, doc } = this.host();
    const { mediaBox: m } = doc().pages[p];
    if ([picture, drawing, near].filter(v => v !== undefined).length > 1) throw new ToolProblem('Say where in one way: picture, drawing, near, or x and y.');
    const centred = (r: PDFRectangle, fill: number) => {
      const full = sizeAt(1);
      const scale = Math.min(1, (r.width * fill) / full.width, (r.height * fill) / full.height);
      const s = sizeAt(scale);
      return { x: r.x + (r.width - s.width) / 2, y: r.y + (r.height - s.height) / 2, scale };
    };
    // "Below the photo" is beside it, not on it.
    const beside = side && side !== 'over';
    let target: PDFRectangle | undefined;
    if (picture !== undefined) {
      target = this.pictureNow(p, picture);
      if (!beside) return { ...centred(target, 0.92), where: `on picture ${picture}` };
    }
    if (drawing !== undefined) {
      const seen = this.seenDrawings.get(p)?.[drawing - 1];
      const now = seen && engine.readMarkup(seen.ref, doc().objects);
      if (!now) throw new ToolProblem(this.seenDrawings.has(p) ? `Page ${p + 1} has no drawing ${drawing}.` : `Read page ${p + 1} first, to get the numbers of its drawings.`);
      target = now.box;
      if (!beside) return { ...centred(now.box, now.type === 'Circle' ? 0.72 : 0.88), where: `inside drawing ${drawing}` };
    }

    const { displayList, textRuns } = this.items(p);
    const texts = this.flow(p).lines.filter(l => l.text.trim()).map(l => ({ text: l.text.trim(), x: l.x, right: l.rightEdge, y: l.baseline - l.fontSize * 0.2, top: l.baseline + l.fontSize * 0.75 }));
    const covered = (r: PDFRectangle, air: number) => texts.find(t => Math.min(r.x + r.width, t.right) - Math.max(r.x, t.x) > -air && Math.min(r.y + r.height, t.top) - Math.max(r.y, t.y) > -air);
    const inside = (r: PDFRectangle) => r.x >= m.x + 2 && r.y >= m.y + 2 && r.x + r.width <= m.x + m.width - 2 && r.y + r.height <= m.y + m.height - 2;
    // Lines of tables and boxes, and pictures, are better not crossed either.
    const rules = displayList.flatMap((d): PDFRectangle[] => {
      if (d.type === 'image') return d.width * d.height < m.width * m.height * 0.5 ? [d] : [];
      if (d.type !== 'path' || d.paintType === 'none') return [];
      if (d.width < 2 || d.height < 2) return [d];
      if (d.paintType === 'fill') return [];
      return [{ ...d, height: 0 }, { ...d, y: d.y + d.height, height: 0 }, { ...d, width: 0 }, { ...d, x: d.x + d.width, width: 0 }];
    });
    const crosses = (r: PDFRectangle) => rules.some(d => d.x < r.x + r.width - 1 && d.x + d.width > r.x + 1 && d.y < r.y + r.height - 1 && d.y + d.height > r.y + 1);

    let spots: Array<{ where: string; at: (s: { width: number; height: number }) => { x: number; y: number } }>;
    if (near !== undefined || target) {
      const found = target ?? engine.findTextMatches(textRuns, near!, false).map(engine.textMatchBounds)[0];
      const what = near !== undefined ? `"${near}"` : picture !== undefined ? `picture ${picture}` : `drawing ${drawing}`;
      if (!found) throw new ToolProblem(`"${near}" is not on page ${p + 1}. Give the words exactly as they are there, within one line.`);
      const [cx, cy] = [found.x + found.width / 2, found.y + found.height / 2];
      const own = target ? undefined : texts.find(t => cx >= t.x && cx <= t.right && cy >= t.y && cy <= t.top);
      const [low, high] = [Math.min(found.y, own?.y ?? found.y), Math.max(found.y + found.height, own?.top ?? 0)];
      if (side === 'over') {
        const s = sizeAt(1);
        const r = { x: Math.max(m.x + 2, Math.min(m.x + m.width - 2 - s.width, cx - s.width / 2)), y: cy - s.height / 2 };
        return { ...r, scale: 1, where: `over ${what}` };
      }
      const all = {
        right: { where: `to the right of ${what}`, at: (s: { height: number }) => ({ x: found.x + found.width + 6, y: cy - s.height / 2 }) },
        below: { where: `below ${what}`, at: (s: { width: number; height: number }) => ({ x: middle ? cx - s.width / 2 : found.x, y: low - 3 - s.height }) },
        above: { where: `above ${what}`, at: (s: { width: number }) => ({ x: middle ? cx - s.width / 2 : found.x, y: high + 3 }) },
        left: { where: `to the left of ${what}`, at: (s: { width: number; height: number }) => ({ x: found.x - 6 - s.width, y: cy - s.height / 2 }) },
      };
      spots = side ? [all[side]] : [all.right, all.below, all.above, all.left];
    } else {
      if (x === undefined || y === undefined) throw new ToolProblem('Say where: picture, drawing, near, or both x and y.');
      // The spot is read off a list, so look a little around it.
      spots = [0, 4, -4, 8, -8, 12, -12].map(off => ({ where: 'there', at: s => ({ x: m.x + x, y: m.y + m.height - y - off - s.height }) }));
    }
    const scales = [1, 0.85, 0.7, 0.6];
    let hit: string | undefined;
    for (const strict of [true, false]) {
      for (const scale of scales) {
        const s = sizeAt(scale);
        for (const spot of spots) {
          const r = { ...s, ...spot.at(s) };
          if (!inside(r)) continue;
          const under = over_text ? undefined : covered(r, strict ? 1.5 : 0);
          hit ??= under?.text;
          if (!under && !(strict && crosses(r))) return { x: r.x, y: r.y, scale, where: spot.where };
        }
      }
    }
    const s = sizeAt(1);
    throw new ToolProblem(`Nothing was drawn: ${hit ? `it would run over "${hit.slice(0, 60)}"` : `it would run off the page, which is ${Math.round(m.width)} by ${Math.round(m.height)} points`}. It needs ${Math.round(s.width)} by ${Math.round(s.height)} points. Take another spot or side, or a smaller size.`);
  }

  private inkOn(p: number, strokes: Strokes, color: string, lineWidth: number, subject: string): string {
    const b = strokeBounds(strokes);
    const { mediaBox: m } = this.host().doc().pages[p];
    const number = this.addDrawing(p, {
      type: 'Ink', inkPaths: strokes.map(s => s.map(v => Math.round(v * 100) / 100)), lineWidth, color: rgbOf(color), opacity: 1,
      rect: { x: b.x - lineWidth, y: b.y - lineWidth, width: b.width + lineWidth * 2, height: b.height + lineWidth * 2 },
    }, subject);
    return `at (${Math.round(b.x - m.x)}, ${Math.round(m.y + m.height - b.y - b.height)}), ${Math.round(b.width)} by ${Math.round(b.height)} points, in ${color}. It is drawing ${number}.`;
  }

  private async write_by_hand({ page, text, size, width, hand: asked, color, thickness, ...place }: ToolInput<'write_by_hand'>) {
    const p = this.index(page);
    // Nobody joins up words in capitals.
    const hand = /\p{Lu}{4}/u.test(text) ? 'print' : asked ?? 'joined';
    const lost = await cannotWriteByHand(text, hand);
    if (lost.length) throw new ToolProblem(`The pen has no letters for ${lost.slice(0, 8).map(c => `"${c}"`).join(', ')}: it only writes Latin letters. Ask the person whether to write it in Latin letters, or use add_text for typed text. Nothing was written.`);
    if (!text.trim()) throw new ToolProblem('Give the words to write.');
    const fits = (place.picture !== undefined || place.drawing !== undefined) && (!place.side || place.side === 'over');
    const full = size ?? (fits ? 72 : 22);
    const engineHas = (d: Markup) => !!this.host().engine.readMarkup(d.ref, this.host().doc().objects);
    const seed = [...text].reduce((h, c) => (Math.imul(h, 31) + c.codePointAt(0)!) | 0, 7) + (this.seenDrawings.get(p)?.length ?? 0) * 977;
    const strokes = await writeByHand(text, { hand, size: full, seed, width });
    const b = strokeBounds(strokes);
    const at = this.room(p, k => ({ width: b.width * k, height: b.height * k }), place);
    this.mustShow(p, { x: at.x, y: at.y, width: b.width * at.scale, height: b.height * at.scale }, color);
    await this.host().touch(p);
    const put = strokes.map(s => s.map((v, i) => (i % 2 ? at.y + (v - b.y) * at.scale : at.x + (v - b.x) * at.scale)));
    const said = this.inkOn(p, put, color ?? '#1f3a93', thickness ?? Math.max(0.6, full * at.scale * 0.045), `handwriting "${text.replace(/\s+/g, ' ').slice(0, 100)}${text.length > 100 ? '…' : ''}"`);
    const again = (this.seenDrawings.get(p) ?? []).slice(0, -1).findIndex(d => d.subject === this.seenDrawings.get(p)!.at(-1)!.subject && engineHas(d));
    return `Wrote all of "${text}" by hand ${at.where} on page ${page}, ${said}${again >= 0 ? ` Drawing ${again + 1} has the same words: remove it if this one was to replace it.` : ''}`;
  }

  private async draw_freehand({ page, sketch, strokes, straight, width, height, color, thickness, ...place }: ToolInput<'draw_freehand'>) {
    const p = this.index(page);
    if (!sketch === !strokes) throw new ToolProblem('Give either sketch or strokes.');
    const known = sketch && knownSketch(sketch);
    const sheet = known ? known.strokes : strokes!.map(s => (s.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number));
    if (sheet.some(s => s.length < 2 || s.length % 2 || s.some(v => v < -5 || v > 105))) throw new ToolProblem('Each stroke is a text of x,y points from 0 to 100, such as "10,50 30,20 50,50".');
    const corners = known ? !!known.straight : straight;
    let [w, h] = [width ?? height ?? 60, height ?? width ?? 60];
    const beside = place.near !== undefined && ['above', 'below'].includes(place.side ?? '');
    const long = sketch === 'wavy_line' || sketch === 'zigzag';
    if (!width && !height && beside && long) {
      const words = this.host().engine.findTextMatches(this.items(p).textRuns, place.near!, false).map(this.host().engine.textMatchBounds)[0];
      if (words) w = h = Math.max(20, words.width);
    }
    const on = !place.side || place.side === 'over';
    if (!width && !height && on && place.picture !== undefined) ({ width: w, height: h } = this.pictureNow(p, place.picture));
    if (!width && !height && on && place.drawing !== undefined) { const box = this.seenDrawings.get(p)?.[place.drawing - 1]?.box; if (box) w = h = Math.min(box.width, box.height); }
    const size = Math.max(w, h);
    // What is drawn gets the size, not the empty sheet around it.
    const used = strokeBounds(sheet);
    const k = Math.min(w / Math.max(used.width, 1), h / Math.max(used.height, 1));
    const up = long && !height ? Math.min(k, 7 / used.height) : k;
    const lines = sheet.map((points) => {
      const flat = points.map((v, i) => (i % 2 ? (used.y + used.height - v) * up : (v - used.x) * k));
      // A single point is a dot.
      if (flat.length === 2) return [...flat, flat[0] + 0.01, flat[1]];
      return corners ? dividedStroke(flat, size / 12) : smoothStroke(flat);
    });
    const drawn = unsteady(lines, size, sheet.length * 53 + sheet[0].length * 17 + (this.seenDrawings.get(p)?.length ?? 0), 0.45);
    const b = strokeBounds(drawn);
    const at = this.room(p, k => ({ width: b.width * k, height: b.height * k }), place, true);
    this.mustShow(p, { x: at.x, y: at.y, width: b.width * at.scale, height: b.height * at.scale }, color);
    await this.host().touch(p);
    const put = drawn.map(s => s.map((v, i) => (i % 2 ? at.y + (v - b.y) * at.scale : at.x + (v - b.x) * at.scale)));
    return `Drew ${sketch ? `a ${sketch.replace('_', ' ')}` : 'it'} ${at.where} on page ${page}, ${this.inkOn(p, put, color ?? '#e5282e', thickness ?? 1.5, sketch ? `hand-drawn ${sketch.replace('_', ' ')}` : 'freehand drawing')}`;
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
      await engine.loadReplaceFonts(engine.getPageContentBytes(page, doc().objects), page, doc().objects, find, replace, match_case);
      const result = engine.findAndReplace(engine.getPageContentBytes(page, doc().objects), page, doc().objects, find, replace, match_case);
      if (result.missingCharCodes.length) throw new ToolProblem(`None of the fonts here can show some of those letters: ${[...new Set(result.missingCharCodes)].map(c => String.fromCodePoint(c)).join(' ')}. Use replace_lines instead. Nothing was changed.`);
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
    for (const s of seen) {
      const line = this.current(this.flow(p), s);
      if (line) this.mustShow(p, { x: line.x, y: line.baseline, width: line.rightEdge - line.x, height: line.fontSize * 0.5 }, color);
    }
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

  /** Blanks for details nobody was asked about are refused, once: people want them asked. */
  private noBlanks(text: string) {
    const blanks = blanksIn(text);
    if (!blanks.length || this.asked || this.blanksRefused) return;
    this.blanksRefused = true;
    throw new ToolProblem(`Nothing was written, because it has blanks: ${blanks.slice(0, 12).join(', ')}. Use ask_person now to ask for these details, then write it with the answers. Only if the person wants the blanks, send it again as it is.`);
  }

  private async ask_person({ intro, questions }: ToolInput<'ask_person'>) {
    if (!this.askPerson) throw new ToolProblem('Ask in your answer instead, and wait for what the person says.');
    const answers = await this.askPerson(intro, questions);
    if (answers === null) throw new ToolProblem('The person pressed Stop.');
    this.asked = true;
    if (typeof answers === 'string') return `The person wrote instead: ${answers}`;
    return `The person answered:\n${questions.map((q, i) => `${q.label}: ${answers[i]?.trim() || '(no answer: leave this out of the text)'}`).join('\n')}`;
  }

  /** Where something is on a page, as from-to heights from the top. */
  private occupied(p: number): Array<[number, number]> {
    const { engine, doc } = this.host();
    const { x, y, width, height } = doc().pages[p].mediaBox;
    const own = new Set(this.watermarks(p).map(w => w.text?.trim()));
    const boxes: PDFRectangle[] = this.flow(p).lines.filter(l => l.text.trim() && !own.has(l.text.trim())).map(l => ({ x: l.x, y: l.baseline - l.fontSize * 0.25, width: l.rightEdge - l.x, height: l.fontSize * 1.1 }));
    for (const d of this.items(p).displayList) {
      if (d.type === 'image') boxes.push(d);
      if (d.type !== 'path' || d.paintType === 'none') continue;
      // White paper, a tinted page and a frame around it leave room to write.
      const paper = d.paintType === 'fill' && d.fillColor && Math.min(...d.fillColor) > 0.97;
      if (!paper && !(d.width > width * 0.8 && d.height > height * 0.8)) boxes.push(d);
    }
    boxes.push(...engine.listMarkups(doc(), p).map(m => m.box), ...engine.detectFormFieldsOnPage(doc(), p).map(f => f.rect));
    return boxes
      .filter(b => b.x < x + width && b.x + b.width > x && b.y < y + height && b.y + b.height > y)
      .map(b => [y + height - b.y - b.height, y + height - b.y]);
  }

  private async write_document({ page, redo, blocks, ...rest }: ToolInput<'write_document'>) {
    const { engine, doc } = this.host();
    const p = this.index(page);
    const input = { ...rest, blocks: tidyBlocks(blocks) };
    if (!input.blocks.length) throw new ToolProblem('There is no text in it.');
    this.noBlanks(input.blocks.map(b => b.text).join('\n'));
    for (const b of input.blocks) {
      const lost = await cannotWrite(b.text, { bold: b.bold ?? /title|heading/.test(b.kind), fontFamily: input.serif ? 'Times New Roman' : 'Helvetica' });
      if (lost) throw new ToolProblem(lost);
    }
    await this.host().upright(p);
    const content = () => new Uint8Array(engine.getPageContentBytes(doc().pages[p], doc().objects));
    const now = content();
    const last = this.written.get(p);
    if (redo && !(last && same(last.after, now))) {
      throw new ToolProblem(last ? 'The page was changed since you wrote on it, so that can\'t be replaced as a whole. Read the page and change its lines, with replace_lines or style_lines.' : `You have not written on page ${page} with write_document yet. Leave redo out.`);
    }
    const start = redo ? last!.before : now;
    const put = async (bytes: Uint8Array) => { const at = doc().pages[p]; await engine.updatePageContent(at.contentRefs, bytes, doc().objects, true, at); };
    if (redo) { await this.host().touch(p); await put(start); }
    const back = async (why: string): Promise<never> => {
      if (redo) { await put(now); this.written.set(p, { ...last!, after: content() }); }
      throw new ToolProblem(why);
    };

    const shown = this.shown(p);
    const area = freeArea(shown, this.occupied(p));
    const plan = area.height > 40 ? planPage(input, area) : null;
    if (!plan) {
      let fits = input.blocks.length - 1;
      while (fits > 0 && !(area.height > 40 && planPage({ ...input, blocks: input.blocks.slice(0, fits) }, area))) fits--;
      await back(`Nothing was written: ${fits ? `only the part before "${input.blocks[fits].text.slice(0, 60)}" fits on page ${page}${input.size ? ` at ${input.size} points` : ''}. Keep the whole text: write that part here${redo ? ' with redo' : ''}, then add an empty page after it (change_pages, insert_blank) and write the rest there. Shorten it only if the person wants one page.` : `there is no room for it on page ${page}. Add an empty page first (change_pages, insert_blank) and write it there.`}`);
    }
    await this.host().touch(p);
    for (const b of plan!.blocks) {
      const at = doc().pages[p];
      const { mediaBox: m } = at;
      await put(insertTextBox(engine.isolateGraphicsState(content()), at, doc().objects, b.text, b.style, m.x + b.x, m.y + m.height - b.y, b.width));
    }
    this.written.set(p, { before: start, after: content() });
    this.seen.delete(p);
    return `Wrote it on page ${page} in ${plan!.size} point text. It fills ${Math.round(plan!.height / area.height * 100)}% of the space that was free.`;
  }

  /** The text size most of the page has. */
  private usualSize(p: number): number {
    const letters = new Map<number, number>();
    for (const l of this.flow(p).lines) letters.set(Math.round(l.fontSize * 2) / 2, (letters.get(Math.round(l.fontSize * 2) / 2) ?? 0) + l.text.length);
    const [most] = [...letters].sort((a, b) => b[1] - a[1]);
    return most && most[0] >= 6 ? Math.min(most[0], 24) : 12;
  }

  private async add_text({ pages, text, place, x: givenX, y: givenY, width: givenWidth, size: givenSize, align, bold, italic, serif, color }: ToolInput<'add_text'>) {
    const { engine, doc } = this.host();
    const total = doc().pages.length;
    const list = [...new Set(pages.map(n => this.index(n)))];
    this.noBlanks(text);
    const size = givenSize ?? (place ? 10 : this.usualSize(list[0]));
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
      const { mediaBox: m } = doc().pages[p];
      const { x, y, width } = spot(p);
      const box = layoutTextBox(words(p), style, width);
      this.mustShow(p, { x: m.x + x, y: m.y + m.height - y - box.height, width: box.width, height: box.height }, color);
    }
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

  private watermarks(p: number) {
    const { engine, doc } = this.host();
    const page = doc().pages[p];
    const own = engine.listOwnWatermarks(engine.getPageContentBytes(page, doc().objects));
    // What only hints at one, such as a faint setting nothing uses, is not one.
    const others = engine.detectWatermarksOnPage(page, doc().objects, p)
      .filter(w => w.detectionMethod !== 'resource-analysis' && !own.some(o => !w.text || o.text?.trim() === w.text.trim()));
    return [...own.map(o => ({ text: o.text, own: o, other: undefined })), ...others.map(o => ({ text: o.text, own: undefined, other: o }))];
  }

  private async remove_watermark({ pages, text }: ToolInput<'remove_watermark'>) {
    const { engine, doc } = this.host();
    const list = pages?.length ? [...new Set(pages.map(n => this.index(n)))] : doc().pages.map((_, i) => i);
    const wanted = (p: number) => {
      const all = this.watermarks(p);
      // The words of a picture can't be read; if it is the only one, it is the one that is meant.
      return all.filter(w => !text || (w.text ? w.text.trim().toLowerCase() === text.trim().toLowerCase() : all.length === 1));
    };
    const having = list.filter(p => wanted(p).length);
    if (!having.length) throw new ToolProblem(`There is no ${text ? `watermark "${text}"` : 'watermark'} on ${list.length === 1 ? `page ${list[0] + 1}` : 'those pages'}.`);
    const done: number[] = [];
    const kept: number[] = [];
    for (const p of having) {
      await this.host().touch(p);
      const found = wanted(p);
      const words = new Set(found.map(w => w.text?.trim()));
      const rest = () => this.items(p).textRuns.map(r => r.text.trim()).filter(t => t && !words.has(t)).join('\n');
      const before = rest();
      const page = doc().pages[p];
      const was = page.contentRefs.map(r => [r.toKey(), doc().objects.get(r.toKey())] as const);
      const own = found.flatMap(w => w.own ?? []);
      if (own.length) await engine.updatePageContent(page.contentRefs, engine.withoutOwnWatermarks(engine.getPageContentBytes(page, doc().objects), own), doc().objects);
      const others = found.flatMap(w => w.other ?? []);
      // Their pictures and settings stay in the file for Undo, and for other pages that share them.
      if (others.length) engine.removeWatermarks(doc(), others, { keepResources: true });
      if (rest() === before && !wanted(p).length) { done.push(p + 1); continue; }
      for (const [key, value] of was) if (value) doc().objects.set(key, value);
      kept.push(p + 1);
    }
    this.seenDrawings.clear();
    const lost = kept.length ? ` It could not be taken off page ${kept.join(', ')} without harming the text there, so it is still there.` : '';
    if (!done.length) throw new ToolProblem(lost.trim());
    const left = doc().pages.flatMap((_, p) => (wanted(p).length ? [p + 1] : []));
    return `Removed the watermark from page ${done.join(', ')}.${lost} ${left.length ? `It is still on page ${left.join(', ')}.` : 'No page has it any more.'}`;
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
    this.seenPictures.clear();
    this.seenDrawings.clear();
    if (action === 'insert_blank') this.written = new Map([...this.written].map(([p, w]) => [p >= pages[0] - 1 ? p + 1 : p, w]));
    else this.written.clear();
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

const nameOf = (d: Markup) => (d.subject && d.type === 'Ink' ? d.subject : d.line ? (d.line.arrow ? 'arrow' : 'line')
  : { Square: 'rectangle', Circle: 'circle', Ink: 'freehand drawing', Highlight: 'highlight', Underline: 'underline', StrikeOut: 'strike-out', Squiggly: 'wavy underline', Line: 'line' }[d.type]);

/** What an object of the page needs to be found again in its instructions. */
const editable = (item: ImageItem) => ({
  id: `ai-image-${item.name}`, kind: 'image' as const, bbox: { x: item.x, y: item.y, width: item.width, height: item.height },
  ctm: [item.ctm.a, item.ctm.b, item.ctm.c, item.ctm.d, item.ctm.e, item.ctm.f], source: item,
});

/** What a picture most likely shows, from its shape, its place and the words by it. */
function guess(it: ImageItem, page: PDFRectangle, lines: TextLine[]): 'photo' | 'signature' | 'logo' | null {
  const { width: w, height: h } = it;
  if (w * h > page.width * page.height * 0.3) return null;
  const beside = wordsBeside(it, lines);
  if (w > h * 1.2 && /signature|signatory|sign here|हस्ताक्षर/i.test(beside)) return 'signature';
  const upright = h > w * 1.05 && h < w * 1.7;
  if (upright && h > 50 && h < 260 && (/photo|फोटो|चित्र/i.test(beside) || (page.y + page.height - it.y - h) > page.height * 0.12)) return 'photo';
  const top = page.y + page.height - it.y - h;
  if (top < page.height * 0.12 && h < 130) return 'logo';
  return null;
}

/** The nearest words around a picture: they mostly say what it shows. */
function wordsBeside(r: PDFRectangle, lines: TextLine[]): string {
  const across = (l: TextLine) => l.x < r.x + r.width && l.rightEdge > r.x;
  const level = (l: TextLine) => l.baseline > r.y - 2 && l.baseline < r.y + r.height + 2;
  const first = (list: TextLine[], far: (l: TextLine) => number) => list.filter(l => far(l) >= -4 && far(l) < 60).sort((a, b) => far(a) - far(b))[0]?.text.trim().slice(0, 60);
  const found = {
    under: first(lines.filter(across), l => r.y - l.baseline), above: first(lines.filter(across), l => l.baseline - r.y - r.height),
    left: first(lines.filter(level), l => r.x - l.rightEdge), right: first(lines.filter(level), l => l.x - r.x - r.width),
  };
  return [found.under && `; under it: "${found.under}"`, found.above && `; above it: "${found.above}"`, found.left && `; to its left: "${found.left}"`, found.right && `; to its right: "${found.right}"`].filter(Boolean).join('');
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

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const flat = (s: string) => s.normalize('NFC').replace(/\s+/g, '');
const hex = (rgb: number[]) => `#${rgb.slice(0, 3).map(v => Math.round(Math.min(1, Math.max(0, v || 0)) * 255).toString(16).padStart(2, '0')).join('')}`;
const rgbOf = (c: string) => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255) as [number, number, number];
