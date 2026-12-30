/** Split a page into full-width text, columns, side-by-side blocks and tables. */

import { makeRow } from './collect';
import type { Align, Block, Border, Box, Cell, PageModel, Picture, Region, Row, Table } from './model';
import { buildPara, markerOf, toParas } from './paragraphs';
import type { FoundTable } from './tables';

interface Item {
  spans: Array<[number, number]>;
  top: number;
  bottom: number;
  size: number;
  row?: Row;
  table?: Table;
  picture?: Picture;
}

const rowItem = (row: Row): Item => {
  const spans = row.pieces.map(([a, b]): [number, number] => [row.chars[a].x0, Math.max(...row.chars.slice(a, b).map(c => c.x1))]);
  const marker = markerOf(row);
  // A bullet belongs to the text beside it.
  if (marker && spans.length > 1 && row.pieces[0][1] <= marker.body) spans.splice(0, 2, [spans[0][0], spans[1][1]]);
  return { spans, top: row.baseline - row.size * 0.75, bottom: row.baseline + row.size * 0.22, size: row.size, row };
};

export function layoutPage(model: PageModel, tables: FoundTable[], margins: Box): Region[] {
  const items: Item[] = model.rows.map(rowItem);
  for (const { table } of tables) {
    items.push({ spans: [[table.xs[0], table.xs[table.xs.length - 1]]], top: table.ys[0], bottom: table.ys[table.ys.length - 1], size: 10, table });
  }
  // A picture with nothing beside or over it sits in the text; others float.
  const placed = new Set<Picture>();
  for (const p of model.pictures) {
    if (p.behind || p.rotation || p.flipV || p.h < 12) continue;
    const clash = items.some(i => i.top < p.y + p.h - 1 && i.bottom > p.y + 1 && !(i.spans.every(s => s[0] > p.x + p.w + 6 || s[1] < p.x - 6) && !i.table && columnar(items, p)))
      || model.pictures.some(o => o !== p && o.y < p.y + p.h - 1 && o.y + o.h > p.y + 1)
      || model.shapes.some(s => s.y < p.y + p.h - 1 && s.y + s.h > p.y + 1 && s.x < p.x + p.w && s.x + s.w > p.x)
      || model.fills.some(f => f.y < p.y + p.h - 1 && f.y + f.h > p.y + 1 && f.x < p.x + p.w && f.x + f.w > p.x);
    if (clash || p.x < margins.left - 3 || p.x + p.w > margins.right + 3) continue;
    placed.add(p);
    items.push({ spans: [[p.x, p.x + p.w]], top: p.y, bottom: p.y + p.h, size: 10, picture: p });
  }
  model.pictures = model.pictures.filter(p => !placed.has(p));
  items.sort((a, b) => a.top - b.top);

  const regions: Region[] = [];
  const full = (blocks: Block[]) => {
    const last = regions[regions.length - 1];
    if (last && last.columns.length === 1) last.columns[0].blocks.push(...blocks);
    else regions.push({ columns: [{ box: margins, blocks: [...blocks] }], top: 0, bottom: 0 });
  };
  walk(items, margins, model, full, (columns, top, bottom) => regions.push({ columns, top, bottom }));
  return regions;
}

/** Text set in columns: a picture there has text beside it that is not wrapped around it. */
function columnar(items: Item[], p: Picture): boolean {
  const beside = items.filter(i => i.row && i.top < p.y + p.h && i.bottom > p.y);
  const above = items.filter(i => i.row && i.bottom <= p.y + 1 && i.spans[0][0] < p.x + p.w && i.spans[0][1] > p.x);
  return beside.length > 3 && above.length > 2;
}

type OnColumns = (columns: Region['columns'], top: number, bottom: number) => void;

