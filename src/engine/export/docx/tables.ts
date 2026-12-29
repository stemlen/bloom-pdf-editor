/** Ruled tables: connected horizontal and vertical lines around text. */

import { blendOnWhite, makeRow } from './collect';
import type { Border, Cell, FillRect, HRule, PageModel, Para, Row, Table, VRule } from './model';
import { toParas } from './paragraphs';

const TOL = 2.2;

export interface FoundTable { table: Table; rows: Set<Row> }

export function ruledTables(model: PageModel): FoundTable[] {
  const { hRules: hs, vRules: vs } = model;
  const parent = [...hs, ...vs].map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const join = (a: number, b: number) => { parent[find(a)] = find(b); };
  hs.forEach((h, i) => {
    vs.forEach((v, j) => {
      if (v.x >= h.x0 - TOL && v.x <= h.x1 + TOL && h.y >= v.y0 - TOL && h.y <= v.y1 + TOL) join(i, hs.length + j);
    });
    for (let k = i + 1; k < hs.length; k++) {
      if (Math.abs(hs[k].y - h.y) < 1 && hs[k].x0 <= h.x1 + TOL && hs[k].x1 >= h.x0 - TOL) join(i, k);
    }
  });
  vs.forEach((v, i) => {
    for (let k = i + 1; k < vs.length; k++) {
      if (Math.abs(vs[k].x - v.x) < 1 && vs[k].y0 <= v.y1 + TOL && vs[k].y1 >= v.y0 - TOL) join(hs.length + i, hs.length + k);
    }
  });
  const groups = new Map<number, { h: HRule[]; v: VRule[] }>();
  [...hs, ...vs].forEach((r, i) => {
    const g = groups.get(find(i)) ?? { h: [], v: [] };
    groups.set(find(i), g);
    if ('y' in r) g.h.push(r as HRule);
    else g.v.push(r as VRule);
  });

  const out: FoundTable[] = [];
  // Large grids first: a box inside a cell belongs to that cell.
  const area = (g: { h: HRule[] }) => (Math.max(...g.h.map(r => r.x1), 0) - Math.min(...g.h.map(r => r.x0), 0)) * (Math.max(...g.h.map(r => r.y), 0) - Math.min(...g.h.map(r => r.y), 0));
  for (const g of [...groups.values()].filter(x => x.h.length > 1 && x.v.length > 0).sort((a, b) => area(b) - area(a))) {
    const found = gridTable(g.h, g.v, model, out);
    if (found) out.push(found);
  }
  return out;
}

function cluster(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const out: number[][] = [];
  for (const v of sorted) {
    const last = out[out.length - 1];
    if (last && v - last[last.length - 1] < TOL + 0.4) last.push(v);
    else out.push([v]);
  }
  return out.map(c => c.reduce((s, v) => s + v, 0) / c.length);
}

/** Share of [a, b] covered by the given intervals. */
function coverage(a: number, b: number, parts: Array<[number, number]>): number {
  let covered = 0;
  let at = a;
  for (const [p, q] of parts.sort((x, y) => x[0] - y[0])) {
    const from = Math.max(at, p);
    const to = Math.min(b, q);
    if (to > from) { covered += to - from; at = to; }
  }
  return covered / Math.max(0.01, b - a);
}

