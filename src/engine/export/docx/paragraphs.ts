/** Rows of text in one area → paragraphs, list items and tabbed lines. */

import { mainSize } from './collect';
import { wordCharWidth } from './fonts';
import { roman, type Align, type Box, type Char, type CharStyle, type Inline, type ListInfo, type Para, type Row, type TabStop } from './model';

const BULLET = /^[•▪▫●○◦■□❖➢➤✓✔→‣⁃–—*·o-]$/;
const NUMBER = /^(\()?(\d{1,3}|[a-zA-Z]|[ivxIVX]{1,5})([.)])$/;

interface Marker { end: number; body: number; text: string }

/** A list marker at the start of the row, set apart from the text after it. */
export function markerOf(row: Row): Marker | null {
  let end = 0;
  // Numbers are often set apart without a space character.
  const apart = (i: number) => i > 0 && row.chars[i].x0 - row.chars[i - 1].x1 > row.size * 0.42;
  while (end < row.chars.length && row.chars[end].t.trim() && !apart(end)) end++;
  let body = end;
  while (body < row.chars.length && !row.chars[body].t.trim()) body++;
  // The marker can also touch the next piece without any space character.
  if (end > 1 && /[•▪●○■◦➢✓❖]/.test(row.chars[0].t)) { end = 1; body = 1; }
  if (row.pieces.length > 1 && row.pieces[0][1] < end) { end = row.pieces[0][1]; body = row.pieces[1][0]; }
  if (body >= row.chars.length || end > 6) return null;
  const text = row.chars.slice(0, end).map(c => c.t).join('');
  const gap = row.chars[body].x0 - row.chars[end - 1].x1;
  const bullet = BULLET.test(text);
  if (!bullet && !NUMBER.test(text)) return null;
  // "1. Overview" with a plain space is a numbered title, not a list item.
  const plain = /^[–—*o·-]$/.test(text);
  if (gap < row.size * ((bullet && !plain) || row.chars[0].numbered ? 0.1 : 0.42) || gap > row.size * 6) return null;
  return { end, body, text };
}

const firstX = (row: Row) => {
  const m = markerOf(row);
  return m ? row.chars[m.body].x0 : row.x0;
};

function firstWord(row: Row): number {
  let i = 0;
  while (i < row.chars.length && row.chars[i].t.trim()) i++;
  return row.chars[Math.max(0, i - 1)].x1 - row.x0;
}

const wordCount = (r: Row) => r.chars.map(c => c.t).join('').trim().split(/\s+/).length;
const faces = (r: Row) => new Set(r.chars.filter(c => c.t.trim()).map(c => `${c.style.font}/${c.style.bold}`));
const near = (a: number, b: number, tol: number) => Math.abs(a - b) <= tol;

/** Rows must be top-down and free of side-by-side blocks. `ruled(a, b)`: a line is drawn between two baselines. */
export function toParas(rows: Row[], box: Box, options: {
  ruled?: (a: number, b: number) => boolean;
  /** Narrow areas such as table cells: alignment follows the padding. */
  cell?: boolean;
  align?: Align;
  /** Right edge that justified lines in this area share. */
  edge?: number;
} = {}): Para[] {
  const groups: Row[][] = [];
  for (let i = 0; i < rows.length;) {
    const group = [rows[i]];
    while (i + group.length < rows.length && continues(group, rows, i + group.length, box, options)) group.push(rows[i + group.length]);
    groups.push(group);
    i += group.length;
  }
  const edge = justifiedEdge(groups);
  // Lines of a cell that start or end at the same place are set to that side together.
  const firsts = groups.map(g => g[0]);
  const shared = (at: (r: Row) => number) => firsts.length > 1 && firsts.every(r => near(at(r), at(firsts[0]), 1));
  const together: Align | undefined = !options.cell || options.align ? undefined : shared(r => r.x0) ? 'left' : shared(r => r.x1) ? 'right' : undefined;
  return groups.map(g => buildPara(g, box, { edge, ...(together && g.length === 1 ? { align: together } : {}), ...options }));
}

/** Where full lines end when the text is justified: ragged lines don't stop at the same place again and again. */
function justifiedEdge(groups: Row[][]): number | undefined {
  const ends = groups.flatMap(g => g.slice(0, -1).map(r => r.x1));
  const same = (x: number) => ends.filter(e => near(e, x, 0.7)).length;
  const best = [...ends].sort((a, b) => same(b) - same(a))[0];
  return ends.length > 2 && same(best) >= Math.max(3, ends.length * 0.6) ? best : undefined;
}

