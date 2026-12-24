import type { BoundingBox } from '../common/geometry.js';
import type { TableGrid } from './types.js';

/** Grid slots that form one cell because no ruling line separates them. */
export interface CellRegion {
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
}

type Word = { bbox: BoundingBox };

/**
 * The cells of a ruled table. The grid holds every line's position, but a line
 * need not cross the whole table: slots without a line between them are one
 * cell. Row 0 is the top row.
 */
export function ruledRegions(grid: TableGrid, words: Word[]): CellRegion[] {
  const cols = grid.xs.length - 1;
  const rows = grid.ys.length - 1;
  const ys = [...grid.ys].sort((a, b) => b - a);
  const at = (r: number, c: number) => r * cols + c;

  /** Share of `from`–`to` covered by lines at `position`. */
  const covered = (orientation: 'h' | 'v', position: number, from: number, to: number): boolean => {
    const parts = grid.lines
      .filter((l) => l.orientation === orientation && Math.abs(l.position - position) <= 3.5)
      .map((l) => [Math.max(from, l.start), Math.min(to, l.end)] as const)
      .filter(([a, b]) => b > a)
      .sort((a, b) => a[0] - b[0]);
    let sum = 0;
    let reach = from;
    for (const [a, b] of parts) {
      if (b <= reach) continue;
      sum += b - Math.max(a, reach);
      reach = b;
    }
    return sum >= (to - from) * 0.5;
  };

  const parent = Array.from({ length: rows * cols }, (_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (c + 1 < cols && !covered('v', grid.xs[c + 1]!, ys[r + 1]!, ys[r]!)) {
        parent[find(at(r, c + 1))] = find(at(r, c));
      }
      if (r + 1 < rows && !covered('h', ys[r + 1]!, grid.xs[c]!, grid.xs[c + 1]!)) {
        parent[find(at(r + 1, c))] = find(at(r, c));
      }
    }
  }

  const groups = new Map<number, CellRegion & { slots: number }>();
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const root = find(at(r, c));
      const g = groups.get(root);
      if (!g) {
        groups.set(root, { row: r, col: c, rowSpan: 1, colSpan: 1, slots: 1 });
        continue;
      }
      const right = Math.max(g.col + g.colSpan, c + 1);
      g.col = Math.min(g.col, c);
      g.colSpan = right - g.col;
      g.rowSpan = r + 1 - g.row;
      g.slots++;
    }
  }

  const out: CellRegion[] = [];
  for (const [root, { slots, ...g }] of groups) {
    if (slots === g.rowSpan * g.colSpan) {
      out.push(...splitAtGaps(g, grid.xs, ys, words));
      continue;
    }
    // Not a rectangle, so not one cell: keep what is joined within each row.
    for (let r = g.row; r < g.row + g.rowSpan; r++) {
      let run: CellRegion | null = null;
      for (let c = g.col; c < g.col + g.colSpan; c++) {
        if (find(at(r, c)) !== root) {
          run = null;
        } else if (run) {
          run.colSpan++;
        } else {
          run = { row: r, col: c, rowSpan: 1, colSpan: 1 };
          out.push(run);
        }
      }
    }
  }
  return out.flatMap((g) => (g.colSpan > 1 ? splitAtGaps(g, grid.xs, ys, words) : [g]));
}

/**
 * Some tables rule their columns in the heading only. Where text leaves a clear
 * gap at such a column, the cells below are separate all the same.
 */
function splitAtGaps(g: CellRegion, xs: number[], ys: number[], words: Word[]): CellRegion[] {
  if (g.colSpan === 1) return [g];
  const left = xs[g.col]!;
  const right = xs[g.col + g.colSpan]!;
  const top = ys[g.row]!;
  const bottom = ys[g.row + g.rowSpan]!;
  const lines: BoundingBox[][] = [];
  for (const { bbox } of words) {
    const cx = bbox.x + bbox.width / 2;
    const cy = bbox.y + bbox.height / 2;
    if (cx < left || cx > right || cy < bottom || cy > top) continue;
    const line = lines.find((l) => Math.abs(l[0]!.y + l[0]!.height / 2 - cy) <= bbox.height * 0.5);
    if (line) line.push(bbox);
    else lines.push([bbox]);
  }
  const out: CellRegion[] = [];
  let start = g.col;
  for (let c = g.col + 1; c < g.col + g.colSpan; c++) {
    const x = xs[c]!;
    let gap = false;
    let crossed = false;
    for (const line of lines) {
      const before = Math.max(...line.filter((b) => b.x + b.width / 2 < x).map((b) => b.x + b.width));
      const after = Math.min(...line.filter((b) => b.x + b.width / 2 >= x).map((b) => b.x));
      if (before > x + 1 || after < x - 1) crossed = true;
      else if (Number.isFinite(before) && Number.isFinite(after)) {
        if (after - before > line[0]!.height * 1.5) gap = true;
        else crossed = true;
      }
    }
    if (gap && !crossed) {
      out.push({ ...g, col: start, colSpan: c - start });
      start = c;
    }
  }
  out.push({ ...g, col: start, colSpan: g.col + g.colSpan - start });
  return out;
}
