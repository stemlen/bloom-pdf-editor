/** Smooth shadings as gradient-filled shapes. */

import type { ShadingItem } from '../../content/interpreter';
import { evaluateFunction, numbersIn } from '../../color/pdf-function';
import { getResource } from '../../parser/parser';
import { PDFDict, PDFStream, type PDFObject, type PDFPageInfo } from '../../types';
import type { Gradient, Segment, Shape } from './model';

type Objects = Map<string, PDFObject>;

function toHex(c: number[]): string {
  const rgb = c.length === 1 ? [c[0], c[0], c[0]] : c.length === 4 ? [0, 1, 2].map(i => (1 - c[i]) * (1 - c[3])) : c;
  return rgb.slice(0, 3).map(v => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
}

export function gradientShape(
  item: ShadingItem, page: PDFPageInfo, objects: Objects, point: (x: number, y: number) => [number, number],
  clip: [number, number, number, number], id: number,
): Shape | null {
  const raw = getResource(page.resources, 'Shading', item.name, objects);
  const dict = raw instanceof PDFStream ? raw.dict : raw instanceof PDFDict ? raw : null;
  const coords = dict && numbersIn(dict, 'Coords', objects);
  const type = dict?.getNumber('ShadingType');
  if (!dict || !coords || (type !== 2 && type !== 3)) return null;
  // Without a clip the shading covers the whole page.
  const [x0, y0] = [Math.max(0, clip[0]), Math.max(0, clip[1])];
  const x1 = Math.min(clip[2], page.mediaBox.width);
  const y1 = Math.min(clip[3], page.mediaBox.height);
  if (x1 - x0 < 0.5 || y1 - y0 < 0.5) return null;

  const [d0, d1] = numbersIn(dict, 'Domain', objects) ?? [0, 1];
  const color = (t: number) => evaluateFunction(dict.get('Function'), d0 + Math.max(0, Math.min(1, t)) * (d1 - d0), objects);
  const { a, b, c, d, e, f } = item.ctm;
  const place = (x: number, y: number) => point(x * a + y * c + e, x * b + y * d + f);
  let from = 0;
  let to = 1;
  let angle = 0;
  if (type === 2) {
    const [px, py] = place(coords[0], coords[1]);
    const [qx, qy] = place(coords[2], coords[3]);
    const length = Math.hypot(qx - px, qy - py);
    if (length < 0.01) return null;
    const [ux, uy] = [(qx - px) / length, (qy - py) / length];
    angle = (Math.atan2(uy, ux) * 180) / Math.PI;
    // Word runs a gradient from edge to edge of the shape: find where those lie on this one.
    const along = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => ((x - px) * ux + (y - py) * uy) / length);
    from = Math.min(...along);
    to = Math.max(...along);
  }
  const stops: Gradient['stops'] = [];
  for (let i = 0; i <= 8; i++) {
    const value = color(from + ((to - from) * i) / 8);
    if (!value) return null;
    stops.push({ at: i / 8, color: toHex(value) });
  }
  // The clip is the outline when it is one closed shape.
  const outline = item.clipPaths[item.clipPaths.length - 1];
  const curved = outline?.segments.some(s => s.type === 'C');
  const path = curved ? outline.segments.map((s): Segment => ({
    type: s.type, points: Array.from({ length: s.points.length >> 1 }, (_, i) => point(s.points[i * 2], s.points[i * 2 + 1])).flat(),
  })) : undefined;
  return {
    kind: 'shape', x: x0, y: y0, w: x1 - x0, h: y1 - y0, path, fill: stops[4].color, fillAlpha: 1, strokeWidth: 0, id,
    gradient: { stops, angle: type === 3 ? null : angle },
  };
}