function continues(group: Row[], rows: Row[], at: number, box: Box, options: Parameters<typeof toParas>[2]): boolean {
  const a = group[group.length - 1];
  const b = rows[at];
  const fs = a.size;
  const marker = markerOf(group[0]);
  const aPieces = a === group[0] && marker ? a.pieces.length - (a.pieces[0][1] <= marker.end ? 1 : 0) : a.pieces.length;
  if (aPieces > 1 || b.pieces.length > 1 || markerOf(b)) return false;
  if (Math.abs(a.size - b.size) > fs * 0.06) return false;
  const step = b.baseline - a.baseline;
  if (step > fs * 2.1 || step < fs * 0.8) return false;
  if (group.length > 1 && !near(step, group[1].baseline - group[0].baseline, fs * 0.1)) return false;
  if (options?.ruled?.(a.baseline, b.baseline)) return false;
  const fa = faces(a);
  if (![...faces(b)].some(f => fa.has(f))) return false;
  // A bracketed note under another, or the English under its Hindi: lines of their own.
  const [textA, textB] = [a, b].map(r => r.chars.map(c => c.t).join(''));
  if (/\)$/.test(textA) && /^\(/.test(textB)) return false;
  if (/[\u0900-\u097f]/.test(textA) && /[\u0964|.?!:)/]$/.test(textA) && /^[(\p{Lu}]/u.test(textB) && !/[\u0900-\u097f]/.test(textB)) return false;
  // Two centred lines with room to spare were typed as two lines.
  if (group.length === 1 && !marker && Math.abs(a.x0 - b.x0) > fs * 0.5 && near(a.x0 + a.x1, b.x0 + b.x1, fs * 0.3)
    && a.x1 - a.x0 + fs * 0.3 + firstWord(b) < (box.right - box.left) * (options?.cell ? 0.92 : 0.75)) return false;

  const tol = Math.max(1.2, fs * 0.12);
  const bodyX = group.length > 1 ? group[1].x0 : marker ? firstX(group[0]) : b.x0;
  const centred = near((a.x0 + a.x1) / 2, (b.x0 + b.x1) / 2, tol);
  const sameRight = near(a.x1, b.x1, tol);
  const sameLeft = near(firstX(a), b.x0, tol);
  if (marker || group.length > 1) {
    if (!near(b.x0, bodyX, tol) && !centred && !sameRight) return false;
    if (group.length > 1 && !near(b.x0, bodyX, tol) && near(group[group.length - 1].x0, bodyX, tol) && !centred) return false;
  } else if (!sameLeft && !centred && !sameRight) {
    // An indented first line; a hanging one only with more of the same below.
    const indent = a.x0 - b.x0;
    if (indent > 0 ? indent > fs * 4.5 : -indent > fs * 4.5 || !rows[at + 1] || !near(rows[at + 1].x0, b.x0, tol)) return false;
  }

  // Does the line run on? The next word must not have fitted on it.
  let r = Math.max(...group.map(g => g.x1), b.x1);
  for (let k = at + 1; k < rows.length && k < at + 12; k++) {
    if (!near(rows[k].baseline - rows[k - 1].baseline, step, fs * 0.1) || rows[k].pieces.length > 1
      || !near(rows[k].x0, b.x0, tol)) break;
    r = Math.max(r, rows[k].x1);
  }
  if (a.x1 + fs * 0.3 + firstWord(b) < r - fs * 0.25) return false;
  const width = box.right - box.left;
  // Short stacked lines (addresses, titles, labels) are lines of their own.
  return a.x1 - firstX(a) > width * 0.55 || wordCount(a) >= 7 || (!!options?.cell && a.x1 - a.x0 > width * 0.6);
}