function walk(items: Item[], box: Box, model: PageModel, emit: (b: Block[]) => void, onColumns: OnColumns | null): void {
  let flow: Row[] = [];
  const ruled = (a: number, b: number) => model.hRules.some(h => h.y > a + 1 && h.y < b - 2 && h.x1 - h.x0 > (box.right - box.left) * 0.4
    && h.x0 < box.right && h.x1 > box.left);
  const flush = () => {
    if (flow.length) emit(toParas(flow, box, { ruled }));
    flow = [];
  };
  const single = (item: Item) => {
    if (item.row) { flow.push(item.row); return; }
    flush();
    if (item.table) emit([item.table]);
    if (item.picture) emit([{ kind: 'image', picture: item.picture }]);
  };

  for (let i = 0; i < items.length;) {
    const run = findRun(items, i);
    if (!run) { single(items[i]); i++; continue; }
    const { items: members, gutters } = run;
    const edges = [box.left, ...gutters.map(g => (g[0] + g[1]) / 2), box.right];
    const sideOf = (x: number) => { let s = 0; while (s + 1 < edges.length - 1 && x >= edges[s + 1]) s++; return s; };
    const sides: Item[][] = edges.slice(1).map(() => []);
    for (const m of members) {
      if (!m.row) { sides[sideOf((m.spans[0][0] + m.spans[0][1]) / 2)].push(m); continue; }
      const parts = new Map<number, Row['chars']>();
      for (const c of m.row.chars) {
        const s = sideOf((c.x0 + c.x1) / 2);
        parts.set(s, [...(parts.get(s) ?? []), c]);
      }
      for (const [s, chars] of parts) if (chars.some(c => c.t.trim())) sides[s].push(rowItem(makeRow(chars, m.row.baseline)));
    }
    if (sides.some(s => s.length === 0)) { single(items[i]); i++; continue; }

    if (onColumns && isProse(sides)) {
      flush();
      const columns = sides.map((side, s) => {
        const inner: Box = {
          left: s === 0 ? box.left : Math.min(...side.map(x => x.spans[0][0])),
          right: s === sides.length - 1 ? box.right : Math.max(...side.map(x => x.spans[x.spans.length - 1][1])),
        };
        const blocks: Block[] = [];
        walk(side, inner, model, b => blocks.push(...b), null);
        return { box: inner, blocks };
      });
      onColumns(columns, Math.min(...members.map(m => m.top)), Math.max(...members.map(m => m.bottom)));
      i += members.length;
      continue;
    }

    const paired = members.filter(m => m.row && new Set(m.row.chars.filter(c => c.t.trim()).map(c => sideOf((c.x0 + c.x1) / 2))).size > 1).length;
    if (run.misaligned) {
      flush();
      emit([sideBySide(sides, edges, model)]);
      i += members.length;
    } else if (members.every(m => m.row) && paired >= members.length * 0.6 && (paired >= 3 || (paired >= 2 && sides.length >= 3))) {
      flush();
      emit([alignedTable(members.map(m => m.row!), edges, model)]);
      i += members.length;
    } else {
      single(items[i]);
      i++;
    }
  }
  flush();
}

/** Consecutive items that leave the same vertical gap free. */
function findRun(items: Item[], from: number): { items: Item[]; gutters: Array<[number, number]>; misaligned: boolean } | null {
  const first = items[from];
  const minGap = (size: number) => Math.max(7, size * 0.85);
  let gutters: Array<[number, number]> = [];
  for (let k = 1; k < first.spans.length; k++) gutters.push([first.spans[k - 1][1], first.spans[k][0]]);
  let misaligned = false;
  const second = items[from + 1];
  if (gutters.length === 0) {
    if (!second || second.top > first.bottom + first.size) return null;
    const [a, b] = [first.spans[0], second.spans[0]].sort((p, q) => p[0] - q[0]);
    const far = first.spans[0][0] < second.spans[0][0] ? second.spans[0] : second.spans[second.spans.length - 1];
    void far;
    if (b[0] - a[1] < minGap(first.size)) return null;
    gutters = [[a[1], b[0]]];
    misaligned = true;
  }
  let end = from + 1;
  let lastPaired = from;
  let bottom = first.bottom;
  for (; end < items.length; end++) {
    const item = items[end];
    if (item.top - bottom > Math.max(item.size * 2.2, 16)) break;
    let next = gutters;
    for (const [x0, x1] of item.spans) {
      next = next.flatMap(([a, b]): Array<[number, number]> => {
        if (x1 <= a || x0 >= b) return [[a, b]];
        const parts: Array<[number, number]> = [];
        if (x0 > a) parts.push([a, x0]);
        if (x1 < b) parts.push([x1, b]);
        return parts;
      });
    }
    next = next.filter(([a, b]) => b - a >= minGap(item.size)
      // Something has to be on both sides of a gutter.
      && [...items.slice(from, end + 1)].some(i => i.spans.some(s => s[1] <= a + 0.5)) && items.slice(from, end + 1).some(i => i.spans.some(s => s[0] >= b - 0.5)));
    if (next.length === 0) break;
    if (next.length < gutters.length && end - lastPaired > 3) break;
    const overlaps = item.top < bottom - item.size * 0.35;
    if (overlaps) misaligned = true;
    gutters = next;
    if (item.spans.length > 1 || overlaps) lastPaired = end;
    bottom = Math.max(bottom, item.bottom);
  }
  // Rows after the last side-by-side one: only the rest of a column stays.
  let last = lastPaired;
  const pitch = (a: Item, b: Item) => b.bottom - a.bottom;
  while (last + 1 < end && last > from && pitch(items[last], items[last + 1]) < items[last].size * 1.7
    && items[last + 1].spans.length === 1 && lastPaired - from >= 4) last++;
  const members = items.slice(from, last + 1);
  if (members.length < 2) return null;
  // Gutters could only be this wide because of rows now left out: measure again.
  const wide = gutters.map(([a, b]): [number, number] => {
    const mid = (a + b) / 2;
    const l = Math.max(...members.flatMap(m => m.spans.filter(s => s[1] <= mid).map(s => s[1])), -Infinity);
    const r = Math.min(...members.flatMap(m => m.spans.filter(s => s[0] >= mid).map(s => s[0])), Infinity);
    return [l, r];
  }).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
  const unique = wide.filter((g, i) => i === 0 || g[0] > wide[i - 1][0] + 1);
  return unique.length ? { items: members, gutters: unique, misaligned } : null;
}

