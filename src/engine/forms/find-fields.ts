/**
 * Finds where a printed form wants an answer: ruled lines, empty boxes and
 * table cells, tick squares, letter boxes and rows of underscores. Each gets
 * the name printed beside it. Nothing is changed; the caller adds the fields.
 */

import { collectPage } from '../export/docx/collect';
import type { Char, PageModel, Row } from '../export/docx/model';
import type { PDFDocumentData, PDFRectangle } from '../types';
import type { NewField } from './build-fields';
import { cleanFieldName } from './build-fields';
import { detectFormFieldsOnPage } from './detect-fields';

/** Page points from the top-left corner. */
interface Area { x0: number; y0: number; x1: number; y1: number }
interface HLine { x0: number; x1: number; y: number; id: number }
interface VLine { y0: number; y1: number; x: number }
interface Found {
  kind: 'text' | 'checkbox' | 'radio';
  area: Area;
  /** The printed space; the label is looked for around it. */
  from: 'line' | 'box' | 'blank' | 'cell';
  label?: string;
  cells?: number;
  multiline?: boolean;
  date?: boolean;
}

const w = (a: Area) => a.x1 - a.x0;
const h = (a: Area) => a.y1 - a.y0;
const overlapX = (a: { x0: number; x1: number }, b: { x0: number; x1: number }) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
const overlapY = (a: Area, b: Area) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
const covers = (a: Area, b: Area) => Math.max(0, overlapX(a, b)) * Math.max(0, overlapY(a, b));

const BOX_GLYPHS = /[\u2610\u25a1\u25a2\u274f\u2750\u2751\u2752\u25fb\u25fd\u2b1c]/;
const RING_GLYPHS = /[\u25cb\u25ef\u2b58\u274d]/;
const FILLER = /[_\u2026.\u2025]/;

const DATE = /\b(date|d\.?\s?o\.?\s?b\.?|birth\s?day|dated)(?![a-z])|दिनांक|तिथि|तारीख/i;
const SIGN = /\b(signature|signatory|signed|sign here|sign)\b|हस्ताक्षर/i;

// ─── Reading the page ───────────────────────────────────────────────────────

const isInk = (c: Char) => !!c.t.trim() && !c.style.hidden;
const textOf = (chars: Char[]) => chars.map(c => c.t).join('').replace(/\s+/g, ' ').trim();
const rowArea = (r: Row): Area => ({ x0: r.x0, x1: r.x1, y0: r.baseline - r.size * 0.75, y1: r.baseline + r.size * 0.2 });

/** Letters inside an area, by where their middles are. */
function lettersIn(rows: Row[], a: Area): Array<{ row: Row; chars: Char[] }> {
  return rows.flatMap((row) => {
    const mid = row.baseline - row.size * 0.3;
    if (mid < a.y0 || mid > a.y1) return [];
    const chars = row.chars.filter(c => isInk(c) && (c.x0 + c.x1) / 2 > a.x0 && (c.x0 + c.x1) / 2 < a.x1);
    return chars.length ? [{ row, chars: row.chars.slice(row.chars.indexOf(chars[0]), row.chars.indexOf(chars[chars.length - 1]) + 1) }] : [];
  });
}

/** Join rules that continue each other: tables are often drawn cell by cell. */
function joinLines(model: PageModel): { hs: HLine[]; vs: VLine[] } {
  const hs: HLine[] = [];
  for (const r of [...model.hRules].sort((a, b) => a.y - b.y || a.x0 - b.x0)) {
    const last = hs.findLast(l => Math.abs(l.y - r.y) < 1.2 && r.x0 <= l.x1 + 1.2 && r.x1 >= l.x0 - 1.2);
    if (last) { last.x0 = Math.min(last.x0, r.x0); last.x1 = Math.max(last.x1, r.x1); } else hs.push({ x0: r.x0, x1: r.x1, y: r.y, id: r.id });
  }
  const vs: VLine[] = [];
  for (const r of [...model.vRules].sort((a, b) => a.x - b.x || a.y0 - b.y0)) {
    const last = vs.findLast(l => Math.abs(l.x - r.x) < 1.2 && r.y0 <= l.y1 + 1.2 && r.y1 >= l.y0 - 1.2);
    if (last) { last.y0 = Math.min(last.y0, r.y0); last.y1 = Math.max(last.y1, r.y1); } else vs.push({ y0: r.y0, y1: r.y1, x: r.x });
  }
  return { hs, vs };
}

