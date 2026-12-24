import { bboxFromPoints, type BoundingBox } from '../common/geometry.js';

/** A line of text split where it leaves a wide gap: the cells of a row. */
type Row = { top: number; bottom: number; cells: Array<{ x0: number; x1: number }> };

const midY = (b: BoundingBox) => b.y + b.height / 2;

/** Rows of cells inside `area`, top row first, read from the words on the page. */
export function textRows(words: Array<{ bbox: BoundingBox; text: string }>, area: BoundingBox): Row[] {
  const inside = words
    .filter((w) => w.text.trim())
    .map((w) => w.bbox)
    .filter((b) => {
      const cx = b.x + b.width / 2;
      return cx >= area.x - 1 && cx <= area.x + area.width + 1 && midY(b) >= area.y - 1 && midY(b) <= area.y + area.height + 1;
    })
    .sort((a, b) => midY(b) - midY(a));
  const lines: BoundingBox[][] = [];
  for (const b of inside) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(midY(line[0]!) - midY(b)) <= Math.max(2, line[0]!.height * 0.5)) line.push(b);
    else lines.push([b]);
  }
  return lines.map((line) => {
    line.sort((a, b) => a.x - b.x);
    const cells: Row['cells'] = [];
    for (const b of line) {
      const last = cells[cells.length - 1];
      if (last && b.x - last.x1 <= b.height * 1.1) last.x1 = Math.max(last.x1, b.x + b.width);
      else cells.push({ x0: b.x, x1: b.x + b.width });
    }
    return { top: Math.max(...line.map((b) => b.y + b.height)), bottom: Math.min(...line.map((b) => b.y)), cells };
  });
}

/** Positions between the columns, from the rows with the usual number of cells. */
export function columnSeparators(rows: Row[]): number[] | null {
  const counts = new Map<number, number>();
  for (const r of rows) if (r.cells.length > 1) counts.set(r.cells.length, (counts.get(r.cells.length) ?? 0) + 1);
  const usual = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0];
  if (!usual) return null;
  const spans = rows
    .filter((r) => r.cells.length === usual)
    .flatMap((r) => r.cells)
    .sort((a, b) => a.x0 - b.x0);
  const separators: number[] = [];
  let reach = spans[0]!.x1;
  for (const s of spans) {
    if (s.x0 - reach >= 3) separators.push((reach + s.x0) / 2);
    reach = Math.max(reach, s.x1);
  }
  return separators.length >= usual - 1 ? separators : null;
}

/**
 * The part of a block of text that really is a table: titles, letterheads and
 * notes above and below it don't keep to its columns.
 */
export function tableArea(rows: Row[]): BoundingBox | null {
  const separators = columnSeparators(rows);
  if (!separators) return null;
  const crosses = (r: Row) => r.cells.some((c) => separators.some((x) => c.x0 < x - 1 && c.x1 > x + 1));
  let from = 0;
  let to = rows.length;
  while (from < to && (rows[from]!.cells.length === 1 || crosses(rows[from]!))) from++;
  while (to > from && rows[to - 1]!.cells.length === 1) {
    const last = rows[to - 1]!;
    const gap = to > 1 ? rows[to - 2]!.bottom - last.top : Infinity;
    // A single cell close below is the second line of the last row.
    if (!crosses(last) && gap < (last.top - last.bottom) * 0.8) break;
    to--;
  }
  const kept = rows.slice(from, to);
  if (kept.filter((r) => r.cells.length > 1).length < 2) return null;
  return bboxFromPoints(
    kept.flatMap((r) => r.cells.flatMap((c) => [{ x: c.x0, y: r.bottom }, { x: c.x1, y: r.top }])),
  );
}
