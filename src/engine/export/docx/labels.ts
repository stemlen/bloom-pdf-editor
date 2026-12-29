/** Things that belong together stay together: words in a small box, a picture in a table cell. */

import { makeRow } from './collect';
import type { FillRect, HRule, PageModel, Shape, Table, VRule } from './model';
import { toParas } from './paragraphs';

export interface Frame { x: number; y: number; w: number; h: number; rules: Array<HRule | VRule>; stroke: string; strokeWidth: number; id: number }

/** Four lines drawn as one box. */
export function drawnFrames(m: { hRules: HRule[]; vRules: VRule[] }): Frame[] {
  const out: Frame[] = [];
  const same = (a: number, b: number) => Math.abs(a - b) < 0.5;
  for (const id of new Set(m.hRules.map(h => h.id))) {
    const [hs, vs] = [m.hRules.filter(h => h.id === id), m.vRules.filter(v => v.id === id)];
    if (hs.length !== 2 || vs.length !== 2) continue;
    const [top, bottom] = hs.sort((a, b) => a.y - b.y);
    const [left, right] = vs.sort((a, b) => a.x - b.x);
    if (![top, bottom].every(h => same(h.x0, left.x) && same(h.x1, right.x)) || ![left, right].every(v => same(v.y0, top.y) && same(v.y1, bottom.y))) continue;
    if ([bottom, left, right].some(r => r.color !== top.color || !same(r.w, top.w))) continue;
    out.push({ x: left.x, y: top.y, w: right.x - left.x, h: bottom.y - top.y, rules: [top, bottom, left, right], stroke: top.color, strokeWidth: top.w, id });
  }
  return out;
}

/**
 * Words in a small filled or framed box ("Aadhaar", "PAID") become the text of
 * that box. Set apart, box and words part ways wherever a reader's lines are a
 * little taller. Call it once the tables have taken their lines and text.
 */
export function boxedLabels(model: PageModel): void {
  const frames = drawnFrames(model);
  const near = (a: { x: number; y: number; w: number; h: number }, b: typeof a) =>
    Math.abs(a.x - b.x) < 2 && Math.abs(a.y - b.y) < 2 && Math.abs(a.x + a.w - b.x - b.w) < 2 && Math.abs(a.y + a.h - b.y - b.h) < 2;
  const boxes: Array<{ fill?: FillRect; frame?: Frame }> = model.fills.map(fill => ({ fill, frame: frames.find(f => near(f, fill)) }));
  for (const frame of frames) if (!boxes.some(b => b.frame === frame)) boxes.push({ frame });

  // The box drawn last lies on top: it is the one the words are in.
  for (const { fill, frame } of boxes.sort((a, b) => (b.fill ?? b.frame!).id - (a.fill ?? a.frame!).id)) {
    const { x, y, w, h } = frame ?? fill!;
    if (w > model.width * 0.4) continue;
    const inside = (c: { x0: number; x1: number }, base: number, size: number) =>
      c.x0 > x - 1 && c.x1 < x + w + 1 && base < y + h && base - size * 0.6 > y;
    const hit = model.rows.flatMap((row) => {
      const chars = row.chars.filter(c => inside(c, row.baseline, row.size));
      return chars.some(c => c.t.trim()) ? [{ row, chars }] : [];
    });
    if (hit.length === 0 || hit.length > 3) continue;
    const size = Math.max(...hit.map(t => t.row.size));
    // Panels with room to spare are backgrounds. Words that reach over the edge aren't in the box.
    if (h > size * (hit.length * 1.6 + 2.2)) continue;
    if (hit.some(({ row, chars }) => row.chars.some(c => c.t.trim() && !chars.includes(c) && c.x1 > x - row.size * 0.2 && c.x0 < x + w + row.size * 0.2))) continue;

    const rows = hit.map(({ row, chars }) => makeRow(chars, row.baseline));
    const shape: Shape = {
      kind: 'shape', x, y, w, h, fill: fill?.color, fillAlpha: fill?.alpha ?? 1, stroke: frame?.stroke, strokeWidth: frame?.strokeWidth ?? 0,
      id: Math.max(fill?.id ?? 0, frame?.id ?? 0), text: toParas(rows, { left: x, right: x + w }, { cell: true }),
    };
    model.shapes.push(shape);
    model.rows = model.rows.flatMap((row) => {
      const found = hit.find(t => t.row === row);
      if (!found) return [row];
      const rest = row.chars.filter(c => !found.chars.includes(c));
      return rest.some(c => c.t.trim()) ? [makeRow(rest, row.baseline)] : [];
    });
    model.fills = model.fills.filter(f => f !== fill);
    model.hRules = model.hRules.filter(r => !frame?.rules.includes(r));
    model.vRules = model.vRules.filter(r => !frame?.rules.includes(r));
  }
}