function alignOf(group: Row[], box: Box, options: Parameters<typeof toParas>[2]): Align {
  const fs = group[0].size;
  const tol = Math.max(1.2, fs * 0.12);
  const lefts = group.map((r, i) => (i === 0 ? firstX(r) : r.x0));
  const left = Math.min(...lefts.slice(group.length > 1 ? 1 : 0));
  const rightEdge = Math.max(...group.map(r => r.x1));
  if (group.length > 1) {
    const ragged = group.filter(r => !near(r.x1, rightEdge, tol)).length;
    const moved = lefts.filter(l => !near(l, left, tol)).length;
    const mid = (Math.min(...lefts) + rightEdge) / 2;
    if (moved > 0 && ragged > 0 && group.every(r => near((r.x0 + r.x1) / 2, mid, tol * 1.5))) return 'center';
    if (lefts.slice(1).some(l => !near(l, left, tol)) && ragged === 0 && group.length > 2) return 'right';
    const full = group.slice(0, -1).filter(r => near(r.x1, rightEdge, tol)).length;
    if (group.length >= 3 ? full >= Math.max(2, (group.length - 1) * 0.75) : full === 1 && (stretched(group[0]) || (options?.edge !== undefined && near(rightEdge, options.edge, 0.7)))) return 'both';
    return 'left';
  }
  if (options?.align) return options.align;
  const r = group[0];
  const lpad = r.x0 - box.left;
  const rpad = box.right - r.x1;
  if (options?.cell) {
    if (lpad > 8 && Math.abs(lpad - rpad) < 1.6) return 'center';
    return rpad < 12 && lpad > rpad * 1.8 + 3 ? 'right' : 'left';
  }
  if (Math.abs(lpad - rpad) < Math.max(2.5, fs * 0.2) && lpad > fs * 1.5) return 'center';
  if (Math.abs(rpad) < 1.6 && lpad > (box.right - box.left) * 0.3) return 'right';
  return 'left';
}

/** Spaces visibly wider or narrower than the font's own. */
function stretched(row: Row): boolean {
  let total = 0;
  let n = 0;
  for (let i = 1; i + 1 < row.chars.length; i++) {
    if (row.chars[i].t !== ' ' || !row.chars[i + 1].t.trim()) continue;
    total += row.chars[i + 1].x0 - row.chars[i].x1;
    n++;
  }
  return n > 3 && Math.abs(total / n) > row.size * 0.02;
}