const unique = (values: number[]) => values.sort((a, b) => a - b).filter((v, i, all) => i === 0 || v - all[i - 1] > 1.2);

/** The smallest boxes the rules enclose. */
function enclosed(hs: HLine[], vs: VLine[]): Area[] {
  const slack = 1.8;
  const ys = unique(hs.map(l => l.y));
  const out: Area[] = [];
  for (const left of vs) {
    const spans = ys.filter(y => y > left.y0 - slack && y < left.y1 + slack);
    const rights = vs.filter(v => v.x > left.x + 3 && v.y1 > left.y0 && v.y0 < left.y1).sort((a, b) => a.x - b.x);
    for (let i = 0; i + 1 < spans.length; i++) {
      const top = hs.find(l => Math.abs(l.y - spans[i]) < 1.2 && l.x0 < left.x + slack && l.x1 > left.x + 3);
      if (!top) continue;
      const right = rights.find(v => v.y0 < spans[i] + slack && v.y1 > spans[i] + 3);
      if (!right || top.x1 < right.x - slack) continue;
      // The box ends at the first rule that runs all the way across it.
      const bottom = spans.slice(i + 1).find(y => y - spans[i] > 3 && hs.some(l => Math.abs(l.y - y) < 1.2 && l.x0 < left.x + slack && l.x1 > right.x - slack));
      if (bottom == null || right.y1 < bottom - slack || left.y1 < bottom - slack) continue;
      out.push({ x0: left.x, x1: right.x, y0: spans[i], y1: bottom });
    }
  }
  return out;
}