/** Pictures with a table cell to themselves go in it, and move with it. */
export function picturesInCells(model: PageModel, tables: Table[]): void {
  const boxes = tables.flatMap(t => t.cells.map(cell => ({ cell, x0: t.xs[cell.col], x1: t.xs[cell.col + cell.colSpan], y0: t.ys[cell.row], y1: t.ys[cell.row + cell.rowSpan] })))
    .sort((a, b) => (a.x1 - a.x0) * (a.y1 - a.y0) - (b.x1 - b.x0) * (b.y1 - b.y0));
  const meets = (p: { y: number; h: number }, top: number, bottom: number) => top < p.y + p.h - 1 && bottom > p.y + 1;
  const over = (p: { x: number; y: number; w: number; h: number }, o: typeof p) => meets(p, o.y, o.y + o.h) && o.x < p.x + p.w - 1 && o.x + o.w > p.x + 1;
  model.pictures = model.pictures.filter((p) => {
    if (p.behind || p.rotation || p.flipV) return true;
    const home = boxes.find(b => p.x > b.x0 - 0.5 && p.x + p.w < b.x1 + 0.5 && p.y > b.y0 - 0.5 && p.y + p.h < b.y1 + 0.5);
    if (!home) return true;
    const { cell } = home;
    if (cell.paras.some(t => meets(p, t.first - t.size * 0.8, t.last + t.size * 0.2))) return true;
    if ([...model.pictures, ...model.shapes, ...model.fills].some(o => o !== p && over(p, o)) || cell.pictures?.some(o => meets(p, o.y, o.y + o.h))) return true;
    cell.pictures = [...(cell.pictures ?? []), p];
    return false;
  });
}

/** Rows of little dashes, each drawn on its own, back as one dashed line. */
export function dashedLines<T extends { id: number; w: number; color: string }>(
  rules: T[], from: (r: T) => number, to: (r: T) => number, at: (r: T) => number,
): { lines: Array<{ first: T; from: number; to: number; dash: [number, number] }>; rest: T[] } {
  const lines: Array<{ first: T; from: number; to: number; dash: [number, number] }> = [];
  const rest: T[] = [];
  const groups = new Map<string, T[]>();
  for (const r of rules) {
    const key = `${Math.round(at(r) * 10)}|${Math.round(r.w * 10)}|${r.color}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => from(a) - from(b));
    for (let i = 0; i < group.length;) {
      const on = to(group[i]) - from(group[i]);
      const off = group[i + 1] ? from(group[i + 1]) - to(group[i]) : 0;
      let j = i;
      while (off > 0.2 && on < 14 && off < 14 && group[j + 1] && Math.abs(from(group[j + 1]) - to(group[j]) - off) < 0.35
        // The last dash can be cut short.
        && (Math.abs(to(group[j + 1]) - from(group[j + 1]) - on) < 0.35 || !group[j + 2])) j++;
      if (j - i >= 5) lines.push({ first: group[i], from: from(group[i]), to: to(group[j]), dash: [on, off] });
      else rest.push(...group.slice(i, j + 1));
      i = j + 1;
    }
  }
  return { lines, rest };
}
