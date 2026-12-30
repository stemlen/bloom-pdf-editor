/**
 * PDF → Word, keeping the page as it looks and the text as text.
 *
 * Every page is measured, split into paragraphs, lists, tables, columns and
 * pictures, and written with exact line heights and spacing, so lines and pages
 * break where they did in the PDF while everything stays ordinary Word content.
 */

import type { PDFDocumentData } from '../../types';
import { collectPage, makeRow } from './collect';
import { FontBook, type EmbeddedFont } from './embed';
import { otherName } from './fonts';
import { boxedLabels, dashedLines, drawnFrames, picturesInCells } from './labels';
import { layoutPage } from './layout';
import type {
  Align, Block, Box, Drawing, ListInfo, Media, PageModel, Para, Picture, Region, Row, Shape, Table,
} from './model';
import { buildPara, toParas } from './paragraphs';
import { copyOf, placedPage, strain, type PlacedBox } from './place';
import { extractRepeats, type Repeats, type Running } from './repeats';
import { ruledTables } from './tables';
import {
  HEAD, PAGE_FIELD, Relations, borderXml, drawingRun, esc, inlinePicture, paraXml, runProps, tw, type Defaults, type ParaExtras, type PartContext,
} from './xml';
import { zip } from './zip';

export interface DocxOptions {
  /** 0-based page numbers; all pages by default. */
  pages?: number[] | null;
  title?: string;
  onPage?: (done: number, total: number) => void | Promise<void>;
}

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
  + ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"'
  + ' xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" mc:Ignorable="w14"';

/** Word's largest page side, 22 inches in twips. */
const MAX_PAGE = 31680;

/** Share of an exact line height that lies above the baseline. */
const ASCENT = 0.8;

export async function exportDocx(doc: PDFDocumentData, options: DocxOptions = {}): Promise<Uint8Array> {
  const wanted = options.pages?.length ? options.pages.filter(p => p >= 0 && p < doc.pages.length) : doc.pages.map((_, i) => i);
  const models: PageModel[] = [];
  const book = new FontBook();
  for (const [n, index] of wanted.entries()) {
    models.push(await collectPage(doc, index, book));
    await options.onPage?.(n + 1, wanted.length);
  }
  const fonts = book.finish();
  // Only now is it known what each font is called.
  for (const m of models) {
    for (const c of [...m.rows, ...m.sideTexts].flatMap(r => r.chars)) {
      const { face } = c.style;
      if (face?.widths) Object.assign(c.style, { font: face.name, bold: face.bold || !!c.style.heavy, italic: face.italic });
    }
  }
  return writeDocx(models, options.title ?? '', fonts);
}

interface Margins { left: number; right: number; top: number; bottom: number; header: number; footer: number }

/** One paragraph or table to write; spacing and extras can still change. */
type Node = { kind: 'p'; para: Para | null; extras: ParaExtras; content?: string } | { kind: 'raw'; xml: string };