/** Boxes and rings drawn with curves: one shape can hold a whole row of them. */
function curved(model: PageModel): { rings: Area[]; boxes: Area[] } {
  const rings: Area[] = [];
  const boxes: Area[] = [];
  for (const shape of model.shapes) {
    if (!shape.path) continue;
    if (shape.fill && shape.fill !== 'FFFFFF' && !(shape.stroke && light(shape.fill))) continue;
    const subs: Array<typeof shape.path> = [];
    for (const s of shape.path) {
      if (s.type === 'M' || !subs.length) subs.push([]);
      subs[subs.length - 1].push(s);
    }
    for (const sub of subs) {
      const curves = sub.filter(s => s.type === 'C').length;
      const ends = sub.filter(s => s.points.length).map(s => s.points.slice(-2));
      if (curves < 2 || ends.length < 4) continue;
      const xs = ends.map(p => p[0]);
      const ys = ends.map(p => p[1]);
      const a: Area = { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
      if (Math.hypot(ends[0][0] - ends[ends.length - 1][0], ends[0][1] - ends[ends.length - 1][1]) > 1 && !sub.some(s => s.type === 'Z')) continue;
      const lines = sub.filter(s => s.type === 'L').length;
      if (lines <= 1 && curves >= 4 && Math.abs(w(a) - h(a)) < 1.5) rings.push(a);
      // Rounded corners: every point sits close to the box's edge.
      else if (lines >= 3 && ends.every(([x, y]) => Math.min(x - a.x0, a.x1 - x, y - a.y0, a.y1 - y) < 2.5)) boxes.push(a);
    }
  }
  return { rings, boxes };
}

const light = (color: string) => [0, 2, 4].every(i => parseInt(color.slice(i, i + 2), 16) > 215);

// ─── Finding places ─────────────────────────────────────────────────────────

function blanksInText(rows: Row[]): Found[] {
  const out: Found[] = [];
  for (const row of rows) {
    // One letter per character, so places in the string are places in the row.
    const s = row.chars.map(c => (c.t.length === 1 ? c.t : 'x')).join('');
    const area = (from: number, to: number): Area => ({
      x0: row.chars[from].x0, x1: row.chars[to - 1].x1, y0: row.baseline - Math.max(12, row.size * 1.15), y1: row.baseline + row.size * 0.22,
    });
    const square = (kind: 'checkbox' | 'radio', x: number, size: number) => {
      const mid = row.baseline - row.size * 0.36;
      out.push({ kind, from: 'blank', area: { x0: x - size / 2, x1: x + size / 2, y0: mid - size / 2, y1: mid + size / 2 } });
    };
    const used: Array<[number, number]> = [];
    const take = (re: RegExp, make: (m: RegExpExecArray) => Omit<Found, 'area' | 'from'> | null) => {
      for (const m of s.matchAll(re)) {
        const [from, to] = [m.index, m.index + m[0].length];
        if (used.some(([a, b]) => from < b && to > a)) continue;
        const found = make(m as RegExpExecArray);
        if (!found) continue;
        used.push([from, to]);
        out.push({ ...found, area: area(from, to), from: 'blank' });
      }
    };
    take(/_{2,}\s*[/.-]\s*_{2,}\s*[/.-]\s*_{2,}/g, () => ({ kind: 'text', date: true }));
    take(/_{3,}(?:\s?_{2,})*/g, () => ({ kind: 'text' }));
    // Dots lead to a page number in a contents list; there is nothing to fill in.
    take(/(?:\.\s?){8,}|\u2026{3,}/g, m => (/^\s*[\divxlc]+\s*$/i.test(s.slice(m.index + m[0].length)) ? null : { kind: 'text' }));
    for (const m of s.matchAll(/\[\s{1,4}\]/g)) {
      const { x0, x1 } = area(m.index, m.index + m[0].length);
      square('checkbox', (x0 + x1) / 2, row.size * 0.8);
    }
    row.chars.forEach((c, i) => {
      const ring = RING_GLYPHS.test(c.t) && row.chars.filter(o => RING_GLYPHS.test(o.t)).length > 1;
      if (!BOX_GLYPHS.test(c.t) && !ring) return;
      square(ring ? 'radio' : 'checkbox', (c.x0 + c.x1) / 2, Math.min(c.x1 - c.x0, row.size));
    });
  }
  return out;
}

/** Lines to write on, that aren't part of a box. `art` is what's drawn: a chart's axis has bars standing on it. */
function ruledLines(art: Area[], hs: HLine[], cells: Area[], vs: VLine[], rows: Row[], pageWidth: number): Found[] {
  const free = hs.filter(l => l.x1 - l.x0 >= 28
    && !cells.some(c => (Math.abs(c.y0 - l.y) < 2 || Math.abs(c.y1 - l.y) < 2) && overlapX(c, l) > 3)
    && !vs.some(v => v.x > l.x0 - 2 && v.x < l.x1 + 2 && v.y0 < l.y - 3 && v.y1 > l.y + 3));
  const out: Found[] = [];
  for (const l of free) {
    const len = l.x1 - l.x0;
    // How much empty paper there is above the line.
    let room = 40;
    for (const r of rows) {
      if (r.baseline > l.y + 1.5 || !r.chars.some(c => isInk(c) && !FILLER.test(c.t) && c.x1 > l.x0 + 3 && c.x0 < l.x1 - 3)) continue;
      room = Math.min(room, l.y - r.baseline - r.size * 0.22);
    }
    for (const o of hs) if (o !== l && o.y < l.y - 2 && overlapX(o, l) > 3) room = Math.min(room, l.y - o.y - 1);
    if (room < 8 || art.some(a => overlapX(a, l) > 1 && a.y0 < l.y - 4 && a.y1 > l.y - 8)) continue;

    const beside = rows.find(r => Math.abs(r.baseline - l.y) < Math.max(6, r.size * 0.6) && r.chars.some(c => isInk(c) && c.x1 <= l.x0 + 3 && l.x0 - c.x1 < 160));
    const under = rows.find(r => r.baseline > l.y + 4 && r.baseline < l.y + r.size * 1.7 + 4
      && r.pieces.some(([a, b]) => captionOf(r.chars.slice(a, b), l)));
    const stack = free.filter(o => Math.abs(o.x0 - l.x0) < 3 && Math.abs(o.x1 - l.x1) < 3);
    const gaps = stack.map(o => Math.abs(o.y - l.y)).filter(g => g > 11 && g < 42);
    const separator = len > pageWidth * 0.62;
    if (!beside && !(under && room >= 12 && !separator) && !(gaps.length && (stack.length > 2 || !separator))) continue;
    const size = beside?.size ?? under?.size ?? 11;
    // People sign larger than they write.
    const signs = [beside, under].some(r => r && SIGN.test(textOf(r.chars.filter(c => c.x0 > l.x0 - 120 && c.x1 < l.x1 + 20))));
    out.push({ kind: 'text', from: 'line', area: { x0: l.x0, x1: l.x1, y0: l.y - Math.min(room, signs ? 34 : Math.max(14, size * 1.6)), y1: l.y } });
  }
  return out;
}

/** Small print under a line that says what goes on it: short, and centred on the line or starting with it. */
function captionOf(chars: Char[], line: { x0: number; x1: number }): boolean {
  const ink = chars.filter(isInk);
  if (!ink.length || ink.length > 45) return false;
  const [a, b] = [ink[0].x0, ink[ink.length - 1].x1];
  const len = line.x1 - line.x0;
  return b - a < len * 1.25 && (Math.abs((a + b) / 2 - (line.x0 + line.x1) / 2) < len * 0.15 || Math.abs(a - line.x0) < 6);
}

/** Empty boxes: tick squares, letter boxes, and boxes and table cells to write in. */
function emptyBoxes(cells: Area[], rows: Row[], pageW: number, pageH: number): Found[] {
  const inside = new Map(cells.map(c => [c, lettersIn(rows, c)]));
  const empty = cells.filter(c => !inside.get(c)!.length && !cells.some(o => o !== c && covers(o, c) > w(o) * h(o) * 0.9 && w(o) * h(o) < w(c) * h(c) * 0.9));
  const out: Found[] = [];
  const taken = new Set<Area>();

  // A run of little boxes, one letter each.
  const small = empty.filter(c => w(c) >= 7 && w(c) <= 32 && h(c) >= 9 && h(c) <= 36 && w(c) / h(c) > 0.45 && w(c) / h(c) < 1.7).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  for (const first of small) {
    if (taken.has(first)) continue;
    const run = [first];
    for (;;) {
      const last = run[run.length - 1];
      const next = small.find(c => !taken.has(c) && !run.includes(c) && Math.abs(c.y0 - first.y0) < 1.5 && Math.abs(h(c) - h(first)) < 1.5
        && Math.abs(w(c) - w(first)) < 2 && c.x0 - last.x1 > -1.5 && c.x0 - last.x1 < 2.5);
      if (!next) break;
      run.push(next);
    }
    if (run.length < 2) continue;
    run.forEach(c => taken.add(c));
    out.push({ kind: 'text', from: 'box', cells: run.length, area: { ...first, x1: run[run.length - 1].x1 } });
  }

  for (const c of cells) {
    if (taken.has(c)) continue;
    const isEmpty = empty.includes(c);
    if (isEmpty && w(c) >= 5.5 && w(c) <= 22 && h(c) >= 5.5 && h(c) <= 22 && Math.abs(w(c) - h(c)) <= Math.max(1.5, w(c) * 0.22)) {
      out.push({ kind: 'checkbox', from: 'box', area: c });
      continue;
    }
    if (w(c) < 24 || h(c) < 9 || w(c) * h(c) > pageW * pageH * 0.3) continue;
    const inset: Area = { x0: c.x0 + 1.5, x1: c.x1 - 1.5, y0: c.y0 + 1.2, y1: c.y1 - 1.2 };
    if (isEmpty) {
      // A gap in a column that is otherwise filled in, such as a statement's "Paid out", is just that.
      const column = cells.filter(o => Math.abs(o.x0 - c.x0) < 2 && Math.abs(o.x1 - c.x1) < 2).sort((p, q) => p.y0 - q.y0).slice(1);
      const filled = column.filter(o => inside.get(o)!.length).length;
      if (filled > 1 && filled > column.length * 0.25) continue;
      out.push({ kind: 'text', from: 'cell', area: inset, multiline: h(c) >= 34 && w(c) >= 90 });
      continue;
    }
    const text = inside.get(c)!;
    const holds = cells.some(o => o !== c && covers(o, c) > w(o) * h(o) * 0.9);
    if (holds || text.length > 2) continue;
    const last = text[text.length - 1];
    const label = textOf(text.flatMap(t => [...t.chars, { ...t.chars[0], t: ' ' }]));
    if (label.length > 60 || FILLER.test(label.slice(-3).replace(/\.$/, ''))) continue;
    const end = last.chars[last.chars.length - 1].x1;
    const under = c.y1 - last.row.baseline - last.row.size * 0.25;
    if (under >= 12 && under > last.row.size * 1.15 && last.row.size <= 9.5 && text[0].row.baseline - c.y0 < text[0].row.size * 1.8) {
      // A box with its name printed small at the top, unless its neighbours are just as full of text.
      const busy = cells.some(o => o !== c && Math.abs(o.y0 - c.y0) < 2 && Math.abs(o.y1 - c.y1) < 2
        && (inside.get(o)!.length > 2 || inside.get(o)!.some(t => t.row.baseline > last.row.baseline + 3)));
      if (!busy) out.push({ kind: 'text', from: 'cell', label, area: { ...inset, y0: c.y1 - under }, multiline: under >= 34 && w(c) >= 90 });
    } else if (/[:：]\s*\*?$/.test(label) && c.x1 - end >= 36 && text.length === 1 && h(c) < 40) {
      out.push({ kind: 'text', from: 'cell', label, area: { ...inset, x0: end + 3 } });
    }
  }
  return out;
}

// ─── Names ──────────────────────────────────────────────────────────────────

function cleanLabel(raw: string): string {
  let s = raw.replace(/[_\u2026]+|\.{3,}/g, ' ').replace(new RegExp(BOX_GLYPHS, 'g'), ' ').replace(/\[\s*\]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^(?:\(?(?:\d{1,2}|[a-z]|[ivx]{1,4})[.)]|[•▪\-–—,;:/|])\s*/i, '').replace(/[\s:：*,;.\-–—/|(]+$/, '').replace(/^(?:and|or)\s+(?=\S)/i, '').trim();
  if (s.length > 50) s = s.slice(0, 51).replace(/\s+\S*$/, '');
  return s;
}

function labelFor(f: Found, rows: Row[], cells: Area[], all: Found[]): string {
  if (f.label) return cleanLabel(f.label);
  const a = f.area;
  const mid = (a.y0 + a.y1) / 2;
  const others = all.filter(o => o !== f);
  const onLine = rows.filter((r) => {
    const t = rowArea(r);
    return f.from === 'line' || f.from === 'blank' ? Math.abs(r.baseline - a.y1) < Math.max(6, r.size * 0.6) : t.y0 < a.y1 && t.y1 > a.y0 && Math.abs((t.y0 + t.y1) / 2 - mid) < Math.max(h(a) / 2, r.size * 0.7);
  });

  /** Text ending at `x`, back to the last wide gap or the field before it. */
  const before = (x: number, reach: number): string => {
    const wall = Math.max(-1, ...others.filter(o => o.area.x1 <= x + 2 && overlapY({ ...o.area, y0: o.area.y0 - 2, y1: o.area.y1 + 2 }, a) > 3).map(o => o.area.x1));
    for (const r of onLine) {
      const chars = r.chars.filter(c => c.x1 <= x + 3 && c.x0 >= wall - 1);
      const ink = chars.filter(isInk);
      if (!ink.length || x - ink[ink.length - 1].x1 > reach) continue;
      let from = chars.indexOf(ink[ink.length - 1]);
      for (let last = chars[from]; from > 0; from--) {
        const c = chars[from - 1];
        if (!isInk(c)) continue;
        if (last.x0 - c.x1 > r.size * 1.6) break;
        last = c;
      }
      const label = cleanLabel(textOf(chars.slice(from)));
      if (label) return label;
    }
    return '';
  };
  const after = (x: number, reach: number): string => {
    const wall = Math.min(1e6, ...others.filter(o => o.area.x0 >= x - 2 && overlapY(o.area, a) > 2).map(o => o.area.x0));
    for (const r of onLine) {
      const chars = r.chars.filter(c => c.x0 >= x - 1.5 && c.x1 <= wall + 1);
      const ink = chars.filter(isInk);
      if (!ink.length || ink[0].x0 - x > reach) continue;
      let to = chars.indexOf(ink[0]);
      for (let last = chars[to]; to < chars.length; to++) {
        if (!isInk(chars[to])) continue;
        if (chars[to].x0 - last.x1 > r.size * 1.6) break;
        last = chars[to];
      }
      const label = cleanLabel(textOf(chars.slice(chars.indexOf(ink[0]), to)));
      if (label) return label;
    }
    return '';
  };
  const above = (reach: number): string => {
    const r = rows.filter(o => o.baseline <= a.y0 + 3 && a.y0 - o.baseline < reach
      && o.chars.some(c => isInk(c) && c.x1 > a.x0 - 2 && c.x0 < a.x1)).sort((p, q) => q.baseline - p.baseline)[0];
    const piece = r?.pieces.map(([p, q]) => r.chars.slice(p, q)).find(p => p[p.length - 1].x1 > a.x0 - 2 && p[0].x0 < a.x1);
    return piece ? cleanLabel(textOf(piece)) : '';
  };

  if (f.kind !== 'text') {
    // "[] Male [] Female", or "Male [] Female []": the end of the row tells which.
    const row = others.filter(o => o.kind === f.kind && Math.abs((o.area.y0 + o.area.y1) / 2 - mid) < 3);
    const end = Math.max(a.x1, ...row.map(o => o.area.x1));
    const trailing = onLine.some(r => r.chars.some(c => isInk(c) && c.x0 > end - 1 && c.x0 - end < 40));
    return (trailing ? after(a.x1, 40) || before(a.x0, 40) : before(a.x0, 40) || after(a.x1, 40)) || cellLabel(f, rows, cells) || above(16);
  }
  if (f.from === 'cell') return cellLabel(f, rows, cells) || before(a.x0, 160) || above(18);
  const left = before(a.x0, 160);
  if (f.from === 'line') {
    const under = rows.filter(r => r.baseline > a.y1 + 4 && r.baseline < a.y1 + r.size * 1.7 + 4).flatMap(r => r.pieces.map(([p, q]) => r.chars.slice(p, q))).find(p => captionOf(p, a));
    return left || (under ? cleanLabel(textOf(under)) : '') || above(26);
  }
  return left || above(18) || after(a.x1, 12);
}

/** In a table the name is the cell to the left, the column's heading, or both. */
function cellLabel(f: Found, rows: Row[], cells: Area[]): string {
  const cell = cells.find(c => c.x0 <= f.area.x0 + 2 && c.x1 >= f.area.x1 - 2 && c.y0 <= f.area.y0 + 2 && c.y1 >= f.area.y1 - 2);
  if (!cell) return '';
  const read = (c: Area) => cleanLabel(textOf(lettersIn(rows, c).flatMap(t => [...t.chars, { ...t.chars[0], t: ' ' }])));
  const lefts = cells.filter(c => c.x1 <= cell.x0 + 2 && overlapY(c, cell) > h(cell) * 0.6).sort((a, b) => b.x1 - a.x1);
  const tops = cells.filter(c => c.y1 <= cell.y0 + 2 && overlapX(c, cell) > w(cell) * 0.6).sort((a, b) => b.y1 - a.y1);
  const near = lefts[0] && cell.x0 - lefts[0].x1 < 3 ? read(lefts[0]) : '';
  const named = near && !/^[\d\s.,]*$/.test(near);
  // The heading is the first text above through cells that touch.
  let heading = '';
  let edge = cell.y0;
  for (const c of tops) {
    if (edge - c.y1 > 3) break;
    heading = read(c);
    if (heading) break;
    edge = c.y0;
  }
  if (/^[\d\s.,]*$/.test(heading)) heading = '';
  const firstInRow = lefts[lefts.length - 1];
  const rowName = firstInRow ? read(firstInRow) : '';
  const blanks = cells.filter(c => overlapY(c, cell) > h(cell) * 0.6 && c !== cell && !lettersIn(rows, c).length).length;
  if (heading && rowName && !/^[\d\s.,]*$/.test(rowName) && blanks > 0) return cleanLabel(`${rowName} ${heading}`);
  return named ? near : heading || rowName;
}

// ─── Putting it together ────────────────────────────────────────────────────

/** Places on the page to fill in, in reading order, ready for `createFormFields`. */
export async function findFormFields(doc: PDFDocumentData, pageIndex: number): Promise<NewField[]> {
  const page = doc.pages[pageIndex];
  if (!page) return [];
  const model = await collectPage(doc, pageIndex);
  const rows = model.rows.filter(r => r.chars.some(isInk));
  const { hs, vs } = joinLines(model);
  const { rings, boxes } = curved(model);
  const cells = enclosed(hs, vs);
  // Colour swatches and buttons aren't there to be written in.
  const dark = model.fills.filter(f => !light(f.color) && f.alpha > 0.3).map((f): Area => ({ x0: f.x, x1: f.x + f.w, y0: f.y, y1: f.y + f.h }));
  const add = (a: Area) => { if (w(a) > 5 && h(a) > 5 && !cells.some(c => covers(c, a) > Math.min(w(a) * h(a), w(c) * h(c)) * 0.85 && w(c) * h(c) < w(a) * h(a) * 1.4)) cells.push(a); };
  boxes.forEach(add);
  // Modern forms tint the boxes instead of outlining them.
  const tints = model.fills.filter(f => f.color !== 'FFFFFF' && light(f.color));
  for (const f of tints) {
    // A striped table row is one tinted cell after another, with text in some.
    const striped = tints.some(o => o !== f && Math.abs(o.y - f.y) < 1 && (Math.abs(o.x + o.w - f.x) < 1 || Math.abs(f.x + f.w - o.x) < 1)
      && lettersIn(rows, { x0: o.x, x1: o.x + o.w, y0: o.y, y1: o.y + o.h }).length > 0);
    if (!striped && f.w >= 7 && f.h >= 7 && (f.h < 60 || f.w > f.h * 2.5) && f.h < 200 && f.w < model.width * 0.97) add({ x0: f.x, x1: f.x + f.w, y0: f.y, y1: f.y + f.h });
  }

  const art = [...model.fills.filter(f => !light(f.color)), ...model.shapes.filter(f => f.fill && !light(f.fill))]
    .filter(f => f.w < model.width * 0.9 && f.h > 3).map((f): Area => ({ x0: f.x, x1: f.x + f.w, y0: f.y, y1: f.y + f.h }));

  let found: Found[] = [
    ...blanksInText(rows),
    ...emptyBoxes(cells.filter(c => !dark.some(d => covers(d, c) > w(c) * h(c) * 0.6)), rows, model.width, model.height),
    ...ruledLines(art, hs, cells, vs, rows, model.width),
    ...rings.filter(a => w(a) >= 6 && w(a) <= 22 && !lettersIn(rows, a).length).map((area): Found => ({ kind: 'radio', from: 'box', area })),
  ];

  // Tick columns: an empty cell under "Yes" or "No" wants a tick, not text.
  found = found.map((f) => {
    if (f.kind !== 'text' || f.from !== 'cell' || w(f.area) > 80 || h(f.area) > 40) return f;
    const heading = lettersIn(rows, { x0: f.area.x0 - 2, x1: f.area.x1 + 2, y0: 0, y1: f.area.y0 }).map(t => textOf(t.chars)).pop() ?? '';
    if (!/^(yes|no|y|n|n\/a|tick|✓|✔|हाँ|हां|नहीं)$/i.test(heading)) return f;
    const [cx, cy, r] = [(f.area.x0 + f.area.x1) / 2, (f.area.y0 + f.area.y1) / 2, Math.min(6, h(f.area) / 2 - 1)];
    return { ...f, kind: 'checkbox', area: { x0: cx - r, x1: cx + r, y0: cy - r, y1: cy + r } };
  });

  // Leave alone what is a field already, or a picture; of two on one spot keep the first.
  const { cropBox: crop } = page;
  const base = crop.y + model.height;
  const existing = detectFormFieldsOnPage(doc, pageIndex).map((x): Area => ({
    x0: x.rect.x - crop.x, x1: x.rect.x + x.rect.width - crop.x, y0: base - x.rect.y - x.rect.height, y1: base - x.rect.y,
  }));
  const pictures = model.pictures.filter(p => p.w * p.h < model.width * model.height * 0.5).map((p): Area => ({ x0: p.x, x1: p.x + p.w, y0: p.y, y1: p.y + p.h }));
  const kept: Found[] = [];
  for (const f of found) {
    const size = w(f.area) * h(f.area);
    if (f.area.x0 < -1 || f.area.y0 < -1 || f.area.x1 > model.width + 1 || f.area.y1 > model.height + 1) continue;
    if ([...existing, ...kept.map(k => k.area)].some(o => covers(o, f.area) > Math.min(size, w(o) * h(o)) * 0.3)) continue;
    if (pictures.some(p => covers(p, f.area) > size * 0.5)) continue;
    kept.push(f);
  }
  kept.sort((a, b) => {
    const same = Math.abs((a.area.y0 + a.area.y1) / 2 - (b.area.y0 + b.area.y1) / 2) < Math.max(4, Math.min(h(a.area), h(b.area)) * 0.6);
    return same ? a.area.x0 - b.area.x0 : a.area.y0 + a.area.y1 - b.area.y0 - b.area.y1;
  });

  const toUser = (a: Area): PDFRectangle => ({ x: a.x0 + crop.x, y: base - a.y1, width: w(a), height: h(a) });
  let previous: { found: Found; group: string } | null = null;
  let groups = 0;
  const labels = new Map<Found, string>();
  return kept.map((f): NewField => {
    // The second and third line of an address have the first one's name.
    const over = f.from === 'line' ? kept.find(o => o.from === 'line' && o !== f && Math.abs(o.area.x0 - f.area.x0) < 3 && Math.abs(o.area.x1 - f.area.x1) < 3
      && f.area.y1 - o.area.y1 > 0 && f.area.y1 - o.area.y1 < 42) : undefined;
    const label = labelFor(f, rows, cells, kept) || (over && labels.get(over)) || '';
    labels.set(f, label);
    const required = starred(f, rows);
    const plain = { rect: toUser(f.area), tooltip: label, required, border: null, fill: null };
    if (f.kind === 'checkbox') return { ...plain, kind: 'checkbox', name: cleanFieldName(label) || 'Tick box 1', required: false };
    if (f.kind === 'radio') {
      const p: Found | undefined = previous?.found;
      const together = p && (Math.abs(p.area.y0 - f.area.y0) < 4 || (Math.abs(p.area.x0 - f.area.x0) < 4 && f.area.y0 - p.area.y0 < 40));
      const group: string = together ? previous!.group : questionFor(f, rows) || `Choice ${++groups}`;
      previous = { found: f, group };
      return { ...plain, kind: 'radio', group, name: group, tooltip: group, choice: label, required: false };
    }
    const single = !f.multiline && !f.cells;
    if (single && SIGN.test(label) && !/date of sign/i.test(label) && w(f.area) >= 50) return { ...plain, kind: 'signature', name: cleanFieldName(label) };
    const isDate = f.date || (single && DATE.test(label) && w(f.area) >= 40);
    return {
      ...plain, kind: isDate ? 'date' : 'text', name: cleanFieldName(label) || (isDate ? 'Date 1' : 'Text 1'),
      ...(isDate ? { format: { type: 'date' as const, pattern: /mm\s?[/.-]\s?dd/i.test(nearby(f, rows)) ? 'mm/dd/yyyy' : 'dd/mm/yyyy' } } : {}),
      ...(f.multiline ? { multiline: true } : {}),
      ...(f.cells ? { comb: true, maxLength: f.cells, align: 0 as const } : {}),
    };
  });
}

/** Text on the field's own line or just around it. */
function nearby(f: Found, rows: Row[]): string {
  return rows.filter(r => r.baseline > f.area.y0 - 16 && r.baseline < f.area.y1 + 16).map(r => textOf(r.chars)).join(' ');
}

/** Marked with a star, beside the field or right above it. */
function starred(f: Found, rows: Row[]): boolean {
  const { area: a } = f;
  return rows.some((r) => {
    const beside = r.baseline > a.y0 + 2 && r.baseline < a.y1 + r.size * 0.6;
    const over = r.baseline <= a.y0 + 2 && a.y0 - r.baseline < 14;
    return r.chars.some((c, i) => c.t === '*' && i > 0
      && ((beside && c.x1 <= a.x0 + 3 && a.x0 - c.x1 < 30) || (over && c.x0 > a.x0 - 4 && c.x0 < a.x1)));
  });
}

/** The question a row of radio buttons answers: the text that ends in a colon or a question mark before it. */
function questionFor(f: Found, rows: Row[]): string {
  const row = rows.find(r => Math.abs(r.baseline - r.size * 0.3 - (f.area.y0 + f.area.y1) / 2) < r.size * 0.6);
  const left = row ? textOf(row.chars.filter(c => c.x1 <= f.area.x0 + 1)) : '';
  if (left) return cleanFieldName(cleanLabel(left));
  const over = rows.filter(r => r.baseline < f.area.y0 && f.area.y0 - r.baseline < 22).pop();
  return over && /[:?]\s*$/.test(textOf(over.chars)) ? cleanFieldName(cleanLabel(textOf(over.chars))) : '';
}
