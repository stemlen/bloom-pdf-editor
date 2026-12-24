/**
 * A page with /Rotate is shown turned, while its text, form fields and links
 * keep their unturned coordinates. uprightPage() writes the turn into the page
 * itself: it looks exactly the same, but /Rotate is 0 and what is up on screen
 * is up in the file, so every editing tool works on it as on any other page.
 */

import { concatBytes, compileContentStream, isolateGraphicsState } from '../editor/stream-compiler';
import type { EditorHistoryEntry } from '../editing/editor-history';
import { getPageContentBytes, resolveRef } from '../parser/parser';
import {
  PDFArray, PDFDict, PDFNumber, PDFRef, PDFStream,
  type PDFDocumentData, type PDFObject, type PDFRectangle,
} from '../types';

type Matrix = [number, number, number, number, number, number];
type Resolve = (o: PDFObject | null | undefined) => PDFObject | null | undefined;
type Alloc = (o: PDFObject) => PDFRef;

const mul = (a: Matrix, b: Matrix): Matrix => [
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
];

function turnMatrix(rotate: number, { x, y, width: w, height: h }: PDFRectangle): Matrix {
  if (rotate === 90) return [0, -1, 1, 0, -y, w + x];
  if (rotate === 180) return [-1, 0, 0, -1, w + x, h + y];
  return [0, 1, -1, 0, h + y, -x];
}

const numbers = (o: PDFObject | null | undefined, resolve: Resolve): number[] | null => {
  const arr = resolve(o);
  if (!(arr instanceof PDFArray)) return null;
  return arr.items.map((v) => { const n = resolve(v); return n instanceof PDFNumber ? n.value : 0; });
};
const pdfNumbers = (v: number[]) => new PDFArray(v.map((n) => new PDFNumber(Math.round(n * 1e5) / 1e5)));

const turnPoints = (v: number[], m: Matrix) => v.map((_, i) => {
  const x = v[i - (i % 2)];
  const y = v[i - (i % 2) + 1] ?? 0;
  return i % 2 ? m[1] * x + m[3] * y + m[5] : m[0] * x + m[2] * y + m[4];
});
function turnRect(v: number[], m: Matrix): number[] {
  const [x0, y0, x1, y1] = turnPoints(v, m);
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
}
const toRectangle = ([x0, y0, x1, y1]: number[]): PDFRectangle => ({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });

const matrixOf = (dict: PDFDict, resolve: Resolve): Matrix => {
  const v = numbers(dict.get('Matrix'), resolve);
  return v?.length === 6 ? (v as Matrix) : [1, 0, 0, 1, 0, 0];
};
const withMatrix = (dict: PDFDict, m: Matrix) => {
  const copy = new PDFDict([...dict.entries()]);
  copy.set('Matrix', pdfNumbers(m));
  return copy;
};

/** Turn one annotation: where it sits, and its stored appearance. */
function turnAnnotation(annot: PDFDict, m: Matrix, rotate: number, resolve: Resolve, alloc: Alloc): void {
  const rect = numbers(annot.get('Rect'), resolve);
  if (rect?.length === 4) annot.set('Rect', pdfNumbers(turnRect(rect, m)));
  for (const key of ['QuadPoints', 'L', 'Vertices', 'CL']) {
    const v = numbers(annot.get(key), resolve);
    if (v) annot.set(key, pdfNumbers(turnPoints(v, m)));
  }
  const ink = resolve(annot.get('InkList'));
  if (ink instanceof PDFArray) annot.set('InkList', new PDFArray(ink.items.map((p) => pdfNumbers(turnPoints(numbers(p, resolve) ?? [], m)))));
  annot.delete('RD');

  const look = resolve(annot.get('MK'));
  if (look instanceof PDFDict) {
    const r = resolve(look.get('R'));
    const copy = new PDFDict([...look.entries()]);
    const next = ((((r instanceof PDFNumber ? r.value : 0) - rotate) % 360) + 360) % 360;
    if (next) copy.set('R', new PDFNumber(next));
    else copy.delete('R');
    annot.set('MK', copy);
  }

  // Appearances can be shared with other pages, so they are copied first.
  const spin: Matrix = [m[0], m[1], m[2], m[3], 0, 0];
  const turnAppearance = (o: PDFObject): PDFObject => {
    const v = resolve(o);
    if (v instanceof PDFStream) return alloc(new PDFStream(withMatrix(v.dict, mul(matrixOf(v.dict, resolve), spin)), v.rawBytes, v.decodedBytes));
    if (v instanceof PDFDict) return new PDFDict([...v.entries()].map(([k, s]) => [k, turnAppearance(s)] as [string, PDFObject]));
    return o;
  };
  const ap = annot.get('AP');
  if (ap) annot.set('AP', turnAppearance(ap));
}