function writeDocx(models: PageModel[], title: string, fonts: EmbeddedFont[]): Uint8Array {
  const repeats = extractRepeats(models);
  const defaults = bodyStyle(models);
  const media = new Map<string, { path: string; media: Media }>();
  let ids = 0;
  const makeContext = (): PartContext => ({
    rels: new Relations(),
    defaults,
    nextId: () => ++ids,
    media: ({ media: m }) => {
      let entry = media.get(m.key);
      if (!entry) media.set(m.key, entry = { path: `media/image${media.size + 1}.${m.ext}`, media: m });
      return entry.path;
    },
  });
  const ctx = makeContext();
  const lists = new Numbering(defaults);

  // ── Lay out every page ──
  const margins = pageMargins(models, repeats);
  const placed = new Map<number, PlacedBox[]>();
  const laid = models.map((model, i) => {
    const m = margins[i];
    const box = { left: m.left, right: model.width - m.right };
    const whole = copyOf(model);
    const tables = ruledTables(model);
    picturesInCells(model, tables.map(t => t.table));
    boxedLabels(model);
    const regions = layoutPage(model, tables, box);
    openLastRow(model, regions, model.height - m.bottom);
    const { off, end } = strain(regions, m.top, fitLine);
    if (off > 0.03 || end > model.height - m.bottom + 1.5) {
      const page = placedPage(whole, fitLine);
      Object.assign(model, page.model);
      placed.set(i, page.boxes);
      return [{ columns: [{ box, blocks: [] }], top: m.top, bottom: m.top }];
    }
    if (regions.length === 0) regions.push({ columns: [{ box, blocks: [] }], top: m.top, bottom: m.top });
    return regions;
  });
  markHeadings(laid, defaults);

  // ── Headers and footers ──
  const parts: Array<{ name: string; type: 'header' | 'footer'; xml: string; ctx: PartContext }> = [];
  let references = '';
  for (const type of ['header', 'footer'] as const) {
    const running = repeats[type];
    if (!running) continue;
    const part = makeContext();
    const page = models[0];
    const m = margins[0];
    const xml = runningXml(running, repeats, { left: m.left, right: page.width - m.right }, type, page, part, lists);
    parts.push({ name: `${type}1.xml`, type, xml, ctx: part });
    references += `<w:${type}Reference w:type="default" r:id="${ctx.rels.add(type, `${type}1.xml`)}"/>`;
  }

  // ── Body ──
  const nodes: Node[] = [];
  const open: { sect: string | null } = { sect: null };
  let firstSection = true;
  const sectionXml = (page: number, region: Region, type: 'nextPage' | 'continuous') => {
    const model = models[page];
    const m = margins[page];
    let cols = '<w:cols w:space="720"/>';
    if (region.columns.length > 1) {
      const boxes = region.columns.map(c => c.box);
      cols = `<w:cols w:num="${boxes.length}" w:equalWidth="0">${boxes.map((b, i) =>
        `<w:col w:w="${tw(b.right - b.left)}"${boxes[i + 1] ? ` w:space="${tw(boxes[i + 1].left - b.right)}"` : ''}/>`).join('')}</w:cols>`;
    }
    const start = firstSection && repeats.pageNumber.size && repeats.start !== 1 ? `<w:pgNumType w:start="${Math.max(0, repeats.start)}"/>` : '';
    const xml = `<w:sectPr>${references}<w:type w:val="${type}"/><w:pgSz w:w="${Math.min(MAX_PAGE, tw(model.width))}" w:h="${Math.min(MAX_PAGE, tw(model.height))}"${model.width > model.height ? ' w:orient="landscape"' : ''}/>`
      + `<w:pgMar w:top="${tw(m.top)}" w:right="${tw(m.right)}" w:bottom="${tw(m.bottom)}" w:left="${tw(m.left)}" w:header="${tw(m.header)}" w:footer="${tw(m.footer)}" w:gutter="0"/>${start}${cols}${firstSection && repeats.skipFirst ? '<w:titlePg/>' : ''}</w:sectPr>`;
    firstSection = false;
    return xml;
  };
  const closeSection = () => {
    if (!open.sect) return;
    let last = nodes[nodes.length - 1];
    if (last?.kind !== 'p' || last.extras.sectPr) nodes.push(last = spacer(1));
    (last as Extract<Node, { kind: 'p' }>).extras.sectPr = open.sect;
    open.sect = null;
  };

  laid.forEach((regions, page) => {
    const model = models[page];
    const from = nodes.length;
    let cursor = margins[page].top;
    let breakPage = page > 0;
    regions.forEach((region, r) => {
      const previous = r > 0 ? regions[r - 1] : page > 0 ? laid[page - 1][laid[page - 1].length - 1] : null;
      const sameSheet = page === 0 || (Math.abs(model.width - models[page - 1].width) < 0.5 && Math.abs(model.height - models[page - 1].height) < 0.5);
      if (!previous || region.columns.length > 1 || previous.columns.length > 1 || (r === 0 && !sameSheet)) {
        closeSection();
        open.sect = sectionXml(page, region, r === 0 ? 'nextPage' : 'continuous');
        if (r === 0) breakPage = false;
      }
      let lowest = cursor;
      if (region.columns.length > 1) {
        // Space above the columns belongs to the text before them.
        const prev = nodes[nodes.length - 1];
        const top = Math.min(...region.columns.map(c => topOf(c.blocks[0])));
        const gap = Math.max(0, top - cursor);
        if (r > 0 && gap > 0 && nodes.length > from && prev.kind === 'p') { prev.extras.after += gap; cursor += gap; }
      }
      region.columns.forEach((column, c) => {
        if (c > 0) nodes.push({ kind: 'p', para: null, extras: { before: 0, after: 0, line: 1 }, content: '<w:r><w:br w:type="column"/></w:r>' });
        const end = writeBlocks(column.blocks, column.box, c > 0 ? cursor + 1 : cursor, nodes, ctx, lists, breakPage,
          region.columns.length > 1 ? nodes.length : from);
        if (column.blocks.length > 0) breakPage = false;
        lowest = Math.max(lowest, end);
      });
      cursor = lowest;
    });
    // Everything placed freely hangs on the page's first paragraph.
    const drawings: Drawing[] = [...freeDrawings(model), ...(placed.get(page) ?? [])];
    if (nodes.length === from) nodes.push(spacer(1, breakPage));
    const host = nodes.slice(from).find((n): n is Extract<Node, { kind: 'p' }> => n.kind === 'p');
    if (drawings.length === 0) return;
    const lead = drawings.map((d, z) => drawingRun(d, z + 1, ctx, boxText(d, ctx, lists))).join('');
    if (host) host.extras.lead = lead + (host.extras.lead ?? '');
    else {
      const p = spacer(1);
      p.extras.lead = lead;
      nodes.push(p);
    }
  });
  if (nodes[nodes.length - 1]?.kind !== 'p') nodes.push(spacer(1));

  const body = nodes.map(n => (n.kind === 'raw' ? n.xml : paraXml(n.para, n.extras, ctx, n.content))).join('');
  const documentXml = `${HEAD}<w:document ${NS}><w:body>${body}${open.sect ?? ''}</w:body></w:document>`;

  ctx.rels.add('styles', 'styles.xml');
  ctx.rels.add('settings', 'settings.xml');
  ctx.rels.add('fontTable', 'fontTable.xml');
  if (lists.used) ctx.rels.add('numbering', 'numbering.xml');

  const override = (part: string, type: string) => `<Override PartName="${part}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`;
  const types = `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`
    + '<Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="odttf" ContentType="application/vnd.openxmlformats-officedocument.obfuscatedFont"/>'
    + override('/word/document.xml', 'document.main') + override('/word/styles.xml', 'styles') + override('/word/settings.xml', 'settings') + override('/word/fontTable.xml', 'fontTable')
    + (lists.used ? override('/word/numbering.xml', 'numbering') : '') + parts.map(p => override(`/word/${p.name}`, p.type)).join('')
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>';
  // Only fonts some text ended up in.
  const used = [documentXml, ...parts.map(p => p.xml), lists.toXml(), stylesXml(defaults)].join('');
  const carried = fonts.filter(f => used.includes(`"${esc(f.name)}"`));
  const fontRels = new Relations();
  const fontFiles = carried.flatMap(f => f.files.map((file) => {
    const name = `fonts/font${fontRels.entries.length + 1}.odttf`;
    return { ...file, font: f.name, name, rel: fontRels.add('font', name) };
  }));
  const rootRels = `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>`
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>';
  return zip([
    { name: '[Content_Types].xml', data: types },
    { name: '_rels/.rels', data: rootRels },
    { name: 'docProps/core.xml', data: `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(title)}</dc:title></cp:coreProperties>` },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/_rels/document.xml.rels', data: ctx.rels.toXml() },
    { name: 'word/styles.xml', data: stylesXml(defaults) },
    { name: 'word/settings.xml', data: settingsXml(fontFiles.length > 0) },
    { name: 'word/fontTable.xml', data: fontTableXml(used, defaults, fontFiles) },
    ...(fontFiles.length ? [{ name: 'word/_rels/fontTable.xml.rels', data: fontRels.toXml() }] : []),
    ...fontFiles.map(f => ({ name: `word/${f.name}`, data: f.data })),
    ...(lists.used ? [{ name: 'word/numbering.xml', data: lists.toXml() }] : []),
    ...parts.flatMap(p => [
      { name: `word/${p.name}`, data: p.xml },
      ...(p.ctx.rels.entries.length ? [{ name: `word/_rels/${p.name}.rels`, data: p.ctx.rels.toXml() }] : []),
    ]),
    ...[...media.values()].map(m => ({ name: `word/${m.path}`, data: m.media.bytes })),
  ]);
}

