/** Smooth shadings as gradient-filled shapes. */

import type { ShadingItem } from '../../content/interpreter';
import { getResource, resolveRef } from '../../parser/parser';
import { PDFArray, PDFDict, PDFNumber, PDFStream, type PDFObject, type PDFPageInfo, type PDFRef } from '../../types';
import type { Gradient, Segment, Shape } from './model';

type Objects = Map<string, PDFObject>;

const numbers = (d: PDFDict, key: string, objects: Objects): number[] | null => {
  const a = resolveRef(d.get(key) as PDFRef, objects);
  return a instanceof PDFArray ? a.items.map(i => { const v = resolveRef(i as PDFRef, objects); return v instanceof PDFNumber ? v.value : 0; }) : null;
};

/** Value of a one-input PDF function. */
function evaluate(raw: PDFObject | undefined, t: number, objects: Objects): number[] | null {
  const fn = resolveRef(raw as PDFRef, objects);
  if (fn instanceof PDFArray) {
    const parts = fn.items.map(f => evaluate(f, t, objects));
    return parts.every(p => p !== null) ? parts.flat() as number[] : null;
  }
  const dict = fn instanceof PDFStream ? fn.dict : fn instanceof PDFDict ? fn : null;
  if (!dict) return null;
  const [d0, d1] = numbers(dict, 'Domain', objects) ?? [0, 1];
  const x = Math.max(d0, Math.min(d1, t));
  switch (dict.getNumber('FunctionType')) {
    case 0: {
      const bits = dict.getNumber('BitsPerSample') ?? 8;
      const range = numbers(dict, 'Range', objects);
      const size = numbers(dict, 'Size', objects)?.[0] ?? 0;
      if (!(fn instanceof PDFStream) || (bits !== 8 && bits !== 16) || !range || size < 1) return null;
      const data = fn.getBytes();
      const n = range.length / 2;
      const at = ((x - d0) / (d1 - d0 || 1)) * (size - 1);
      const lo = Math.floor(at);
      const hi = Math.min(size - 1, lo + 1);
      const sample = (i: number, c: number) => (bits === 8 ? (data[i * n + c] ?? 0) / 255 : (((data[(i * n + c) * 2] ?? 0) << 8) | (data[(i * n + c) * 2 + 1] ?? 0)) / 65535);
      return Array.from({ length: n }, (_, c) => {
        const v = sample(lo, c) * (1 - at + lo) + sample(hi, c) * (at - lo);
        return range[c * 2] + v * (range[c * 2 + 1] - range[c * 2]);
      });
    }
    case 2: {
      const c0 = numbers(dict, 'C0', objects) ?? [0];
      const c1 = numbers(dict, 'C1', objects) ?? [1];
      const p = x ** (dict.getNumber('N') ?? 1);
      return c0.map((c, i) => c + p * (c1[i] - c));
    }
    case 3: {
      const fns = resolveRef(dict.get('Functions') as PDFRef, objects);
      const bounds = numbers(dict, 'Bounds', objects) ?? [];
      const encode = numbers(dict, 'Encode', objects) ?? [];
      if (!(fns instanceof PDFArray)) return null;
      const k = bounds.filter(b => x >= b).length;
      const [lo, hi] = [bounds[k - 1] ?? d0, bounds[k] ?? d1];
      const [e0, e1] = [encode[k * 2] ?? 0, encode[k * 2 + 1] ?? 1];
      return evaluate(fns.items[Math.min(k, fns.items.length - 1)], e0 + ((x - lo) / (hi - lo || 1)) * (e1 - e0), objects);
    }
    default: return null;
  }
}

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
  const coords = dict && numbers(dict, 'Coords', objects);
  const type = dict?.getNumber('ShadingType');
  if (!dict || !coords || (type !== 2 && type !== 3)) return null;
  // Without a clip the shading covers the whole page.
  const [x0, y0] = [Math.max(0, clip[0]), Math.max(0, clip[1])];
  const x1 = Math.min(clip[2], page.mediaBox.width);
  const y1 = Math.min(clip[3], page.mediaBox.height);
  if (x1 - x0 < 0.5 || y1 - y0 < 0.5) return null;

  const [d0, d1] = numbers(dict, 'Domain', objects) ?? [0, 1];
  const color = (t: number) => evaluate(dict.get('Function'), d0 + Math.max(0, Math.min(1, t)) * (d1 - d0), objects);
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