function gridTable(hs: HRule[], vs: VRule[], model: PageModel, earlier: FoundTable[]): FoundTable | null {
  const xs = cluster([...vs.map(v => v.x), Math.min(...hs.map(h => h.x0)), Math.max(...hs.map(h => h.x1))]);
  const ys = cluster([...hs.map(h => h.y), Math.min(...vs.map(v => v.y0)), Math.max(...vs.map(v => v.y1))]);
  const [nx, ny] = [xs.length - 1, ys.length - 1];
  if (nx < 1 || ny < 1 || nx * ny < 2 || nx > 60) return null;
  const top = ys[0];
  const bottom = ys[ny];

  const taken = new Set(earlier.flatMap(t => [...t.rows]));
  const rows = model.rows.filter(r => !taken.has(r) && r.baseline - r.size * 0.3 > top && r.baseline - r.size * 0.3 < bottom
    && r.x1 > xs[0] - 1 && r.x0 < xs[nx] + 1);
  // Text beside the grid shares the baseline but not the table.
  if (rows.length === 0) return null;

  // A line may stop a little short, but not bridge a narrow gap between two boxes.
  const slack = (a: number, b: number) => Math.min(1, (b - a) * 0.1);
  const hEdge = (r: number, c: number): Border | undefined => {
    const on = hs.filter(h => Math.abs(h.y - ys[r]) < TOL && h.x1 > xs[c] && h.x0 < xs[c + 1]);
    return coverage(xs[c], xs[c + 1], on.map(h => [h.x0 - slack(xs[c], xs[c + 1]), h.x1 + slack(xs[c], xs[c + 1])])) > 0.6 ? strongest(on, dashes(on.map(h => [h.x0, h.x1]))) : undefined;
  };
  const vEdge = (r: number, c: number): Border | undefined => {
    const on = vs.filter(v => Math.abs(v.x - xs[c]) < TOL && v.y1 > ys[r] && v.y0 < ys[r + 1]);
    return coverage(ys[r], ys[r + 1], on.map(v => [v.y0 - slack(ys[r], ys[r + 1]), v.y1 + slack(ys[r], ys[r + 1])])) > 0.6 ? strongest(on, dashes(on.map(v => [v.y0, v.y1]))) : undefined;
  };
  const H = Array.from({ length: ny + 1 }, (_, r) => Array.from({ length: nx }, (_, c) => hEdge(r, c)));
  const V = Array.from({ length: ny }, (_, r) => Array.from({ length: nx + 1 }, (_, c) => vEdge(r, c)));

  const fills = model.fills.filter(f => f.x > xs[0] - 3 && f.x + f.w < xs[nx] + 3 && f.y > top - 3 && f.y + f.h < bottom + 3);
  const fillOf = (r: number, c: number): FillRect | undefined => [...fills].reverse().find(f =>
    f.x < xs[c] + 2.5 && f.x + f.w > xs[c + 1] - 2.5 && f.y < ys[r] + 2.5 && f.y + f.h > ys[r + 1] - 2.5);

  // A line under part of a merged cell is drawn by the cells it belongs to, not carried on over the rest.
  const across = (r: number, c: number, span: number): Border | undefined => {
    const parts = H[r].slice(c, c + span);
    return r === 0 || r === ny || parts.every(Boolean) ? parts.find(Boolean) : undefined;
  };

  // Cells with nothing drawn between them are one merged cell, if they form a rectangle.
  const cells: Cell[] = [];
  const done = new Set<number>();
  for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
    if (done.has(r * nx + c)) continue;
    let colSpan = 1;
    const fill = fillOf(r, c);
    const open = (rr: number, cc: number) => !done.has(rr * nx + cc) && fillOf(rr, cc)?.color === fill?.color;
    while (c + colSpan < nx && !V[r][c + colSpan] && open(r, c + colSpan)) colSpan++;
    let rowSpan = 1;
    grow: while (r + rowSpan < ny) {
      for (let k = c; k < c + colSpan; k++) {
        if (H[r + rowSpan][k] || !open(r + rowSpan, k) || (k > c && V[r + rowSpan][k])) break grow;
      }
      // Both sides have to continue, or it is a different row.
      if (!!V[r][c] !== !!V[r + rowSpan][c] || !!V[r][c + colSpan] !== !!V[r + rowSpan][c + colSpan]) break;
      rowSpan++;
    }
    for (let rr = r; rr < r + rowSpan; rr++) for (let cc = c; cc < c + colSpan; cc++) done.add(rr * nx + cc);
    cells.push({
      row: r, col: c, rowSpan, colSpan, fill: fill && blendOnWhite(fill.color, fill.alpha), paras: [],
      borders: { top: across(r, c, colSpan), bottom: across(r + rowSpan, c, colSpan), left: V[r][c], right: V[r][c + colSpan] },
    });
  }
  if (cells.length < 2) return null;

  // Hand out the text, cutting rows where a cell edge runs through them.
  const used = new Set<Row>();
  const inCell = new Map<Cell, Row[]>();
  const outside: Row[] = [];
  for (const row of rows) {
    const mid = row.baseline - row.size * 0.3;
    const parts = new Map<Cell | null, typeof row.chars>();
    for (const ch of row.chars) {
      const x = (ch.x0 + ch.x1) / 2;
      const cell = cells.find(k => x >= xs[k.col] && x < xs[k.col + k.colSpan] && mid >= ys[k.row] && mid < ys[k.row + k.rowSpan]) ?? null;
      parts.set(cell, [...(parts.get(cell) ?? []), ch]);
    }
    used.add(row);
    for (const [cell, chars] of parts) {
      if (!chars.some(c => c.t.trim())) continue;
      const part = makeRow(chars, row.baseline);
      if (cell) inCell.set(cell, [...(inCell.get(cell) ?? []), part]);
      else outside.push(part);
    }
  }
  // Mostly empty grids are charts or decoration.
  if (inCell.size < Math.max(1, Math.min(cells.length * 0.3, 4)) || (inCell.size === 1 && cells.length > 4)) return null;

  for (const cell of cells) {
    const box = { left: xs[cell.col], right: xs[cell.col + cell.colSpan] };
    cell.paras = toParas((inCell.get(cell) ?? []).sort((a, b) => a.baseline - b.baseline), box, { cell: true });
  }
  alignColumns(cells, nx);

  model.rows = [...model.rows.filter(r => !used.has(r)), ...outside].sort((a, b) => a.baseline - b.baseline);
  model.hRules = model.hRules.filter(h => !hs.includes(h) && !(h.y > top && h.y < bottom && h.x0 > xs[0] - 2 && h.x1 < xs[nx] + 2 
    // Drawn twice, not a box inside a cell that ends at the same height.
    && coverage(h.x0, h.x1, hs.filter(o => Math.abs(o.y - h.y) < 1).map(o => [o.x0, o.x1])) > 0.9));
  model.vRules = model.vRules.filter(v => !vs.includes(v));
  model.fills = model.fills.filter(f => !fills.includes(f) || !cells.some(c => f.x < xs[c.col] + 2.5 && f.x + f.w > xs[c.col + c.colSpan] - 2.5
    && f.y < ys[c.row] + 2.5 && f.y + f.h > ys[c.row + c.rowSpan] - 2.5));
  return { table: { kind: 'table', xs, ys, cells }, rows: used };
}