/**
 * A page frame often ends in an empty table row that reaches down to the page
 * number. Word would move that row to a new page, so draw its lines instead.
 */
function openLastRow(model: PageModel, regions: Region[], bottom: number): void {
  const block = regions.at(-1)?.columns.at(-1)?.blocks.at(-1);
  if (block?.kind !== 'table') return;
  const { xs, ys, cells } = block;
  const row = ys.length - 2;
  const last = cells.filter(c => c.row + c.rowSpan - 1 >= row);
  if (row < 1 || ys[row + 1] <= bottom - 1 || ys[row] > bottom || last.some(c => c.row !== row || c.paras.length > 0 || c.pictures)) return;
  const id = Math.max(0, ...model.fills.map(f => f.id), ...model.hRules.map(r => r.id), ...model.vRules.map(r => r.id)) + 1;
  for (const c of last) {
    const [x0, x1, y0, y1] = [xs[c.col], xs[c.col + c.colSpan], ys[row], ys[row + 1]];
    const { top, bottom: under, left, right } = c.borders;
    if (c.fill) model.fills.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0, color: c.fill, alpha: 1, id: id - 1 });
    if (top) model.hRules.push({ x0, x1, y: y0, w: top.w, color: top.color, id });
    if (under) model.hRules.push({ x0, x1, y: y1, w: under.w, color: under.color, id });
    if (left) model.vRules.push({ x: x0, y0, y1, w: left.w, color: left.color, id });
    if (right) model.vRules.push({ x: x1, y0, y1, w: right.w, color: right.color, id });
  }
  block.cells = cells.filter(c => c.row !== row);
  ys.pop();
}