export function buildPara(group: Row[], box: Box, options: Parameters<typeof toParas>[2] = {}): Para {
  const first = group[0];
  const last = group[group.length - 1];
  const marker = markerOf(first);
  // Pieces with a jump between them hang on tab stops, which count from the left.
  const apart = group.length === 1 && first.pieces.length > 1;
  const align = apart ? 'left' : marker ? (group.length > 1 && alignOf(group, box, options) === 'both' ? 'both' : 'left') : alignOf(group, box, options);
  const size = mainSize(group.flatMap(r => r.chars));
  const para: Para = {
    kind: 'para', inlines: [], align, indLeft: 0, indRight: 0, firstLine: 0, tabs: [],
    first: first.baseline, last: last.baseline,
    pitch: group.length > 1 ? (last.baseline - first.baseline) / (group.length - 1) : 0,
    size, lines: group.length,
  };
  const x0 = marker ? first.chars[marker.body].x0 : first.x0;
  const bodyX = group.length > 1 ? Math.min(...group.slice(1).map(r => r.x0)) : x0;
  const x1 = Math.max(...group.map(r => r.x1));

  // The widest this paragraph can be before a word would move up a line.
  let limit = Infinity;
  for (let i = 0; i + 1 < group.length; i++) limit = Math.min(limit, group[i].x1 + size * 0.2 + firstWord(group[i + 1]));
  const slack = Number.isFinite(limit) ? Math.max(0.3, Math.min((limit - x1) * 0.7, size * 2)) : 0;

  if (align === 'center') {
    const mid = (first.x0 + first.x1) / 2;
    const half = Math.min(mid - box.left, box.right - mid);
    if (group.length === 1) {
      // Same centre as the area when it is that; otherwise shift one side.
      const off = mid - (box.left + box.right) / 2;
      if (Math.abs(off) > 0.8) {
        if (off > 0) para.indLeft = off * 2;
        else para.indRight = -off * 2;
      }
      const room = box.right - box.left - Math.abs(off) * 2 - (first.x1 - first.x0);
      if (room < size) { para.indLeft -= size; para.indRight -= size; }
    } else {
      // Centred lines grow to both sides: compare widths, not right ends.
      const widest = Math.max(...group.map(r => r.x1 - r.x0));
      const room = Math.min(...group.slice(0, -1).map((r, i) => r.x1 - r.x0 + size * 0.2 + firstWord(group[i + 1]))) - widest;
      const reach = (widest + Math.max(0.6, Math.min(room * 0.7, size * 2))) / 2;
      para.indLeft = mid - reach - box.left;
      para.indRight = box.right - mid - reach;
      void half;
    }
  } else if (align === 'right') {
    para.indRight = box.right - x1;
    if (group.length > 1) para.indLeft = Math.min(...group.map(r => r.x0)) - slack - box.left;
  } else {
    para.indLeft = bodyX - box.left;
    para.firstLine = marker ? 0 : first.x0 - bodyX;
    if (align === 'both') para.indRight = box.right - x1;
    else if (group.length > 1) para.indRight = box.right - x1 - slack;
    // One line: let it use the area, and never let it wrap for want of a hair.
    else para.indRight = Math.min(0, box.right - x1 - Math.max(size, (x1 - first.x0) * (options?.cell ? 0.12 : 0.05)));
  }
  for (const key of ['indLeft', 'indRight', 'firstLine'] as const) if (Math.abs(para[key]) < 0.3) para[key] = 0;

  if (options?.cell && group.length === 1 && !marker) para.cellPads = [first.x0 - box.left, box.right - first.x1];
  if (marker) para.list = listInfo(marker.text, first, box);

  const lines = group.map((row, i) => (i === 0 && marker ? row.chars.slice(marker.body) : row.chars));
  if (group.length > 1) keepBreaks(lines, box.right - para.indRight, align === 'both');
  else keepLength(lines[0]);
  group.forEach((row, i) => {
    let chars = lines[i];
    const next = group[i + 1];
    let hyphen: CharStyle | null = null;
    if (next) {
      const end = chars[chars.length - 1];
      const before = chars[chars.length - 2];
      if (/^[-\u2010]$/.test(end.t) && /\p{L}$/u.test(before?.t ?? '') && /^\p{Ll}/u.test(next.chars[0].t)) {
        hyphen = end.style;
        chars = chars.slice(0, -1);
      }
    }
    addInlines(para, chars, box, i === 0 && !next);
    if (!next) return;
    if (hyphen) para.inlines.push({ softHyphen: true, style: hyphen });
    else if (!/[\u3000-\u9fff]$/.test(chars[chars.length - 1].t)) pushText(para.inlines, ' ', chars[chars.length - 1].style);
  });
  return para;
}

function pushText(out: Inline[], text: string, style: CharStyle): void {
  const prev = out[out.length - 1];
  if (prev && 'text' in prev && sameStyle(prev.style, style)) prev.text += text;
  // A space takes the look of the word before it, so runs don't break at spaces.
  else if (prev && 'text' in prev && !text.trim() && !style.underline && !style.link && !style.shade
    && !prev.style.underline && !prev.style.strike && !prev.style.link && !prev.style.shade && !prev.style.rise) prev.text += text;
  else out.push({ text, style });
}

const KEYS = ['font', 'size', 'bold', 'italic', 'color', 'underline', 'strike', 'shade', 'link', 'spacing', 'hidden', 'stretch'] as const;
export function sameStyle(a: CharStyle, b: CharStyle): boolean {
  if (a === b) return true;
  return KEYS.every(k => (k === 'spacing' ? near(a.spacing ?? 0, b.spacing ?? 0, 0.076) : a[k] === b[k])) && near(a.rise ?? 0, b.rise ?? 0, 0.3);
}

