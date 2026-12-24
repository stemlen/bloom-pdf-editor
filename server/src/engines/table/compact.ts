import type { LogicalCell, LogicalTable } from './types.js';

/** Too low to hold a line of text. */
const THIN = 8;

/**
 * Drop rows and columns that no text starts in: double lines, frames and
 * cells drawn slightly apart all add such slots. A full row or column of empty
 * boxes, as on a form to fill in, stays.
 */
export function dropEmptySlots(input: LogicalTable): LogicalTable {
  const table = { ...input, cells: alignTops(input) };
  const keepRow = table.rows.map((row, r) =>
    table.cells.some((c) => c.rowIndex === r && c.text.trim()) ||
    isBlankLine(table, row.height, table.columns.length, (c) => (c.rowIndex === r && c.rowSpan === 1 ? c.colSpan : 0)));
  const keepCol = table.columns.map((col, i) =>
    table.cells.some((c) => c.colIndex === i && c.text.trim()) ||
    isBlankLine(table, col.width, table.rows.length, (c) => (c.colIndex === i && c.colSpan === 1 ? c.rowSpan : 0)));
  if (keepRow.every(Boolean) && keepCol.every(Boolean)) return table;

  const before = (keep: boolean[], i: number) => keep.slice(0, i).filter(Boolean).length;
  const cells = table.cells
    .map((c) => ({
      ...c,
      rowIndex: before(keepRow, c.rowIndex),
      colIndex: before(keepCol, c.colIndex),
      rowSpan: before(keepRow, c.rowIndex + c.rowSpan) - before(keepRow, c.rowIndex),
      colSpan: before(keepCol, c.colIndex + c.colSpan) - before(keepCol, c.colIndex),
    }))
    .filter((c) => c.rowSpan > 0 && c.colSpan > 0);
  return {
    ...table,
    cells,
    rows: table.rows
      .filter((_, r) => keepRow[r])
      .map((row, r) => ({
        ...row,
        rowIndex: r,
        childIds: cells.filter((c) => c.rowIndex === r).map((c) => c.id),
      })),
    columns: table.columns.filter((_, i) => keepCol[i]).map((col, i) => ({ ...col, colIndex: i })),
  };
}

/**
 * Boxes of one row drawn a few points higher or lower than each other start in
 * the same row.
 */
function alignTops(table: LogicalTable): LogicalCell[] {
  let cells = table.cells.map((c) => ({ ...c }));
  const top = (c: LogicalCell) => c.bbox.y + c.bbox.height;
  const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.min(a1, b1) - Math.max(a0, b0);
  const texts = cells.filter((c) => c.text.trim()).sort((a, b) => a.rowIndex - b.rowIndex);
  for (const cell of texts) {
    const partner = texts.find(
      (o) =>
        o.rowIndex < cell.rowIndex &&
        top(o) - top(cell) < THIN &&
        overlap(o.bbox.y, top(o), cell.bbox.y, top(cell)) >= Math.min(o.bbox.height, cell.bbox.height) * 0.5,
    );
    if (!partner) continue;
    const from = partner.rowIndex;
    const covered = cells.filter(
      (c) =>
        c !== cell &&
        overlap(c.colIndex, c.colIndex + c.colSpan, cell.colIndex, cell.colIndex + cell.colSpan) > 0 &&
        overlap(c.rowIndex, c.rowIndex + c.rowSpan, from, cell.rowIndex) > 0,
    );
    if (covered.some((c) => c.text.trim())) continue;
    cells = cells.filter((c) => !covered.includes(c));
    cell.rowSpan += cell.rowIndex - from;
    cell.rowIndex = from;
  }
  return cells;
}

/** Two or more empty cells side by side, all the way across, big enough to write in. */
function isBlankLine(
  table: LogicalTable,
  size: number,
  slots: number,
  spanOf: (cell: LogicalTable['cells'][number]) => number,
): boolean {
  const spans = table.cells.map(spanOf).filter((n) => n > 0);
  return size >= THIN && spans.length >= 2 && spans.reduce((a, b) => a + b, 0) === slots;
}