const spacer = (height: number, pageBreak = false): Extract<Node, { kind: 'p' }> => ({ kind: 'p', para: null, extras: { before: 0, after: 0, line: Math.max(1, height), pageBreak } });

function topOf(block: Block | undefined): number {
  if (!block) return Infinity;
  if (block.kind === 'table') return block.ys[0];
  if (block.kind === 'image') return block.picture.y;
  return block.first - ASCENT * (block.pitch || block.size * 1.2);
}

/** Exact line height for a paragraph and the space before it, given where the text above ends. */
function fitLine(p: Para, cursor: number, bottom = Infinity): { line: number; before: number } {
  // In the steps Word stores, or a page of paragraphs drifts by all the rounding.
  const step = (v: number) => tw(v) / 20;
  const line = step(lineOf(p, cursor, bottom));
  // Rows of a table grow with their text: a hair in each of them moves everything below.
  const room = Number.isFinite(bottom) ? Math.max(0, Math.floor((bottom - cursor - line * p.lines) * 20 - 1) / 20) : Infinity;
  return { line, before: Math.max(0, Math.min(room, step(p.first - ASCENT * line - cursor))) };
}

function lineOf(p: Para, cursor: number, bottom: number): number {
  if (p.pitch) return p.pitch;
  let line = p.size * 1.2;
  if (p.first + (1 - ASCENT) * line > bottom) line = Math.max(p.size * 0.95, (bottom - p.first) / (1 - ASCENT));
  return p.first - ASCENT * line < cursor ? Math.max(p.size * 0.9, (p.first - cursor) / ASCENT) : line;
}

/** Append blocks from `cursor` down; returns where they end. */
function writeBlocks(
  blocks: Block[], box: Box, cursor: number, nodes: Node[], ctx: PartContext, lists: Numbering, breakPage: boolean, start: number,
): number {
  let pageBreak = breakPage;
  const gap = topOf(blocks[0]) - cursor;
  if (nodes.length === start && gap > 0.5 && Number.isFinite(gap) && blocks[0].kind !== 'table') {
    // Space before is dropped at the top of a page: a line of that height is not.
    nodes.push(spacer(gap, pageBreak));
    cursor += Math.max(1, gap);
    pageBreak = false;
  }
  for (const block of blocks) {
    if (block.kind === 'table') {
      const gap = block.ys[0] - cursor;
      const prev = nodes.length > start ? nodes[nodes.length - 1] : null;
      if (prev?.kind === 'p' && !prev.extras.sectPr) {
        prev.extras.after += Math.max(0, gap);
        cursor += Math.max(0, gap);
      } else {
        // Two tables in a row would melt into one; a page can't start with space.
        nodes.push(spacer(gap, pageBreak));
        cursor += Math.max(1, gap);
      }
      nodes.push({ kind: 'raw', xml: tableXml(block, box, ctx, lists) });
      cursor += block.ys[block.ys.length - 1] - block.ys[0];
    } else if (block.kind === 'image') {
      const p = block.picture;
      const para = picturePara(p, box);
      const before = Math.max(0, p.y - cursor);
      nodes.push({ kind: 'p', para, extras: { before, after: 0, line: 0, pageBreak }, content: inlinePicture(p, ctx) });
      cursor += before + p.h + 0.3;
    } else {
      const { line, before } = fitLine(block, cursor);
      nodes.push({ kind: 'p', para: block, extras: { before, after: 0, line, pageBreak, numId: block.list && lists.idFor(block.list) } });
      cursor += before + line * block.lines;
    }
    pageBreak = false;
  }
  return cursor;
}

/** Paragraphs of a shape's own text, measured from its top. */
function boxText(d: Drawing, ctx: PartContext, lists: Numbering): string {
  if (d.kind !== 'shape' || !d.text) return '';
  const { table } = d as PlacedBox;
  // Word wants a paragraph after a table, however small.
  if (table) return tableXml(table, { left: d.x, right: d.x + d.w }, ctx, lists) + paraXml(null, { before: 0, after: 0, line: 1 }, ctx);
  let cursor = d.y;
  return d.text.map((p) => {
    const { line, before } = fitLine(p, cursor, d.y + d.h);
    cursor += before + line * p.lines;
    return paraXml(p, { before, after: 0, line, numId: p.list && lists.idFor(p.list) }, ctx);
  }).join('');
}

