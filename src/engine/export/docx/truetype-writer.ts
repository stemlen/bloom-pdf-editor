/** Build a small TrueType font from glyph outlines: the only kind of font Word embeds everywhere. */

import { assembleSfnt, buildNameTable, buildOS2Table, buildPostTable } from '../../fonts/cff-wrapper';
import { buildCmap } from '../../fonts/font-repair';
import type { GlyphCommand } from '../../fonts/truetype-parser';

export interface OutlineGlyph {
  /** Path in ems, y up. */
  path: GlyphCommand[];
  /** Advance in ems. */
  width: number;
}

export interface FontInfo {
  family: string;
  bold: boolean;
  italic: boolean;
  /** Embedding permission of the source, as in OS/2 fsType. */
  permission: number;
}

const EM = 2048;

interface Point { x: number; y: number; on: boolean }

/** Contours of on- and off-curve points; cubic curves become pairs of quadratic ones that stay within half a unit. */
function contoursOf(path: GlyphCommand[]): Point[][] {
  const out: Point[][] = [];
  let points: Point[] = [];
  let cubic = false;
  let [x, y] = [0, 0];
  const put = (px: number, py: number, on: boolean) => points.push({ x: Math.round(px), y: Math.round(py), on });
  const finish = () => {
    // The start is drawn once.
    while (points.length > 1 && points[0].on && points[points.length - 1].on && points[0].x === points[points.length - 1].x && points[0].y === points[points.length - 1].y) points.pop();
    if (points.length > 2) out.push(points);
    points = [];
  };
  for (const { type, args } of path) {
    const a = args.map(v => v * EM);
    if (type === 'M') { finish(); put(a[0], a[1], true); [x, y] = a; }
    else if (type === 'L') { put(a[0], a[1], true); [x, y] = a; }
    else if (type === 'Q') { put(a[0], a[1], false); put(a[2], a[3], true); [x, y] = [a[2], a[3]]; }
    else if (type === 'C') {
      cubic = true;
      const [x1, y1, x2, y2, x3, y3] = a;
      const error = (Math.sqrt(3) / 36) * Math.hypot(x3 - 3 * x2 + 3 * x1 - x, y3 - 3 * y2 + 3 * y1 - y);
      const n = Math.max(1, Math.min(8, Math.ceil(Math.cbrt(error / 0.5))));
      const at = (t: number, p0: number, p1: number, p2: number, p3: number) => {
        const u = 1 - t;
        return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
      };
      const slope = (t: number, p0: number, p1: number, p2: number, p3: number) => {
        const u = 1 - t;
        return 3 * (u * u * (p1 - p0) + 2 * u * t * (p2 - p1) + t * t * (p3 - p2));
      };
      for (let i = 0; i < n; i++) {
        const [t0, t1] = [i / n, (i + 1) / n];
        const h = (t1 - t0) / 4;
        const mid = (p0: number, p1: number, p2: number, p3: number) =>
          (at(t0, p0, p1, p2, p3) + at(t1, p0, p1, p2, p3)) / 2 + h * (slope(t0, p0, p1, p2, p3) - slope(t1, p0, p1, p2, p3));
        put(mid(x, x1, x2, x3), mid(y, y1, y2, y3), false);
        put(at(t1, x, x1, x2, x3), at(t1, y, y1, y2, y3), true);
      }
      [x, y] = [x3, y3];
    } else finish();
  }
  finish();
  // PostScript outlines run the other way round.
  if (cubic) for (const c of out) c.reverse();
  return out;
}

interface Box { x0: number; y0: number; x1: number; y1: number }

