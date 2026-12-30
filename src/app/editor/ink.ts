import type { DrawMode, DrawnPath } from './types';

type Point = { x: number; y: number };
const n = (v: number) => Math.round(v * 100) / 100;

const strokeData = (points: Point[]) => points.map((p, i) => `${i ? 'L' : 'M'}${n(p.x)} ${n(p.y)}`).join('');

/** A dragged shape as SVG path data, the way the page draws it. */
export function shapeData(kind: DrawMode, a: Point, b: Point, size: number): string {
  if (kind === 'rectangle') return `M${n(a.x)} ${n(a.y)}H${n(b.x)}V${n(b.y)}H${n(a.x)}Z`;
  if (kind === 'ellipse') {
    const [rx, ry] = [Math.max(Math.abs(b.x - a.x) / 2, 0.5), Math.max(Math.abs(b.y - a.y) / 2, 0.5)];
    const [cx, cy] = [(a.x + b.x) / 2, (a.y + b.y) / 2];
    return `M${n(cx - rx)} ${n(cy)}A${n(rx)} ${n(ry)} 0 1 0 ${n(cx + rx)} ${n(cy)}A${n(rx)} ${n(ry)} 0 1 0 ${n(cx - rx)} ${n(cy)}Z`;
  }
  let d = strokeData([a, b]);
  if (kind === 'arrow') {
    const angle = Math.atan2(b.y - a.y, b.x - a.x);
    const head = Math.max(size * 4, 10);
    for (const side of [-0.4, 0.4]) d += strokeData([b, { x: b.x - head * Math.cos(angle + side), y: b.y - head * Math.sin(angle + side) }]);
  }
  return d;
}

export function pathData(p: DrawnPath): string {
  const kind = p.kind ?? 'freehand';
  return kind !== 'freehand' && p.start && p.end ? shapeData(kind, p.start, p.end, p.size) : strokeData(p.points);
}

/** Several strokes as one path. */
export const strokesData = (strokes: Point[][]) => strokes.filter(s => s.length > 1).map(strokeData).join('');

/** The eraser as a cursor: the block grows with the size, and the ring is exactly what it takes away. */
export function eraserCursor(size: number): string {
  const block = Math.max(16, size * 0.84);
  const box = Math.ceil(Math.max(block, size) + 6);
  const c = box / 2;
  const k = block / 24;
  const at = (x: number, y: number) => `${n(c + (x - 16) * k)} ${n(c + (y - 17.5) * k)}`;
  const face = (points: Array<[number, number]>, fill: string) => `<path d="M${points.map(([x, y]) => at(x, y)).join('L')}Z" fill="${fill}" stroke="#80094F" stroke-width="0.6" stroke-linejoin="round"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${box}" height="${box}" viewBox="0 0 ${box} ${box}">`
    + `<g opacity="0.85"><path d="M${[[4, 16], [16, 4], [28, 16], [28, 19], [16, 31], [4, 19]].map(([x, y]) => at(x, y)).join('L')}Z" fill="#fff" stroke="#fff" stroke-width="2.4" stroke-linejoin="round"/>`
    + face([[4, 16], [16, 4], [28, 16], [16, 28]], '#FF7FD0') + face([[4, 16], [16, 28], [16, 31], [4, 19]], '#E63FA6') + face([[16, 28], [28, 16], [28, 19], [16, 31]], '#A81068')
    + `<path d="M${[[4, 16], [16, 4], [22, 10], [10, 22]].map(([x, y]) => at(x, y)).join('L')}Z" fill="#fff" fill-opacity="0.45"/></g>`
    + `<circle cx="${c}" cy="${c}" r="${size / 2}" fill="none" stroke="#fff" stroke-width="2.4"/><circle cx="${c}" cy="${c}" r="${size / 2}" fill="none" stroke="#3a0a26" stroke-width="1"/></svg>`;
  return `url('data:image/svg+xml;utf8,${encodeURIComponent(svg)}') ${Math.round(c)} ${Math.round(c)}, auto`;
}

/** Paths drawn at one zoom, as they are at another. */
export function zoomPaths(paths: DrawnPath[], from: number | undefined, to: number): DrawnPath[] {
  if (!from || from === to) return paths;
  const k = to / from;
  const at = (p: Point) => ({ x: p.x * k, y: p.y * k });
  return paths.map(p => ({ ...p, points: p.points.map(at), start: p.start && at(p.start), end: p.end && at(p.end), size: p.size * k }));
}