function picturePara(p: Picture, box: Box): Para {
  const off = (p.x + p.w / 2) - (box.left + box.right) / 2;
  const align: Align = Math.abs(off) < 2 && p.x - box.left > 4 ? 'center' : 'left';
  return {
    kind: 'para', inlines: [], align, indLeft: align === 'left' ? p.x - box.left : 0,
    indRight: Math.min(0, align === 'left' ? box.right - p.x - p.w - 1 : 0), firstLine: 0, tabs: [], first: 0, last: 0, pitch: 0, size: 1, lines: 1,
  };
}

function tableXml(t: Table, box: Box, ctx: PartContext, lists: Numbering): string {
  // Whole twips that add up, so columns don't creep.
  const xs = t.xs.map(tw);
  let out = `<w:tbl><w:tblPr><w:tblW w:w="${xs[xs.length - 1] - xs[0]}" w:type="dxa"/><w:tblInd w:w="${xs[0] - tw(box.left)}" w:type="dxa"/><w:tblLayout w:type="fixed"/>`
    + '<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="0" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar></w:tblPr>'
    + `<w:tblGrid>${xs.slice(1).map((x, i) => `<w:gridCol w:w="${x - xs[i]}"/>`).join('')}</w:tblGrid>`;
  for (let r = 0; r + 1 < t.ys.length; r++) {
    out += `<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="${tw(t.ys[r + 1] - t.ys[r])}" w:hRule="atLeast"/></w:trPr>`;
    for (let c = 0; c + 1 < xs.length;) {
      const cell = t.cells.find(k => k.row <= r && r < k.row + k.rowSpan && k.col === c);
      if (!cell) { out += `<w:tc><w:tcPr><w:tcW w:w="${xs[c + 1] - xs[c]}" w:type="dxa"/></w:tcPr>${paraXml(null, { before: 0, after: 0, line: 1 }, ctx)}</w:tc>`; c++; continue; }
      const first = cell.row === r;
      const lastRow = r === cell.row + cell.rowSpan - 1;
      const b = cell.borders;
      let pr = `<w:tcW w:w="${xs[c + cell.colSpan] - xs[c]}" w:type="dxa"/>`;
      if (cell.colSpan > 1) pr += `<w:gridSpan w:val="${cell.colSpan}"/>`;
      if (cell.rowSpan > 1) pr += `<w:vMerge${first ? ' w:val="restart"' : ''}/>`;
      pr += `<w:tcBorders>${borderXml('top', first ? b.top : undefined)}${borderXml('left', b.left)}${borderXml('bottom', lastRow ? b.bottom : undefined)}${borderXml('right', b.right)}</w:tcBorders>`;
      if (cell.fill) pr += `<w:shd w:val="clear" w:color="auto" w:fill="${cell.fill}"/>`;
      let content = '';
      if (first) {
        let cursor = t.ys[r] + (b.top ? b.top.w / 2 : 0);
        const bottom = t.ys[cell.row + cell.rowSpan] - (b.bottom ? b.bottom.w / 2 : 0);
        const pictures = [...(cell.pictures ?? [])].sort((p, q) => p.y - q.y);
        const place = (above: number) => {
          while (pictures.length && pictures[0].y < above) {
            const p = pictures.shift()!;
            const before = Math.max(0, p.y - cursor);
            content += paraXml(picturePara(p, { left: t.xs[c], right: t.xs[c + cell.colSpan] }), { before, after: 0, line: 0 }, ctx, inlinePicture(p, ctx));
            cursor += before + p.h + 0.3;
          }
        };
        for (const p of cell.paras) {
          place(p.first);
          const { line, before } = fitLine(p, cursor, bottom);
          content += paraXml(p, { before, after: 0, line, numId: p.list && lists.idFor(p.list) }, ctx);
          cursor += before + line * p.lines;
        }
        place(Infinity);
      }
      out += `<w:tc><w:tcPr>${pr}</w:tcPr>${content || paraXml(null, { before: 0, after: 0, line: 1 }, ctx)}</w:tc>`;
      c += cell.colSpan;
    }
    out += '</w:tr>';
  }
  return `${out}</w:tbl>`;
}