function glyfEntry(contours: Point[][]): { data: Uint8Array; box: Box; points: number } {
  const all = contours.flat();
  if (all.length === 0) return { data: new Uint8Array(0), box: { x0: 0, y0: 0, x1: 0, y1: 0 }, points: 0 };
  const xs = all.map(p => p.x);
  const ys = all.map(p => p.y);
  const box = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  const out: number[] = [];
  const i16 = (v: number) => out.push((v >> 8) & 255, v & 255);
  [contours.length, box.x0, box.y0, box.x1, box.y1].forEach(i16);
  let end = -1;
  for (const c of contours) i16(end += c.length);
  i16(0); // no instructions
  const flags: number[] = [];
  const dx: number[] = [];
  const dy: number[] = [];
  const delta = (d: number, bytes: number[], short: number, same: number): number => {
    if (d === 0) return same;
    if (Math.abs(d) < 256) { bytes.push(Math.abs(d)); return short | (d > 0 ? same : 0); }
    bytes.push((d >> 8) & 255, d & 255);
    return 0;
  };
  let [px, py] = [0, 0];
  for (const p of all) {
    flags.push((p.on ? 1 : 0) | delta(p.x - px, dx, 2, 16) | delta(p.y - py, dy, 4, 32));
    [px, py] = [p.x, p.y];
  }
  out.push(...flags, ...dx, ...dy);
  while (out.length % 4) out.push(0);
  return { data: Uint8Array.from(out), box, points: all.length };
}

/** Blocks a font says it covers; Word goes by these to choose a font for a letter. */
const RANGES: Array<[number, number, number]> = [
  [0, 0x20, 0x7e], [1, 0xa0, 0xff], [2, 0x100, 0x17f], [3, 0x180, 0x24f], [7, 0x370, 0x3ff], [9, 0x400, 0x52f], [31, 0x2000, 0x206f],
  [32, 0x2070, 0x209f], [33, 0x20a0, 0x20cf], [35, 0x2100, 0x214f], [36, 0x2150, 0x218f], [37, 0x2190, 0x21ff], [38, 0x2200, 0x22ff], [39, 0x2300, 0x23ff],
  [43, 0x2500, 0x257f], [45, 0x25a0, 0x25ff], [46, 0x2600, 0x26ff], [47, 0x2700, 0x27bf], [48, 0x3000, 0x303f], [49, 0x3040, 0x309f], [50, 0x30a0, 0x30ff],
  [56, 0xac00, 0xd7af], [59, 0x4e00, 0x9fff], [60, 0xe000, 0xf8ff],
];