/** Text of one row, with tabs where the PDF jumps ahead. */
function addInlines(para: Para, chars: Char[], box: Box, alone: boolean): void {
  // Dot leaders ("Intro ........ 3") become one tab.
  const text = chars.map(c => (c.t.length === 1 ? c.t : 'x')).join('');
  const leader = alone ? /(?:\s*[.\u2026]){5,}\s*/.exec(text) : null;
  if (leader && leader.index > 0 && leader.index + leader[0].length < chars.length) {
    const rest = chars.slice(leader.index + leader[0].length);
    for (const c of chars.slice(0, leader.index)) pushText(para.inlines, c.t, c.style);
    para.inlines.push({ tab: true, style: chars[leader.index].style });
    para.tabs.push({ pos: chars[chars.length - 1].x1 - box.left, align: 'right', dots: true });
    for (const c of rest) pushText(para.inlines, c.t, c.style);
    return;
  }
  const size = para.size;
  const gaps = chars.flatMap((c, i) => (i > 1 && c.t.trim() && !chars[i - 1].t.trim() && chars[i - 2].t.trim() ? [c.x0 - chars[i - 2].x1] : [])).sort((a, b) => a - b);
  // In a single line, any gap that stands out is a jump to a fixed place.
  const jump = alone ? Math.max(size * 0.6, (gaps[(gaps.length - 1) >> 1] ?? 0) * (gaps.length > 1 ? 1.8 : 0)) : size * 1.5;
  const runs: Char[][] = [[]];
  chars.forEach((c, i) => {
    let p = i - 1;
    while (p >= 0 && !chars[p].t.trim()) p--;
    if (c.t.trim() && p >= 0 && c.x0 - chars[p].x1 > Math.min(jump, size * 1.5)) runs.push([]);
    runs[runs.length - 1].push(c);
  });
  runs.forEach((run, i) => {
    let part = run;
    if (i + 1 < runs.length) {
      part = [...run];
      while (part.length && !part[part.length - 1].t.trim()) part.pop();
    }
    if (i > 0) {
      const end = part[part.length - 1].x1;
      const stop: TabStop = i === runs.length - 1 && Math.abs(box.right - end) < Math.max(3, size * 0.5)
        ? { pos: end - box.left, align: 'right' }
        : { pos: part[0].x0 - box.left, align: 'left' };
      if (alone) {
        para.tabs.push(stop);
        para.inlines.push({ tab: true, style: part[0].style });
      } else {
        // In running text a wide gap ("Keywords   Design") is one wide space.
        const { style } = part[0];
        const before = runs[i - 1].filter(c => c.t.trim());
        const gap = part[0].x0 - (before[before.length - 1]?.x1 ?? part[0].x0);
        const face = style.fit ?? style.face;
        const own = ((face && wordCharWidth(face, ' ')) ?? 0.25) * style.size;
        para.inlines.push({ text: ' ', style: { ...style, underline: undefined, spacing: Math.round((gap - own) * 20) / 20 } });
      }
    }
    for (const c of part) pushText(para.inlines, c.t, c.style);
  });
}

/** Width a line takes in Word before any stretching; spaces at the font's own width. */
export function naturalWidth(chars: Char[], spacing?: number): number {
  let w = 0;
  for (const c of chars) {
    const { size } = c.style;
    const fit = c.style.fit ?? c.style.face;
    // What the font itself is narrowed by is in its widths already.
    const set = (c.style.stretch ?? 1) / (fit?.stretch ?? 1);
    if (fit) for (const ch of c.t) w += (wordCharWidth(fit, ch) ?? (c.x1 - c.x0) / size / set) * set * size + (spacing ?? c.style.spacing ?? 0);
    else if (c.t === ' ') w += Math.max(size * 0.2, Math.min(c.x1 - c.x0, size * 0.32));
    else w += c.x1 - c.x0 + (c.style.spacing ?? 0);
  }
  return w;
}

/** Lines whose words are set closer or wider than the font does end where they do in the PDF. */
function keepLength(line: Char[]): void {
  const known = line.every(c => !c.style.fit && c.style.face && !c.style.spacing && !c.style.rise);
  // Far-apart pieces get tabs: only their places matter.
  const apart = line.some((c, i) => i > 0 && c.x0 - line[i - 1].x1 > c.style.size * 0.5);
  if (!known || apart || line.length < 12) return;
  const spacing = Math.round(((line[line.length - 1].x1 - line[0].x0 - naturalWidth(line)) / line.length) * 20) / 20;
  if (!spacing || Math.abs(spacing) > line[0].style.size * 0.04) return;
  const made = new Map<CharStyle, CharStyle>();
  for (const c of line) {
    let next = made.get(c.style);
    if (!next) made.set(c.style, next = { ...c.style, spacing });
    c.style = next;
  }
}

