/**
 * Pages that Word can't flow the way the PDF has them: forms, posters, notes
 * beside the text. `strain` works out beforehand how far text would end up from
 * its place; where that is too far, `placedPage` puts every block in a text box
 * (tables included) at exactly the spot it has on the page.
 */

import { makeRow } from './collect';
import { picturesInCells } from './labels';
import type { Block, Box, PageModel, Para, Region, Row, Shape, Table } from './model';
import { markerOf, naturalWidth, toParas } from './paragraphs';
import { ruledTables } from './tables';

/** Space a paragraph takes and where its text starts, as `writeBlocks` will set it. */
export type Fit = (p: Para, cursor: number, bottom?: number) => { line: number; before: number };

const letters = (p: Para) => p.inlines.reduce((n, i) => n + ('text' in i ? i.text.trim().length : 0), 0);

/** Lines the paragraph would need beyond those it has, going by the fonts' own widths. */
function extraLines(p: Para, box: Box): number {
  const text = p.inlines.flatMap(i => ('text' in i ? [...i.text].map(t => ({ t, x0: 0, x1: 0, style: i.style })) : []));
  if (p.tabs.length || p.inlines.some(i => 'tab' in i) || text.some(c => !(c.style.face ?? c.style.fit))) return 0;
  const room = box.right - box.left - p.indLeft - p.indRight;
  if (room <= 0) return 1;
  // The spaces lines end with take no room.
  const width = naturalWidth(text) + p.firstLine - (p.lines - 1) * p.size * 0.28;
  return Math.max(0, Math.ceil((width - 0.6) / room) - p.lines);
}

/** How much taller each row of a table gets than in the PDF. */
export function tableGrowth(t: Table, fit: Fit): number[] {
  const grow = t.ys.slice(1).map(() => 0);
  for (const cell of t.cells) {
    let cursor = t.ys[cell.row] + (cell.borders.top?.w ?? 0) / 2;
    const last = cell.row + cell.rowSpan;
    const bottom = t.ys[last];
    const box = { left: t.xs[cell.col], right: t.xs[cell.col + cell.colSpan] };
    for (const p of cell.paras) {
      const { line, before } = fit(p, cursor, bottom - (cell.borders.bottom?.w ?? 0) / 2);
      cursor += before + line * (p.lines + extraLines(p, box));
    }
    grow[last - 1] = Math.max(grow[last - 1], cursor - bottom);
  }
  return grow.map(g => (g > 0.06 ? g : 0));
}

export interface Strain { /** Share of the text that would not be where it belongs. */ off: number; /** Lowest point reached. */ end: number }

export function strain(regions: Region[], top: number, fit: Fit): Strain {
  let total = 0;
  let off = 0;
  let end = top;
  let cursor = top;
  const say = (n: number, drift: number) => { total += n; if (drift > 3) off += n; };
  const topOf = (b: Block | undefined) => (!b ? Infinity : b.kind === 'table' ? b.ys[0] : b.kind === 'image' ? b.picture.y : b.first - b.size);
  for (const region of regions) {
    let lowest = cursor;
    const start = region.columns.length > 1 ? Math.max(cursor, Math.min(...region.columns.map(c => topOf(c.blocks[0])))) : cursor;
    for (const { blocks, box } of region.columns) {
      let at = Number.isFinite(start) ? start : cursor;
      for (const b of blocks) {
        if (b.kind === 'para') {
          const { line, before } = fit(b, at);
          const base = at + before + line * 0.8;
          const extra = extraLines(b, box);
          say(letters(b), Math.abs(base - b.first) + (extra > 0 ? 10 : 0));
          at += before + line * (b.lines + extra);
        } else if (b.kind === 'image') {
          say(1, at - b.picture.y);
          at = Math.max(at, b.picture.y) + b.picture.h + 0.3;
        } else {
          const drift = at - b.ys[0];
          const grow = tableGrowth(b, fit);
          let more = Math.max(0, drift);
          b.ys.slice(1).forEach((_, r) => {
            for (const c of b.cells) if (c.row === r) say(c.paras.reduce((n, p) => n + letters(p), 0), more + (grow[r] > 2 ? 10 : 0));
            more += grow[r];
          });
          at = b.ys[b.ys.length - 1] + more;
        }
      }
      lowest = Math.max(lowest, at);
    }
    cursor = lowest;
    end = Math.max(end, cursor);
  }
  return { off: total ? off / total : 0, end };
}

/** A text box on the page: paragraphs, or one table. */
export interface PlacedBox extends Shape { table?: Table }

