/**
 * Painting with patterns (ISO 32000-1 §8.7): repeated tiles and smooth shadings.
 *
 * The pattern is drawn on a canvas of its own, just the part an item covers and at
 * the target's resolution, and that canvas becomes the item's paint.
 */

import type { DisplayItem, PatternPaint } from '../content/interpreter';
import { paintSpace } from '../color/paint-color';
import { evaluateFunction, numbersIn } from '../color/pdf-function';
import { getResource, resolveRef } from '../parser/parser';
import { PDFArray, PDFBoolean, PDFDict, PDFStream, type PDFObject, type PDFPageInfo } from '../types';
import { parseTilingPattern, type TilingPattern } from './patterns';

type Objects = Map<string, PDFObject>;
export interface Box { x: number; y: number; width: number; height: number }

/** Draws a pattern's own content; `color` is for patterns without colours of their own. */
export type DrawTile = (ctx: CanvasRenderingContext2D, pattern: PDFStream, color: [number, number, number] | null) => Promise<void>;

const MAX_TILE = 3000;

function newCanvas(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(width));
  canvas.height = Math.max(1, Math.ceil(height));
  return canvas;
}

function boundsOf(m: DOMMatrix, { x, y, width, height }: Box): [number, number, number, number] {
  const pts = [[x, y], [x + width, y], [x, y + height], [x + width, y + height]].map(([px, py]) => [m.a * px + m.c * py + m.e, m.b * px + m.d * py + m.f]);
  const xs = pts.map(p => p[0]);
  const ys = pts.map(p => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** The pixels of the target an area covers, a little more on every side, or null when it is off the canvas. */
export function pixelsOf(ctx: CanvasRenderingContext2D, area: Box): Box | null {
  const [x0, y0, x1, y1] = boundsOf(ctx.getTransform(), area);
  const left = Math.max(0, Math.floor(x0) - 2);
  const top = Math.max(0, Math.floor(y0) - 2);
  const width = Math.min(ctx.canvas.width, Math.ceil(x1) + 2) - left;
  const height = Math.min(ctx.canvas.height, Math.ceil(y1) + 2) - top;
  return width > 0 && height > 0 ? { x: left, y: top, width, height } : null;
}

/** The pattern as a paint for `area` (in the space the items of this page are in), or null when it can't be drawn. */
export async function patternPaint(
  ctx: CanvasRenderingContext2D, paint: PatternPaint, area: Box, page: PDFPageInfo, objects: Objects, tiles: Map<string, HTMLCanvasElement>, drawTile: DrawTile,
): Promise<CanvasPattern | null> {
  const raw = getResource(page.resources, 'Pattern', paint.name, objects);
  const box = pixelsOf(ctx, area);
  if (!raw || !box) return null;
  const surface = newCanvas(box.width, box.height);
  const sctx = surface.getContext('2d')!;
  const base = new DOMMatrix([1, 0, 0, 1, -box.x, -box.y]).multiply(ctx.getTransform());
  sctx.setTransform(base);

  const tiling = parseTilingPattern(raw, objects);
  if (tiling) await paintTiles(sctx, tiling, paint, tiles, drawTile);
  else {
    const dict = raw instanceof PDFDict ? raw : null;
    const shading = dict?.get('Shading');
    if (!dict || !shading) return null;
    const m = numbersIn(dict, 'Matrix', objects);
    if (m?.length === 6) sctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
    if (!paintShading(sctx, resolveRef(shading, objects), objects, true)) return null;
  }
  const pattern = ctx.createPattern(surface, 'no-repeat');
  pattern?.setTransform(base.inverse());
  return pattern;
}

async function paintTiles(ctx: CanvasRenderingContext2D, t: TilingPattern, paint: PatternPaint, tiles: Map<string, HTMLCanvasElement>, drawTile: DrawTile): Promise<void> {
  ctx.transform(...t.matrix);
  const m = ctx.getTransform();
  if (Math.abs(m.a * m.d - m.b * m.c) < 1e-9) return;
  const x0 = Math.min(t.bbox[0], t.bbox[2]);
  const y0 = Math.min(t.bbox[1], t.bbox[3]);
  const w = Math.abs(t.bbox[2] - t.bbox[0]);
  const h = Math.abs(t.bbox[3] - t.bbox[1]);
  if (!w || !h) return;
  const dx = Math.abs(t.xStep) || w;
  const dy = Math.abs(t.yStep) || h;
  const color = t.paintType === 2 ? paint.color : null;
  const cell = async (target: CanvasRenderingContext2D, x: number, y: number) => {
    target.save();
    target.translate(x, y);
    target.beginPath();
    target.rect(x0, y0, w, h);
    target.clip();
    await drawTile(target, t.stream, color);
    target.restore();
  };

  // The tiles that show on this canvas.
  const [vx0, vy0, vx1, vy1] = boundsOf(m.inverse(), { x: 0, y: 0, width: ctx.canvas.width, height: ctx.canvas.height });
  const [i0, i1] = [Math.floor((vx0 - x0 - w) / dx) + 1, Math.ceil((vx1 - x0) / dx) - 1];
  const [j0, j1] = [Math.floor((vy0 - y0 - h) / dy) + 1, Math.ceil((vy1 - y0) / dy) - 1];
  if (i1 < i0 || j1 < j0) return;
  if ((i1 - i0 + 1) * (j1 - j0 + 1) <= 12) {
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) await cell(ctx, i * dx, j * dy);
    return;
  }

  const tw = Math.max(1, Math.min(MAX_TILE, Math.round(dx * Math.hypot(m.a, m.b))));
  const th = Math.max(1, Math.min(MAX_TILE, Math.round(dy * Math.hypot(m.c, m.d))));
  const key = `${paint.name}/${color ?? ''}/${tw}x${th}`;
  let tile = tiles.get(key);
  if (!tile) {
    tile = newCanvas(tw, th);
    const tctx = tile.getContext('2d')!;
    tctx.setTransform(tw / dx, 0, 0, th / dy, (-x0 * tw) / dx, (-y0 * th) / dy);
    // Tiles larger than their step reach into the next ones.
    const over = (size: number, step: number) => Math.min(4, Math.max(0, Math.ceil(size / step - 1.001)));
    for (let j = -over(h, dy); j <= 0; j++) for (let i = -over(w, dx); i <= 0; i++) await cell(tctx, i * dx, j * dy);
    tiles.set(key, tile);
  }
  const repeated = ctx.createPattern(tile, 'repeat');
  if (!repeated) return;
  repeated.setTransform(new DOMMatrix([dx / tw, 0, 0, dy / th, x0, y0]));
  ctx.fillStyle = repeated;
  ctx.fillRect(vx0, vy0, vx1 - vx0, vy1 - vy0);
}

/** Paints an axial or radial shading over the whole canvas (or clip). False for kinds that aren't drawn. */
export function paintShading(ctx: CanvasRenderingContext2D, raw: PDFObject | undefined, objects: Objects, asPattern = false): boolean {
  const dict = raw instanceof PDFStream ? raw.dict : raw instanceof PDFDict ? raw : null;
  const type = dict?.getNumber('ShadingType');
  const coords = dict && numbersIn(dict, 'Coords', objects);
  if (!dict || !coords || !((type === 2 && coords.length >= 4) || (type === 3 && coords.length >= 6))) {
    console.warn(`[Renderer] Shading of type ${type} isn't drawn.`);
    return false;
  }
  const space = paintSpace(dict.get('ColorSpace'), objects);
  const css = (v: number[]) => `rgb(${space.rgb(v).map(c => Math.round(c * 255)).join(',')})`;
  const m = ctx.getTransform();
  if (Math.abs(m.a * m.d - m.b * m.c) < 1e-9) return true;
  const [x0, y0, x1, y1] = boundsOf(m.inverse(), { x: 0, y: 0, width: ctx.canvas.width, height: ctx.canvas.height });
  const fill = () => ctx.fillRect(x0, y0, x1 - x0, y1 - y0);

  const back = asPattern ? numbersIn(dict, 'Background', objects) : null;
  if (back) { ctx.fillStyle = css(back); fill(); }

  const [d0, d1] = numbersIn(dict, 'Domain', objects) ?? [0, 1];
  const ends = resolveRef(dict.get('Extend') ?? new PDFArray([]), objects);
  const extend = [0, 1].map(i => { const v = ends instanceof PDFArray ? ends.get(i) : undefined; return v instanceof PDFBoolean && v.value; });
  const grad = type === 2 ? ctx.createLinearGradient(coords[0], coords[1], coords[2], coords[3])
    : ctx.createRadialGradient(coords[0], coords[1], Math.max(0, coords[2]), coords[3], coords[4], Math.max(0, coords[5]));
  if (!extend[0]) grad.addColorStop(0, 'transparent');
  const steps = 64;
  for (let i = 0; i <= steps; i++) {
    const v = evaluateFunction(dict.get('Function'), d0 + ((d1 - d0) * i) / steps, objects);
    if (!v) return false;
    grad.addColorStop(i / steps, css(v));
  }
  if (!extend[1]) grad.addColorStop(1, 'transparent');
  ctx.save();
  const bbox = numbersIn(dict, 'BBox', objects);
  if (bbox?.length === 4) { ctx.beginPath(); ctx.rect(bbox[0], bbox[1], bbox[2] - bbox[0], bbox[3] - bbox[1]); ctx.clip(); }
  ctx.fillStyle = grad;
  fill();
  ctx.restore();
  return true;
}

/** Items of a pattern without colours of its own, in the colour it is used with. */
export function inColor(items: DisplayItem[], color: [number, number, number]): DisplayItem[] {
  return items.map(item => {
    if (item.type === 'path') return { ...item, fillColor: item.fillColor && color, strokeColor: item.strokeColor && color };
    if (item.type === 'text' || item.type === 'image') return { ...item, fillColor: color };
    return item;
  });
}