/** `glyphs`: character → outline. */
export function writeTrueType(glyphs: Map<number, OutlineGlyph>, info: FontInfo): Uint8Array {
  const missing: OutlineGlyph = { width: 0.5, path: [] };
  const list = [missing];
  const ids = new Map<OutlineGlyph, number>();
  const map = new Map<number, number>();
  for (const [cp, g] of [...glyphs].sort((a, b) => a[0] - b[0])) {
    let id = ids.get(g);
    if (id === undefined) { ids.set(g, id = list.length); list.push(g); }
    map.set(cp, id);
  }
  const drawn = list.map((g) => {
    const contours = contoursOf(g.path);
    return { contours: contours.length, ...glyfEntry(contours), width: Math.max(0, Math.min(0x7fff, Math.round(g.width * EM))) };
  });
  const inked = drawn.filter(g => g.points > 0);
  const least = (f: (b: Box) => number) => inked.reduce((m, g) => Math.min(m, f(g.box)), Infinity);
  const box: Box = inked.length ? { x0: least(b => b.x0), y0: least(b => b.y0), x1: -least(b => -b.x1), y1: -least(b => -b.y1) } : { x0: 0, y0: 0, x1: 0, y1: 0 };
  const ascent = Math.max(Math.round(EM * 0.75), box.y1);
  const descent = Math.min(-Math.round(EM * 0.2), box.y0);

  const loca = new DataView(new ArrayBuffer((drawn.length + 1) * 4));
  const glyf = new Uint8Array(drawn.reduce((n, g) => n + g.data.length, 0));
  let at = 0;
  drawn.forEach((g, i) => { loca.setUint32(i * 4, at); glyf.set(g.data, at); at += g.data.length; });
  loca.setUint32(drawn.length * 4, at);

  const hmtx = new DataView(new ArrayBuffer(drawn.length * 4));
  drawn.forEach((g, i) => { hmtx.setUint16(i * 4, g.width); hmtx.setInt16(i * 4 + 2, g.box.x0); });

  const head = new DataView(new ArrayBuffer(54));
  head.setUint32(0, 0x00010000); head.setUint32(4, 0x00010000); head.setUint32(12, 0x5f0f3cf5);
  head.setUint16(16, 0x000b); head.setUint16(18, EM);
  // A fixed date, so the same PDF gives the same file.
  head.setUint32(24, 0xd0000000); head.setUint32(32, 0xd0000000);
  [box.x0, box.y0, box.x1, box.y1].forEach((v, i) => head.setInt16(36 + i * 2, v));
  head.setUint16(44, (info.bold ? 1 : 0) | (info.italic ? 2 : 0));
  head.setUint16(46, 8); head.setInt16(48, 2); head.setInt16(50, 1);

  const hhea = new DataView(new ArrayBuffer(36));
  hhea.setUint32(0, 0x00010000); hhea.setInt16(4, ascent); hhea.setInt16(6, descent);
  hhea.setUint16(10, Math.max(...drawn.map(g => g.width)));
  hhea.setInt16(12, box.x0);
  hhea.setInt16(14, Math.min(0, ...inked.map(g => g.width - g.box.x1)));
  hhea.setInt16(16, box.x1); hhea.setInt16(18, 1); hhea.setUint16(34, drawn.length);

  const maxp = new DataView(new ArrayBuffer(32));
  maxp.setUint32(0, 0x00010000); maxp.setUint16(4, drawn.length);
  maxp.setUint16(6, Math.max(0, ...drawn.map(g => g.points))); maxp.setUint16(8, Math.max(0, ...drawn.map(g => g.contours)));
  maxp.setUint16(14, 2); maxp.setUint16(24, 512);

  const os2 = buildOS2Table(info.family, info.bold ? 700 : 400, info.bold, info.italic, ascent, descent);
  const v = new DataView(os2.buffer);
  const codes = [...map.keys()];
  const bits = [0, 0, 0, 0];
  for (const [bit, from, to] of RANGES) if (codes.some(c => c >= from && c <= to)) bits[bit >> 5] |= 1 << (bit & 31);
  bits.forEach((b, i) => v.setUint32(42 + i * 4, b >>> 0));
  v.setUint16(8, info.permission);
  v.setInt16(2, Math.round(drawn.reduce((n, g) => n + g.width, 0) / drawn.length));
  v.setUint16(64, Math.min(0xffff, ...codes)); v.setUint16(66, Math.min(0xffff, Math.max(0, ...codes)));
  v.setUint32(78, 1 | (codes.some(c => c > 0xff && c < 0x180) ? 2 : 0) | (codes.some(c => c >= 0x400 && c < 0x530) ? 4 : 0) | (codes.some(c => c >= 0x370 && c < 0x400) ? 8 : 0));
  v.setInt16(86, Math.round(EM * 0.5)); v.setInt16(88, Math.round(EM * 0.7));

  const raw = (d: DataView) => new Uint8Array(d.buffer);
  return assembleSfnt(0x00010000, [
    { tag: 'OS/2', data: os2 },
    { tag: 'cmap', data: buildCmap(map) },
    // Smooth edges at every size: there are no hints to follow.
    { tag: 'gasp', data: Uint8Array.of(0, 1, 0, 1, 255, 255, 0, 15) },
    { tag: 'glyf', data: glyf.length ? glyf : new Uint8Array(4) },
    { tag: 'head', data: raw(head) },
    { tag: 'hhea', data: raw(hhea) },
    { tag: 'hmtx', data: raw(hmtx) },
    { tag: 'loca', data: raw(loca) },
    { tag: 'maxp', data: raw(maxp) },
    { tag: 'name', data: buildNameTable(info.family, info.bold, info.italic) },
    { tag: 'post', data: buildPostTable(info.italic ? -12 : 0) },
    { tag: 'prep', data: Uint8Array.of(0xb8, 0x01, 0xff, 0x85, 0xb0, 0x04, 0x8d) },
  ]);
}