/** Every block at its own place. `whole` is the page as read; `fit` decides which tables stay tables. */
export function placedPage(whole: PageModel, fit: Fit): { model: PageModel; boxes: PlacedBox[] } {
  const model = copyOf(whole);
  const found = ruledTables(model).map(t => t.table);
  picturesInCells(model, found);
  const boxes: PlacedBox[] = [];
  for (const t of found) {
    const [x0, x1, y0, y1] = [t.xs[0], t.xs[t.xs.length - 1], t.ys[0], t.ys[t.ys.length - 1]];
    const worst = tableGrowth(t, fit).reduce((a, b) => a + b, 0);
    if (worst <= Math.max(1.5, (y1 - y0) * 0.004)) {
      boxes.push({ kind: 'shape', x: x0, y: y0, w: x1 - x0, h: y1 - y0, fillAlpha: 1, strokeWidth: 0, id: 0, text: [], table: t });
      continue;
    }
    // Back to lines and words, each where it was.
    const inside = (x: number, y: number) => x > x0 - 2 && x < x1 + 2 && y > y0 - 2 && y < y1 + 2;
    const restore = <T,>(now: T[], all: T[], at: (o: T) => [number, number]) => { for (const o of all) if (!now.includes(o) && inside(...at(o))) now.push(o); };
    restore(model.hRules, whole.hRules, h => [(h.x0 + h.x1) / 2, h.y]);
    restore(model.vRules, whole.vRules, v => [v.x, (v.y0 + v.y1) / 2]);
    restore(model.fills, whole.fills, f => [f.x + f.w / 2, f.y + f.h / 2]);
    restore(model.pictures, whole.pictures, p => [p.x + p.w / 2, p.y + p.h / 2]);
    model.rows = model.rows.filter(r => !whole.rows.some(o => o !== r && Math.abs(o.baseline - r.baseline) < 0.01 && o.x0 < r.x1 && o.x1 > r.x0 && inside((o.x0 + o.x1) / 2, o.baseline)));
    restore(model.rows, whole.rows, r => [(r.x0 + r.x1) / 2, r.baseline]);
  }
  model.rows.sort((a, b) => a.baseline - b.baseline || a.x0 - b.x0);
  for (const rows of blocksOf(model)) boxes.push(textBox(rows));
  model.rows = [];
  return { model, boxes };
}

export const copyOf = (m: PageModel): PageModel => ({
  ...m, rows: [...m.rows], hRules: [...m.hRules], vRules: [...m.vRules], fills: [...m.fills], shapes: [...m.shapes], pictures: m.pictures.map(p => p), sideTexts: [...m.sideTexts],
});

/** Lines that read on below each other, column by column. */
function blocksOf(model: PageModel): Row[][] {
  const pieces: Row[] = model.rows.flatMap((row) => {
    const cuts = [...row.pieces];
    // A bullet belongs to the text beside it.
    const marker = markerOf(row);
    if (marker && cuts.length > 1 && cuts[0][1] <= marker.body) cuts.splice(0, 2, [cuts[0][0], cuts[1][1]]);
    return cuts.length < 2 ? [row] : cuts.map(([a, b]) => makeRow(row.chars.slice(a, b), row.baseline));
  });
  const blocks: Array<{ rows: Row[]; x0: number; x1: number }> = [];
  for (const p of pieces) {
    const home = blocks.find((b) => {
      const last = b.rows[b.rows.length - 1];
      const step = p.baseline - last.baseline;
      if (step < last.size * 0.75 || step > last.size * 1.95 || Math.abs(p.size - last.size) > last.size * 0.12) return false;
      if (b.rows.length > 1 && Math.abs(step - (last.baseline - b.rows[b.rows.length - 2].baseline)) > last.size * 0.12) return false;
      if (Math.min(b.x1, p.x1) - Math.max(b.x0, p.x0) < Math.min(b.x1 - b.x0, p.x1 - p.x0) * 0.5) return false;
      const near = (u: number, v: number) => Math.abs(u - v) < Math.max(1.5, p.size * 0.15);
      const indent = Math.abs(p.x0 - last.x0) < p.size * 4.5 && p.x1 - p.x0 > p.size * 12 && last.x1 - last.x0 > p.size * 12;
      if (!near(p.x0, last.x0) && !near(p.x1, last.x1) && !near(p.x0 + p.x1, last.x0 + last.x1) && !indent) return false;
      return !model.hRules.some(h => h.y > last.baseline + 1 && h.y < p.baseline - p.size * 0.5 && h.x0 < p.x1 && h.x1 > p.x0);
    });
    if (home) {
      home.rows.push(p);
      home.x0 = Math.min(home.x0, p.x0);
      home.x1 = Math.max(home.x1, p.x1);
    } else blocks.push({ rows: [p], x0: p.x0, x1: p.x1 });
  }
  return blocks.map(b => b.rows);
}

function textBox(rows: Row[]): PlacedBox {
  const left = Math.min(...rows.map(r => r.x0));
  const right = Math.max(...rows.map(r => r.x1));
  const [first, last] = [rows[0], rows[rows.length - 1]];
  const y = first.baseline - first.size * 1.05;
  // Lines never wrap for want of a hair: the box is a little wider than its text.
  const box = { left, right: right + (rows.length > 1 ? 1 : Math.max(4, (right - left) * 0.06)) };
  return {
    kind: 'shape', x: left, y, w: box.right - left, h: last.baseline + last.size * 0.45 - y, fillAlpha: 1, strokeWidth: 0, id: 0,
    text: toParas(rows, { left, right: rows.length > 1 ? right : box.right }, rows.length > 1 ? {} : { align: 'left' }),
  };
}