/** Art and pictures that stay where they are on the page, back to front. */
function freeDrawings(m: Running & { sideTexts?: PageModel['sideTexts']; width?: number }): Drawing[] {
  const items: Array<{ id: number; d: Drawing }> = [];
  const rect = (x: number, y: number, w: number, h: number, fill: string, fillAlpha: number, id: number) => {
    const shape: Shape = { kind: 'shape', x, y, w, h, fill, fillAlpha, strokeWidth: 0, id };
    items.push({ id, d: shape });
  };
  for (const f of m.fills) {
    // A hair of paper between a fill and the frame drawn round it shows as a pale line.
    const touch = (at: number, rules: Array<{ at: number; w: number; id: number; from: number; to: number }>, from: number, to: number) =>
      rules.find(r => r.id > f.id && Math.abs(r.at - at) < r.w / 2 + 0.3 && r.from < from + 1 && r.to > to - 1)?.at ?? at;
    const hs = m.hRules.map(h => ({ at: h.y, w: h.w, id: h.id, from: h.x0, to: h.x1 }));
    const vs = m.vRules.map(v => ({ at: v.x, w: v.w, id: v.id, from: v.y0, to: v.y1 }));
    const [x0, x1] = [touch(f.x, vs, f.y, f.y + f.h), touch(f.x + f.w, vs, f.y, f.y + f.h)];
    const [y0, y1] = [touch(f.y, hs, f.x, f.x + f.w), touch(f.y + f.h, hs, f.x, f.x + f.w)];
    rect(x0, y0, x1 - x0, y1 - y0, f.color, f.alpha, f.id);
  }
  const boxed = new Set<unknown>();
  for (const { x, y, w, h, rules, stroke, strokeWidth, id } of drawnFrames(m)) {
    rules.forEach(r => boxed.add(r));
    items.push({ id, d: { kind: 'shape', x, y, w, h, fillAlpha: 1, stroke, strokeWidth, id } });
  }
  const across = dashedLines(m.hRules.filter(h => !boxed.has(h)), h => h.x0, h => h.x1, h => h.y);
  const down = dashedLines(m.vRules.filter(v => !boxed.has(v)), v => v.y0, v => v.y1, v => v.x);
  const dashed = (r: { w: number; color: string; id: number }, dash: [number, number], x: number, y: number, w: number, h: number) =>
    items.push({ id: r.id, d: { kind: 'shape', x, y, w, h, fillAlpha: 1, stroke: r.color, strokeWidth: r.w, dash, id: r.id } });
  for (const { first, from, to, dash } of across.lines) dashed(first, dash, from, first.y, to - from, 0);
  for (const { first, from, to, dash } of down.lines) dashed(first, dash, first.x, from, 0, to - from);
  for (const h of across.rest) rect(h.x0, h.y - h.w / 2, h.x1 - h.x0, h.w, h.color, 1, h.id);
  for (const v of down.rest) rect(v.x - v.w / 2, v.y0, v.w, v.y1 - v.y0, v.color, 1, v.id);
  for (const d of [...m.shapes, ...m.pictures]) items.push({ id: d.id, d });
  items.sort((a, b) => a.id - b.id);
  const bounds = (d: Drawing) => [d.x, d.y, d.x + d.w, d.y + d.h];
  const kept = items.filter(({ d }, i) => {
    // White on bare paper shows nothing.
    if (d.kind !== 'shape' || d.fill !== 'FFFFFF' || d.stroke) return true;
    const [x0, y0, x1, y1] = bounds(d);
    return items.slice(0, i).some(({ d: o }) => { const [a, b, c, e] = bounds(o); return a < x1 && c > x0 && b < y1 && e > y0; });
  });
  return [...kept.map(k => k.d), ...(m.sideTexts ?? [])];
}

function runningXml(
  running: Running, repeats: Repeats, box: Box, type: 'header' | 'footer', page: PageModel, ctx: PartContext, lists: Numbering,
): string {
  const rows = [...running.rows].sort((a, b) => a.baseline - b.baseline).map((row): Row => {
    const n = repeats.pageNumber.get(row);
    if (!n) return row;
    const chars = row.chars.flatMap((c, i) => (i === n.from ? [{ ...c, t: PAGE_FIELD, x1: row.chars[n.to - 1].x1 }] : i > n.from && i < n.to ? [] : [c]));
    return makeRow(chars, row.baseline);
  });
  const nodes: Node[] = [];
  const paras = rows.flatMap(r => toParas([r], box));
  writeBlocks(paras, box, paras.length ? topOf(paras[0]) : 0, nodes, ctx, lists, false, 0);
  if (nodes.length === 0) nodes.push(spacer(1));
  const lead = freeDrawings(running).map((d, z) => drawingRun(d, z + 1, ctx, boxText(d, ctx, lists))).join('');
  if (nodes[0].kind === 'p') nodes[0].extras.lead = lead;
  void page;
  const tag = type === 'header' ? 'hdr' : 'ftr';
  return `${HEAD}<w:${tag} ${NS}>${nodes.map(n => (n.kind === 'raw' ? n.xml : paraXml(n.para, n.extras, ctx, n.content))).join('')}</w:${tag}>`;
}

