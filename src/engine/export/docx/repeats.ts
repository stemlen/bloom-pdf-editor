/** Running headers and footers: things at the top or bottom that repeat from page to page. */

import type { PageModel, Picture, Row, Shape, HRule, FillRect, VRule } from './model';

export interface Running {
  rows: Row[];
  hRules: HRule[];
  vRules: VRule[];
  fills: FillRect[];
  shapes: Shape[];
  pictures: Picture[];
}

export interface Repeats {
  header: Running | null;
  footer: Running | null;
  /** The first page goes without them. */
  skipFirst: boolean;
  /** Characters (by row) that are the page number. */
  pageNumber: Map<Row, { from: number; to: number }>;
  /** Number shown on the first page. */
  start: number;
}

const textOf = (r: Row) => r.chars.map(c => c.t).join('');
const rowKey = (r: Row) => `${Math.round(r.baseline)}|${r.chars[0]?.style.color}|${r.chars[0]?.style.font}|${r.size}|${textOf(r).replace(/\d+/g, '#')}`;

export function extractRepeats(pages: PageModel[]): Repeats {
  const none: Repeats = { header: null, footer: null, skipFirst: false, pageNumber: new Map(), start: 1 };
  if (pages.length < 2 || pages.some(p => Math.abs(p.width - pages[0].width) > 1 || Math.abs(p.height - pages[0].height) > 1)) return none;
  const H = pages[0].height;
  const zone = (y: number) => (y < H * 0.13 ? 'header' : y > H * 0.87 ? 'footer' : null);

  for (const skipFirst of pages.length > 2 ? [false, true] : [false]) {
    const body = skipFirst ? pages.slice(1) : pages;
    const model = body[0];
    // Two facing pages alike could be chance (a table heading); a number that counts up is not.
    const inAll = (key: string) => body.every(p => p.rows.some(r => rowKey(r) === key));
    const rows = model.rows.filter(r => zone(r.baseline) && inAll(rowKey(r)) && counts(body, rowKey(r)));
    if (rows.length === 0) continue;

    // Only the outermost block of text: nothing that isn't repeated may lie beyond it.
    const outer = rows.filter(r => body.every(p => p.rows.every(o => rows.some(k => rowKey(k) === rowKey(o))
      || (zone(r.baseline) === 'header' ? o.baseline > r.baseline + r.size * 0.5 : o.baseline < r.baseline - r.size * 0.5))));
    if (outer.length === 0) continue;
    const result: Repeats = { ...none, skipFirst, pageNumber: new Map() };
    const offset = skipFirst ? 1 : 0;
    for (const row of outer) {
      const number = numberIn(body, row);
      if (!number) continue;
      result.pageNumber.set(row, number);
      result.start = Number(textOf(row).slice(number.from, number.to)) - offset;
    }
    const keys = new Set(outer.map(rowKey));
    for (const which of ['header', 'footer'] as const) {
      const mine = outer.filter(r => zone(r.baseline) === which);
      if (mine.length === 0) continue;
      const edge = which === 'header' ? Math.max(...mine.map(r => r.baseline)) + 14 : Math.min(...mine.map(r => r.baseline - r.size)) - 10;
      const within = (y0: number, y1: number) => (which === 'header' ? y1 <= edge : y0 >= edge);
      const same = <T>(list: (p: PageModel) => T[], key: (t: T) => string, inside: (t: T) => boolean): T[] =>
        list(model).filter(t => inside(t) && body.every(p => list(p).some(o => key(o) === key(t))));
      const n = (...v: number[]) => v.map(x => Math.round(x)).join(',');
      result[which] = {
        rows: mine,
        hRules: same(p => p.hRules, h => n(h.x0, h.x1, h.y) + h.color, h => within(h.y, h.y)),
        vRules: same(p => p.vRules, v => n(v.x, v.y0, v.y1) + v.color, v => within(v.y0, v.y1)),
        fills: same(p => p.fills, f => n(f.x, f.y, f.w, f.h) + f.color, f => within(f.y, f.y + f.h)),
        shapes: same(p => p.shapes, s => n(s.x, s.y, s.w, s.h) + s.fill, s => within(s.y, s.y + s.h)),
        pictures: same(p => p.pictures, s => n(s.x, s.y, s.w, s.h) + s.media.key, s => within(s.y, s.y + s.h)),
      };
      const running = result[which]!;
      for (const p of body) {
        const drop = <T>(mineToo: T[], key: (t: T) => string) => { const k = new Set(mineToo.map(key)); return (t: T) => !k.has(key(t)); };
        p.hRules = p.hRules.filter(drop(running.hRules, h => n(h.x0, h.x1, h.y) + h.color));
        p.vRules = p.vRules.filter(drop(running.vRules, v => n(v.x, v.y0, v.y1) + v.color));
        p.fills = p.fills.filter(drop(running.fills, f => n(f.x, f.y, f.w, f.h) + f.color));
        p.shapes = p.shapes.filter(drop(running.shapes, s => n(s.x, s.y, s.w, s.h) + s.fill));
        p.pictures = p.pictures.filter(drop(running.pictures, s => n(s.x, s.y, s.w, s.h) + s.media.key));
      }
    }
    for (const p of body) p.rows = p.rows.filter(r => !keys.has(rowKey(r)));
    return result;
  }
  return none;
}

const numbers = (r: Row) => [...textOf(r).matchAll(/\d+/g)].map(m => ({ from: m.index, to: m.index + m[0].length, value: Number(m[0]) }));

/** The digits either never change or count up with the pages. */
function counts(pages: PageModel[], key: string): boolean {
  const rows = pages.map(p => p.rows.find(r => rowKey(r) === key)!);
  const first = numbers(rows[0]);
  return first.every((d, i) => {
    const values = rows.map(r => numbers(r)[i]?.value);
    return values.every(v => v === d.value) || values.every((v, k) => v === d.value + k);
  }) && (pages.length > 2 || first.length > 0 || textOf(rows[0]) === textOf(rows[1]));
}

function numberIn(pages: PageModel[], row: Row): { from: number; to: number } | null {
  const rows = pages.map(p => p.rows.find(r => rowKey(r) === rowKey(row))!);
  const i = numbers(row).findIndex((d, k) => rows.every((r, page) => numbers(r)[k]?.value === d.value + page));
  // Offsets are in text; they match characters when each is one letter.
  return i >= 0 && row.chars.every(c => c.t.length === 1) ? numbers(row)[i] : null;
}