/** Make Word break lines where the PDF does: even out letter spacing, and tie words that would slip up a line. */
function keepBreaks(lines: Char[][], right: number, justified: boolean): void {
  if (lines.every(l => l.every(c => c.style.fit))) {
    const full = lines.slice(0, -1);
    const letters = (l: Char[]) => l.reduce((n, c) => n + c.t.length, 0);
    const mean = full.reduce((s, l) => s + l[l.length - 1].x1 - l[0].x0 - naturalWidth(l, 0), 0) / full.reduce((n, l) => n + letters(l), 0);
    for (const l of lines) {
      const spacing = Math.floor(Math.min(mean, (right - l[0].x0 - naturalWidth(l, 0)) / letters(l)) * 20) / 20;
      const made = new Map<CharStyle, CharStyle>();
      for (const c of l) {
        let next = made.get(c.style);
        if (!next) made.set(c.style, next = { ...c.style, spacing: spacing || undefined });
        c.style = next;
      }
    }
  } else if (lines.every(l => l.every(c => !c.style.fit))) {
    // Lines squeezed to fit in the PDF need their letters as close together in Word, or a word drops to the next line.
    // The same when they would run well past where they end in the PDF, over a frame perhaps.
    const reach = Math.max(...lines.map(l => l[l.length - 1].x1));
    const over = lines.some(l => l[0].x0 + naturalWidth(l) > reach + 2);
    const edge = over ? Math.min(right, reach + 1) : right;
    const tight = Math.min(...lines.map(l => (edge - l[0].x0 - naturalWidth(l)) / Math.max(1, l.length)));
    const spacing = Math.floor(tight * 20) / 20;
    if (tight < -0.003 && spacing > -0.03 * lines[0][0].style.size) {
      const made = new Map<CharStyle, CharStyle>();
      for (const c of lines.flat()) {
        let next = made.get(c.style);
        if (!next) made.set(c.style, next = { ...c.style, spacing: Math.round(((c.style.spacing ?? 0) + spacing) * 20) / 20 || undefined });
        c.style = next;
      }
    }
  }
  for (let i = 0; i + 1 < lines.length; i++) {
    const line = lines[i];
    const next = lines[i + 1];
    const spaces = line.filter(c => c.t === ' ').length;
    const space = line[0].style.size * 0.25;
    // Justified lines may also squeeze their spaces to take one more word.
    const room = right - line[0].x0 - naturalWidth(line) - space + (justified ? spaces * space * 0.3 : 0) + 0.5;
    let from = 0;
    for (let tied = 0; tied < 3; tied++) {
      while (from < next.length && next[from].t !== ' ' && !(next[from].t === '-' && next[from + 1]?.t.trim())) from++;
      const hyphen = next[from]?.t === '-';
      if (from >= next.length - 1 || naturalWidth(next.slice(0, hyphen ? from + 1 : from)) > room) break;
      next[from] = { ...next[from], t: hyphen ? '\u2011' : '\u00a0' };
    }
  }
}

const WORD_BULLETS: Record<string, [string, string]> = {
  '•': ['Symbol', '\uf0b7'], '▪': ['Wingdings', '\uf0a7'], '➢': ['Wingdings', '\uf0d8'], '✓': ['Wingdings', '\uf0fc'], '❖': ['Wingdings', '\uf076'],
};

function listInfo(text: string, row: Row, box: Box): ListInfo {
  // The number shares the line's baseline here, whatever it does in the PDF.
  const style = { ...row.chars[0].style, rise: undefined };
  const base = { markerX: row.x0 - box.left, style };
  const m = NUMBER.exec(text);
  if (!m || BULLET.test(text)) {
    // Bullets from symbol fonts: the codes Word itself uses, so they keep their size.
    const symbol = /symbol|wingdings|dingbats/i.test(style.font) ? WORD_BULLETS[text] : undefined;
    return symbol ? { ...base, kind: 'bullet', format: symbol[1], value: 1, style: { ...style, font: symbol[0], spacing: undefined, fit: undefined } }
      : { ...base, kind: 'bullet', format: text, value: 1 };
  }
  const format = `${m[1] ?? ''}%1${m[3]}`;
  if (/^\d/.test(m[2])) return { ...base, kind: 'decimal', format, value: Number(m[2]) };
  const upper = m[2] === m[2].toUpperCase();
  // "i" starts a roman list; "v" or "x" alone could be either, the caller's sequence settles it.
  if (/^[ivx]+$/i.test(m[2]) && (m[2].length > 1 || /i/i.test(m[2]))) return { ...base, kind: upper ? 'upperRoman' : 'lowerRoman', format, value: roman(m[2]) };
  return { ...base, kind: upper ? 'upperLetter' : 'lowerLetter', format, value: m[2].toLowerCase().charCodeAt(0) - 96 };
}