function pageMargins(models: PageModel[], repeats: Repeats): Margins[] {
  const keyOf = (m: PageModel) => `${Math.round(m.width)}x${Math.round(m.height)}`;
  const groups = new Map<string, Margins>();
  for (const key of new Set(models.map(keyOf))) {
    const pages = models.filter(m => keyOf(m) === key);
    const [W, H] = [pages[0].width, pages[0].height];
    const rows = pages.flatMap(p => p.rows);
    const grid = pages.flatMap(p => (p.vRules.length > 1 && p.hRules.length > 1 ? p.vRules.map(v => v.x) : []));
    void grid;
    const tops = pages.flatMap(p => [...p.rows.map(r => r.baseline - r.size), ...p.hRules.filter(h => p.vRules.some(v => Math.abs(v.y0 - h.y) < 2)).map(h => h.y - 1)]);
    const bottoms = pages.flatMap(p => p.rows.map(r => r.baseline + r.size * 0.3));
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Number.isFinite(v) ? v : hi));
    const left = clamp(Math.min(...rows.map(r => r.x0)), 0, W * 0.4);
    const reach = Math.max(...rows.map(r => r.x1), 0);
    // Ragged text rarely touches the margin: assume it matches the left one.
    const right = clamp(W - reach > left && W - reach < left * 2.5 ? left : W - reach, 0, W * 0.4);
    const top = clamp(Math.min(...tops), 0, H * 0.35);
    const header = repeats.header ? topRow(repeats.header.rows) : top / 2;
    const footerTop = repeats.footer ? Math.min(...repeats.footer.rows.map(r => r.baseline - r.size)) : H;
    const footerEnd = repeats.footer ? Math.max(...repeats.footer.rows.map(r => r.baseline + r.size * 0.24)) : H - 18;
    // Leave some slack under the last line, so small differences between
    // readers never push it onto a page of its own.
    const free = H - Math.max(...bottoms, H * 0.3);
    const bottom = repeats.footer ? Math.max(H - footerTop + 2, Math.min(free - 14, 72)) : Math.min(clamp(free - 40, 14, 72), Math.max(0, free - 2));
    groups.set(key, { left, right, top, bottom, header, footer: Math.max(0, H - footerEnd) });
  }
  return models.map(m => groups.get(keyOf(m))!);
}

const topRow = (rows: Row[]) => {
  const first = [...rows].sort((a, b) => a.baseline - b.baseline)[0];
  return Math.max(0, topOf(buildPara([first], { left: 0, right: 1e4 })));
};

function bodyStyle(models: PageModel[]): Defaults {
  const count = new Map<string, number>();
  for (const m of models) for (const r of m.rows) for (const c of r.chars) {
    if (!c.t.trim() || c.style.hidden) continue;
    const key = `${c.style.size}|${c.style.font}`;
    count.set(key, (count.get(key) ?? 0) + c.t.length);
  }
  const top = [...count].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!top) return { font: 'Calibri', size: 11 };
  const [size, font] = top.split('|');
  return { font, size: Number(size) };
}

/** Give titles outline levels, so Word's navigation pane and contents lists work. */
function markHeadings(pages: Region[][], body: Defaults): void {
  const paras = pages.flatMap(p => p.flatMap(r => r.columns.flatMap(c => c.blocks)));
  const found: Para[] = [];
  paras.forEach((p, i) => {
    if (p.kind !== 'para' || p.list || p.tabs.length || p.lines > 3) return;
    const text = p.inlines.map(x => ('text' in x ? x.text : '')).join('').trim();
    const letters = p.inlines.filter(x => 'text' in x && x.text.trim());
    if (text.length < 2 || text.length > 120 || !/\p{L}/u.test(text) || letters.some(x => x.style.hidden)) return;
    const next = paras[i + 1];
    const bold = letters.every(x => x.style.bold) && p.lines === 1 && text.length < 80 && !/[.,;:]$/.test(text)
      && next && (next.kind !== 'para' || next.inlines.some(x => 'text' in x && x.text.trim() && !x.style.bold));
    if (p.size >= body.size * 1.15 || (bold && p.size >= body.size * 0.98)) found.push(p);
  });
  if (found.length > paras.length * 0.6) return;
  const sizes = [...new Set(found.map(p => p.size))].sort((a, b) => b - a);
  for (const p of found) p.heading = Math.min(3, sizes.indexOf(p.size) + 1) as 1 | 2 | 3;
}

// ─── Lists ──────────────────────────────────────────────────────────────────

