/** Watermarks a page is papered with: one tile, with a logo or words on it, repeated behind the content. */

import { interpretPage, type PathItem } from '../content/interpreter';
import { parseContentStream } from '../content/operator-lexer';
import { getPageContentBytes, getResource, resolveRef } from '../parser/parser';
import { parseTilingPattern } from '../render/patterns';
import { PDFDict, PDFNumber, PDFStream, type PDFObject, type PDFPageInfo } from '../types';
import type { DetectedWatermark } from './watermark-detector';

type Objects = Map<string, PDFObject>;

/** How much of the page the tiles have to cover, and how often they repeat. */
const MIN_COVER = 0.35;
const MIN_TILES = 4;
/** Smaller tiles, in points, are textures. */
const MIN_TILE = 15;

const patternPaths = (page: PDFPageInfo, objects: Objects) =>
  interpretPage(getPageContentBytes(page, objects), page, objects).displayList
    .filter((item): item is PathItem & { fillPattern: object } => item.type === 'path' && !!item.fillPattern);

export function detectPatternWatermarks(page: PDFPageInfo, objects: Objects, pageIndex: number): DetectedWatermark[] {
  const byName = new Map<string, PathItem[]>();
  for (const item of patternPaths(page, objects)) byName.set(item.fillPattern.name, [...(byName.get(item.fillPattern.name) ?? []), item]);
  const { x: px, y: py, width: pw, height: ph } = page.mediaBox;
  const found: DetectedWatermark[] = [];
  for (const [name, items] of byName) {
    const raw = getResource(page.resources, 'Pattern', name, objects);
    const tile = raw && parseTilingPattern(raw, objects);
    if (!tile) continue;
    const areas = items.map(({ x, y, width, height }) => ({
      x0: Math.max(px, x), y0: Math.max(py, y), x1: Math.min(px + pw, x + width), y1: Math.min(py + ph, y + height),
    })).filter(a => a.x1 > a.x0 && a.y1 > a.y0);
    const covered = areas.reduce((sum, a) => sum + (a.x1 - a.x0) * (a.y1 - a.y0), 0);
    const [a, b, c, d, e, f] = tile.matrix;
    const [dx, dy] = [Math.abs(tile.xStep), Math.abs(tile.yStep)];
    const [w, h] = [dx * Math.hypot(a, b), dy * Math.hypot(c, d)];
    const cell = dx * dy * Math.abs(a * d - b * c);
    if (covered < pw * ph * MIN_COVER || w < MIN_TILE || h < MIN_TILE || !cell || covered / cell < MIN_TILES) continue;

    // Only tiles with a picture or words on them; lines and dots are decoration.
    const own = resolveRef(tile.stream.dict.get('Resources') ?? page.resources, objects);
    const { displayList } = interpretPage(tile.stream.getBytes(), { ...page, resources: own instanceof PDFDict ? own : page.resources }, objects);
    const words = displayList.flatMap(i => (i.type === 'text' && i.text.trim() ? [i.text.trim()] : []));
    const pictures = displayList.filter(i => i.type === 'image' || i.type === 'form');
    if (!words.length && !pictures.length) continue;

    const marks = displayList.flatMap(i => (i.type === 'image' || (i.type === 'text' && i.text.trim()) ? [i] : []));
    const [bx0, by0, bx1, by1] = tile.bbox;
    const box = marks.length ? {
      x0: Math.max(Math.min(bx0, bx1), Math.min(...marks.map(m => m.x))), x1: Math.min(Math.max(bx0, bx1), Math.max(...marks.map(m => m.x + m.width))),
      y0: Math.max(Math.min(by0, by1), Math.min(...marks.map(m => m.y))), y1: Math.min(Math.max(by0, by1), Math.max(...marks.map(m => m.y + m.height))),
    } : { x0: Math.min(bx0, bx1), x1: Math.max(bx0, bx1), y0: Math.min(by0, by1), y1: Math.max(by0, by1) };

    found.push({
      id: `pattern-${pageIndex}-${name}`,
      type: 'pattern',
      confidence: 0.85,
      ...(words.length ? { text: words.join(' ') } : {}),
      isTiled: true,
      positions: places(areas),
      pageIndex,
      detectionMethod: 'content-analysis',
      metadata: { patternName: name },
    });

    /** Where each repeat is on the page, by its middle. */
    function places(on: typeof areas): DetectedWatermark['positions'] {
      const det = a * d - b * c;
      const [x0, y0, x1, y1] = [Math.min(...on.map(r => r.x0)), Math.min(...on.map(r => r.y0)), Math.max(...on.map(r => r.x1)), Math.max(...on.map(r => r.y1))];
      const corners = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => [(d * (x - e) - c * (y - f)) / det, (a * (y - f) - b * (x - e)) / det]);
      const span = (i: number, step: number) => [Math.floor(Math.min(...corners.map(p => p[i])) / step) - 1, Math.ceil(Math.max(...corners.map(p => p[i])) / step) + 1];
      const [i0, i1] = span(0, dx);
      const [j0, j1] = span(1, dy);
      const [mx, my] = [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2];
      const [mw, mh] = [box.x1 - box.x0, box.y1 - box.y0];
      const width = Math.abs(a) * mw + Math.abs(c) * mh;
      const height = Math.abs(b) * mw + Math.abs(d) * mh;
      const out: DetectedWatermark['positions'] = [];
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1 && out.length < 300; i++) {
        const [ux, uy] = [mx + i * dx, my + j * dy];
        const [x, y] = [a * ux + c * uy + e, b * ux + d * uy + f];
        const r = on.find(q => x > q.x0 && x < q.x1 && y > q.y0 && y < q.y1);
        if (!r) continue;
        const [l, t, rt, bt] = [Math.max(r.x0, x - width / 2), Math.min(r.y1, y + height / 2), Math.min(r.x1, x + width / 2), Math.max(r.y0, y - height / 2)];
        out.push({ x: (l + rt) / 2, y: (t + bt) / 2, width: rt - l, height: t - bt });
      }
      return out;
    }
  }
  return found;
}

/** Stops the page painting these patterns, and changes nothing else. Returns how many paintings are gone. */
export function removePatternWatermarks(page: PDFPageInfo, objects: Objects, names: Set<string>): number {
  if (!page.contentRefs.length) return 0;
  const content = getPageContentBytes(page, objects);
  const instructions = parseContentStream(content);
  const out = new Uint8Array(content);
  let gone = 0;
  for (const item of patternPaths(page, objects)) {
    const at = item.sourceInstructionIndex === undefined ? undefined : instructions[item.sourceInstructionIndex];
    if (!names.has(item.fillPattern.name) || !at) continue;
    // The same path, only its outline or nothing at all; as long as before, so all else stays in place.
    const instead = { f: 'n', F: 'n', 'f*': 'n ', B: 'S', 'B*': 'S ', b: 's', 'b*': 's ' }[at.operator];
    if (!instead || String.fromCharCode(...out.subarray(at.offset, at.offset + at.operator.length)) !== at.operator) continue;
    for (let i = 0; i < instead.length; i++) out[at.offset + i] = instead.charCodeAt(i);
    gone++;
  }
  if (!gone) return 0;
  page.contentRefs.forEach((ref, i) => {
    const bytes = i ? new Uint8Array(0) : out;
    objects.set(ref.toKey(), new PDFStream(new PDFDict([['Length', new PDFNumber(bytes.length)]]), bytes, bytes));
  });
  return gone;
}