const wrapContent = (bytes: Uint8Array, m: Matrix): Uint8Array => concatBytes(
  new TextEncoder().encode(`q ${m.map((v) => +v.toFixed(5)).join(' ')} cm\n`),
  concatBytes(isolateGraphicsState(bytes), new TextEncoder().encode('\nQ\n')),
);

/**
 * Returns null when the page is already upright, else a function that brings
 * earlier undo snapshots of the page into line with it.
 */
export async function uprightPage(
  doc: PDFDocumentData, pageIndex: number,
): Promise<((entry: EditorHistoryEntry) => void) | null> {
  const page = doc.pages[pageIndex];
  const rotate = page ? ((page.rotate % 360) + 360) % 360 : 0;
  if (rotate !== 90 && rotate !== 180 && rotate !== 270) return null;
  const { objects } = doc;
  const oldResources = page.resources;
  const m = turnMatrix(rotate, page.mediaBox);
  const stream = await compileContentStream(wrapContent(getPageContentBytes(page, objects), m), true);
  // Another render of the same page got here first.
  if (((page.rotate % 360) + 360) % 360 !== rotate) return null;

  const resolve: Resolve = (o) => (o instanceof PDFRef ? resolveRef(o, objects) : o);
  let next = 0;
  for (const key of objects.keys()) next = Math.max(next, parseInt(key, 10) || 0);
  const alloc: Alloc = (o) => {
    const ref = new PDFRef(++next, 0);
    objects.set(ref.toKey(), o);
    return ref;
  };

  const turnBox = (b: PDFRectangle) => turnRect([b.x, b.y, b.x + b.width, b.y + b.height], m);
  const media = turnBox(page.mediaBox);
  const crop = turnBox(page.cropBox);
  for (const key of ['BleedBox', 'TrimBox', 'ArtBox']) {
    const v = numbers(page.dict.get(key), resolve);
    if (v?.length === 4) page.dict.set(key, pdfNumbers(turnRect(v, m)));
  }
  page.dict.set('MediaBox', pdfNumbers(media));
  page.dict.set('CropBox', pdfNumbers(crop));
  // Set rather than removed: the page tree may pass a /Rotate down.
  page.dict.set('Rotate', new PDFNumber(0));

  // Patterns are anchored to the page, not to the turned content.
  const patterns = resolve(page.resources.get('Pattern'));
  if (patterns instanceof PDFDict && [...patterns.entries()].length > 0) {
    const turned = new PDFDict([...patterns.entries()].map(([name, o]) => {
      const p = resolve(o);
      if (p instanceof PDFStream) return [name, alloc(new PDFStream(withMatrix(p.dict, mul(matrixOf(p.dict, resolve), m)), p.rawBytes, p.decodedBytes))];
      if (p instanceof PDFDict) return [name, alloc(withMatrix(p, mul(matrixOf(p, resolve), m)))];
      return [name, o];
    }) as [string, PDFObject][]);
    const resources = new PDFDict([...page.resources.entries()]);
    resources.set('Pattern', turned);
    page.dict.set('Resources', resources);
    page.resources = resources;
  }

  const annots = resolve(page.dict.get('Annots'));
  if (annots instanceof PDFArray) {
    for (const item of annots.items) {
      const annot = resolve(item);
      if (annot instanceof PDFDict) turnAnnotation(annot, m, rotate, resolve, alloc);
    }
  }

  // A new stream: the old one may be shared with another page.
  const contents = alloc(stream);
  page.dict.set('Contents', contents);
  page.contentRefs = [contents];
  page.mediaBox = toRectangle(media);
  page.cropBox = toRectangle(crop);
  page.rotate = 0;

  return (entry) => {
    if (entry.pageIndex !== pageIndex) return;
    entry.contentBytes = wrapContent(entry.contentBytes, m);
    if (entry.resources === oldResources) entry.resources = page.resources;
    const saved = entry.annotSnapshot.objects;
    const inSnapshot: Resolve = (o) => (o instanceof PDFRef ? saved.get(o.toKey()) ?? resolve(o) : o);
    for (const key of entry.annotSnapshot.annotRefKeys) {
      const annot = saved.get(key);
      if (annot instanceof PDFDict) turnAnnotation(annot, m, rotate, inSnapshot, alloc);
    }
  };
}