class Numbering {
  private readonly abstracts: string[] = [];
  private readonly abstractIds = new Map<string, number>();
  private readonly nums: string[] = [];
  private readonly active = new Map<string, { id: number; next: number }>();

  constructor(private readonly defaults: Defaults) {}

  get used(): boolean { return this.nums.length > 0; }

  idFor(list: ListInfo): number {
    let { kind, value } = list;
    // "v" after "iv" is a number; on its own it could be a letter.
    const letter = String.fromCharCode(96 + value);
    if (/Letter$/.test(kind) && /[ivx]/.test(letter)) {
      const romanKind = kind === 'lowerLetter' ? 'lowerRoman' : 'upperRoman';
      const worth = { i: 1, v: 5, x: 10 }[letter]!;
      if (this.active.get(this.key({ ...list, kind: romanKind }))?.next === worth) { kind = romanKind; value = worth; }
    } else if (/Roman$/.test(kind) && value === 1) {
      const letterKind = kind === 'lowerRoman' ? 'lowerLetter' : 'upperLetter';
      if (this.active.get(this.key({ ...list, kind: letterKind }))?.next === 9) { kind = letterKind; value = 9; }
    }
    const item = { ...list, kind, value };
    const key = this.key(item);
    const current = this.active.get(key);
    if (current && (kind === 'bullet' || current.next === value)) {
      current.next = value + 1;
      return current.id;
    }
    const style = runProps(list.style, this.defaults, list.format);
    const shape = `${kind}|${list.format}|${style}`;
    let abstract = this.abstractIds.get(shape);
    if (abstract === undefined) {
      abstract = this.abstracts.length;
      this.abstractIds.set(shape, abstract);
      this.abstracts.push(`<w:abstractNum w:abstractNumId="${abstract}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${kind}"/>`
        + `<w:lvlText w:val="${esc(list.format)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="360" w:hanging="360"/></w:pPr>${style}</w:lvl></w:abstractNum>`);
    }
    const id = this.nums.length + 1;
    this.nums.push(`<w:num w:numId="${id}"><w:abstractNumId w:val="${abstract}"/>${kind === 'bullet' ? '' : `<w:lvlOverride w:ilvl="0"><w:startOverride w:val="${value}"/></w:lvlOverride>`}</w:num>`);
    this.active.set(key, { id, next: value + 1 });
    return id;
  }

  private key(l: ListInfo): string {
    return `${l.kind}|${l.format}|${Math.round(l.markerX / 3)}`;
  }

  toXml(): string {
    return `${HEAD}<w:numbering ${NS}>${this.abstracts.join('')}${this.nums.join('')}</w:numbering>`;
  }
}

// ─── Fixed parts ────────────────────────────────────────────────────────────

function stylesXml(d: Defaults): string {
  const font = esc(d.font);
  const half = Math.round(d.size * 2);
  const heading = (n: number) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:outlineLvl w:val="${n - 1}"/></w:pPr></w:style>`;
  return `${HEAD}<w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:eastAsia="${font}" w:cs="${font}"/><w:color w:val="000000"/><w:sz w:val="${half}"/><w:szCs w:val="${half}"/><w:lang w:val="en-US" w:eastAsia="en-US" w:bidi="hi-IN"/></w:rPr></w:rPrDefault>`
    + '<w:pPrDefault><w:pPr><w:widowControl w:val="0"/><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    + '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>'
    + '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>'
    + `${heading(1)}${heading(2)}${heading(3)}</w:styles>`;
}

const settingsXml = (fonts: boolean) => `${HEAD}<w:settings ${NS}><w:zoom w:percent="100"/>${fonts ? '<w:embedTrueTypeFonts/><w:saveSubsetFonts/>' : ''}<w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`;

function fontTableXml(xml: string, d: Defaults, files: Array<{ font: string; slot: string; key: string; rel: string }>): string {
  const names = new Set([esc(d.font), ...[...xml.matchAll(/w:ascii="([^"]+)"/g)].map(m => m[1])]);
  const slots = ['Regular', 'Bold', 'Italic', 'BoldItalic'];
  return `${HEAD}<w:fonts ${NS}>${[...names].map(n => {
    const other = otherName(n);
    const own = files.filter(f => esc(f.font) === n).sort((a, b) => slots.indexOf(a.slot) - slots.indexOf(b.slot));
    return `<w:font w:name="${n}">${other ? `<w:altName w:val="${other}"/>` : ''}${own.map(f => `<w:embed${f.slot} r:id="${f.rel}" w:fontKey="${f.key}"/>`).join('')}</w:font>`;
  }).join('')}</w:fonts>`;
}