function isProse(sides: Item[][]): boolean {
  if (sides.length > 4) return false;
  return sides.every((side) => {
    const rows = side.flatMap(i => (i.row ? [i.row] : []));
    if (rows.length < 4) return false;
    const width = Math.max(...rows.map(r => r.x1)) - Math.min(...rows.map(r => r.x0));
    const words = rows.map(r => r.chars.map(c => c.t).join('').trim().split(/\s+/).length).sort((a, b) => a - b);
    const filled = rows.filter(r => r.x1 - r.x0 > width * 0.8).length;
    return width > 90 && words[words.length >> 1] >= 4 && filled >= rows.length * 0.5;
  });
}

/** Blocks with their own line spacing next to each other: a table without borders. */
function sideBySide(sides: Item[][], edges: number[], model: PageModel): Table {
  const top = Math.min(...sides.flat().map(i => i.top - i.size * 0.2));
  const bottom = Math.max(...sides.flat().map(i => i.bottom));
  const cells: Cell[] = sides.map((side, col) => {
    const box = { left: edges[col], right: edges[col + 1] };
    const rows = side.flatMap(i => (i.row ? [i.row] : [])).sort((a, b) => a.baseline - b.baseline);
    // Blocks flush with the right edge are set to it.
    const x1 = Math.max(...rows.map(r => r.x1), -Infinity);
    const flush = rows.length > 1 && rows.every(r => Math.abs(r.x1 - x1) < 1.2) && rows.some(r => Math.abs(r.x0 - rows[0].x0) > 3);
    return { row: 0, col, rowSpan: 1, colSpan: 1, borders: {}, paras: toParas(rows, box, flush ? { align: 'right' } : {}) };
  });
  void model;
  return { kind: 'table', xs: edges, ys: [top, bottom], cells };
}

/** Rows of short texts lined up in columns. */
function alignedTable(rows: Row[], edges: number[], model: PageModel): Table {
  const n = edges.length - 1;
  const grid: Row[][][] = [];
  const bases: number[] = [];
  let previous: Row | null = null;
  for (const row of rows) {
    const parts: Row['chars'][] = Array.from({ length: n }, () => []);
    for (const c of row.chars) {
      const x = (c.x0 + c.x1) / 2;
      let s = 0;
      while (s + 1 < n && x >= edges[s + 1]) s++;
      parts[s].push(c);
    }
    const cells = parts.map(p => (p.some(c => c.t.trim()) ? [makeRow(p, row.baseline)] : []));
    // A tight row without a first cell carries on the cells above it.
    if (previous && cells[0].length === 0 && row.baseline - previous.baseline < row.size * 1.45 && grid.length
      && cells.filter(c => c.length).length < grid[grid.length - 1].filter(c => c.length).length) {
      cells.forEach((c, s) => grid[grid.length - 1][s].push(...c));
    } else {
      grid.push(cells);
      bases.push(row.baseline - row.size * 0.98);
    }
    previous = row;
  }
  const last = rows[rows.length - 1];
  const ys = [...bases, last.baseline + last.size * 0.35];
  const width = edges[n] - edges[0];
  const lines: Array<Border | undefined> = ys.map(() => undefined);
  const inRange = model.hRules.filter(h => h.y > ys[0] - rows[0].size && h.y < ys[ys.length - 1] + last.size
    && h.x1 - h.x0 > width * 0.5);
  for (const rule of inRange) {
    const k = ys.reduce((best, y, i) => (Math.abs(y - rule.y) < Math.abs(ys[best] - rule.y) ? i : best), 0);
    if (lines[k] || Math.abs(ys[k] - rule.y) > rows[0].size * 1.1) continue;
    lines[k] = { w: rule.w, color: rule.color };
    ys[k] = rule.y;
    model.hRules.splice(model.hRules.indexOf(rule), 1);
  }
  const aligns = Array.from({ length: n }, (_, c): Align => {
    const col = grid.flatMap(r => r[c]);
    const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
    if (col.length < 2) return 'left';
    const l = spread(col.map(r => r.x0));
    const r = spread(col.map(x => x.x1));
    const m = spread(col.map(x => (x.x0 + x.x1) / 2));
    if (l <= 1.5) return 'left';
    // Neither edge lines up: each keeps its own indent.
    return r <= 1.5 ? 'right' : m <= 1.5 ? 'center' : 'left';
  });
  const cells = grid.flatMap((r, i) => r.map((content, col): Cell => ({
    row: i, col, rowSpan: 1, colSpan: 1,
    borders: { top: lines[i], bottom: lines[i + 1] },
    paras: content.map(x => buildPara([x], { left: edges[col], right: edges[col + 1] }, { align: aligns[col] })),
  })));
  return { kind: 'table', xs: edges, ys, cells };
}