/** Many short bits with gaps between them. */
function dashes(parts: Array<[number, number]>): boolean {
  if (parts.length < 6) return false;
  const sorted = [...parts].sort((a, b) => a[0] - b[0]);
  return sorted.filter(([a], i) => i > 0 && a - sorted[i - 1][1] > 0.2).length >= sorted.length * 0.8 - 1;
}

const strongest = (rules: Array<{ w: number; color: string; id: number }>, dashed = false): Border | undefined => {
  // Of lines equally thick, the one drawn last is the one you see.
  const r = [...rules].sort((a, b) => (Math.abs(a.w - b.w) > 0.1 ? b.w - a.w : b.id - a.id))[0];
  return r && { w: r.w, color: r.color, ...(dashed ? { dashed } : {}) };
};

/** Settle doubtful cells by the way their column is set. */
function alignColumns(cells: Cell[], columns: number): void {
  for (let c = 0; c < columns; c++) {
    const paras = cells.filter(k => k.col === c && k.colSpan === 1).map(k => k.paras).filter(p => p.length === 1 && p[0].lines === 1).map(p => p[0]);
    const count = (a: Para['align']) => paras.filter(p => p.align === a).length;
    if (paras.length < 3) continue;
    const lefts = new Set(paras.filter(p => p.align === 'left').map(p => Math.round(p.indLeft)));
    // Same left edge in most rows: a stray "centred" cell is a coincidence.
    if (count('left') >= paras.length * 0.6 && lefts.size === 1) {
      for (const p of paras) {
        if (p.align === 'left' || !lefts.has(Math.round(p.cellPads?.[0] ?? NaN))) continue;
        p.align = 'left';
        p.indLeft = p.cellPads![0];
        p.indRight = 0;
      }
    }
  }
}
