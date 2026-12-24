/** Change drawings and marks that are already on a page: move, resize, recolour. */
import { decodeTextString } from '../forms/detect-fields';
import { encodeTextString } from '../forms/text-string';
import { resolveRef } from '../parser/parser';
import {
  PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString,
  type PDFDocumentData, type PDFObject, type PDFRectangle,
} from '../types';
import { addAnnotationToPage, createAnnotationDict, removeAnnotationFromPage, type Annotation, type LineAnnotation } from './annotation-engine';

type RGB = [number, number, number];
const TEXT_MARKS = ['Highlight', 'Underline', 'StrikeOut', 'Squiggly'] as const;
const SHAPES = ['Square', 'Circle', 'Line', 'Ink'] as const;

/** A drawing or mark as it is on the page. */
export interface Markup {
  ref: PDFRef;
  type: (typeof TEXT_MARKS)[number] | (typeof SHAPES)[number];
  /** What it covers, without the room its line needs around it. */
  box: PDFRectangle;
  color: RGB;
  lineWidth: number;
  opacity: number;
  /** Start and end of a line. */
  line?: { x1: number; y1: number; x2: number; y2: number; arrow: boolean };
  /** What it is, if its maker said so, such as the words of handwriting. */
  subject?: string;
}

export interface MarkupChange {
  box?: PDFRectangle;
  line?: { x1: number; y1: number; x2: number; y2: number };
  color?: RGB;
  lineWidth?: number;
}

const numbers = (obj: PDFObject | undefined, objects: Map<string, PDFObject>): number[] => {
  const at = obj && resolveRef(obj, objects);
  return at instanceof PDFArray ? at.items.map(i => resolveRef(i, objects)).map(i => (i instanceof PDFNumber ? i.value : NaN)) : [];
};

function annotsOf(pageDict: PDFDict, objects: Map<string, PDFObject>): PDFObject[] {
  const annots = resolveRef(pageDict.get('Annots') ?? null!, objects);
  return annots instanceof PDFArray ? annots.items : [];
}

const inkOf = (dict: PDFDict, objects: Map<string, PDFObject>): number[][] => {
  const list = resolveRef(dict.get('InkList') ?? null!, objects);
  return list instanceof PDFArray ? list.items.map(p => numbers(p, objects)).filter(p => p.length >= 2 && p.every(Number.isFinite)) : [];
};

function boundsOf(points: number[]): PDFRectangle {
  const xs = points.filter((_, i) => i % 2 === 0);
  const ys = points.filter((_, i) => i % 2 === 1);
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** The drawing or mark behind an annotation, or null for links, form fields, notes and so on. */
export function readMarkup(ref: PDFRef, objects: Map<string, PDFObject>): Markup | null {
  const dict = objects.get(ref.toKey());
  if (!(dict instanceof PDFDict)) return null;
  const type = dict.getName('Subtype') as Markup['type'];
  if (!([...TEXT_MARKS, ...SHAPES] as string[]).includes(type)) return null;
  const rect = numbers(dict.get('Rect'), objects);
  if (rect.length < 4 || !rect.slice(0, 4).every(Number.isFinite)) return null;
  const c = numbers(dict.get('C'), objects);
  const color: RGB = c.length === 3 ? [c[0], c[1], c[2]] : c.length === 1 ? [c[0], c[0], c[0]]
    : c.length === 4 ? [0, 1, 2].map(i => (1 - c[i]) * (1 - c[3])) as RGB : [0, 0, 0];
  const bs = resolveRef(dict.get('BS') ?? null!, objects);
  const w = bs instanceof PDFDict ? bs.get('W') : undefined;
  const ca = dict.get('CA');
  const found: Markup = {
    ref, type, color,
    box: boundsOf(rect.slice(0, 4)),
    lineWidth: w instanceof PDFNumber ? w.value : 1,
    opacity: ca instanceof PDFNumber ? ca.value : 1,
  };
  const subject = dict.get('Subj');
  if (subject instanceof PDFString || subject instanceof PDFHexString) found.subject = decodeTextString(subject.toBytes());
  if (type === 'Line') {
    const l = numbers(dict.get('L'), objects);
    if (l.length < 4 || !l.every(Number.isFinite)) return null;
    const ends = resolveRef(dict.get('LE') ?? null!, objects);
    const arrow = ends instanceof PDFArray && ends.items.some(e => e instanceof PDFName && e.name !== 'None');
    found.line = { x1: l[0], y1: l[1], x2: l[2], y2: l[3], arrow };
    found.box = boundsOf(l.slice(0, 4));
  } else if (type === 'Ink') {
    const points = inkOf(dict, objects).flat();
    if (!points.length) return null;
    found.box = boundsOf(points);
  }
  return found;
}

/** Drawings and marks of a page, the lowest first. */
export function listMarkups(doc: PDFDocumentData, pageIndex: number): Markup[] {
  return annotsOf(doc.pages[pageIndex].dict, doc.objects)
    .flatMap(a => (a instanceof PDFRef ? readMarkup(a, doc.objects) ?? [] : []));
}

/** Whether a point is on the ink of a drawing, not just inside it. */
export function onMarkupInk(markup: Markup, objects: Map<string, PDFObject>, x: number, y: number, tolerance: number): boolean {
  const { box, type } = markup;
  const reach = markup.lineWidth / 2 + tolerance;
  if (x < box.x - reach || x > box.x + box.width + reach || y < box.y - reach || y > box.y + box.height + reach) return false;
  if ((TEXT_MARKS as readonly string[]).includes(type)) return true;
  const dict = objects.get(markup.ref.toKey());
  if ((type === 'Square' || type === 'Circle') && dict instanceof PDFDict && numbers(dict.get('IC'), objects).length) return true;
  if (type === 'Square') {
    return !(x > box.x + reach && x < box.x + box.width - reach && y > box.y + reach && y < box.y + box.height - reach);
  }
  if (type === 'Circle') {
    const [rx, ry] = [Math.max(box.width / 2, 0.5), Math.max(box.height / 2, 0.5)];
    const r = Math.hypot((x - box.x - rx) / rx, (y - box.y - ry) / ry);
    return Math.abs(r - 1) * Math.min(rx, ry) <= reach;
  }
  const near = (x1: number, y1: number, x2: number, y2: number) => {
    const [dx, dy] = [x2 - x1, y2 - y1];
    const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(x - x1 - t * dx, y - y1 - t * dy) <= reach;
  };
  if (markup.line) return near(markup.line.x1, markup.line.y1, markup.line.x2, markup.line.y2);
  return dict instanceof PDFDict && inkOf(dict, objects).some(p =>
    p.length === 2 ? near(p[0], p[1], p[0], p[1]) : p.some((_, i) => i % 2 === 0 && i + 3 < p.length && near(p[i], p[i + 1], p[i + 2], p[i + 3])));
}

/** Room the annotation's rectangle needs around the end points of a line. */
const lineRoom = (width: number) => Math.max(width * 4, 8);

export function lineAnnotation(
  { x1, y1, x2, y2, arrow }: { x1: number; y1: number; x2: number; y2: number; arrow: boolean }, color: RGB, lineWidth: number, opacity = 1,
): LineAnnotation {
  const pad = lineRoom(lineWidth);
  const b = boundsOf([x1, y1, x2, y2]);
  return {
    type: 'Line', rect: { x: b.x - pad, y: b.y - pad, width: b.width + pad * 2, height: b.height + pad * 2 },
    color, opacity, x1, y1, x2, y2, lineWidth, startStyle: 'None', endStyle: arrow ? 'OpenArrow' : 'None',
  };
}

/** Put a new drawing on a page. */
export function addMarkup(doc: PDFDocumentData, pageIndex: number, annotation: Annotation, subject?: string): PDFRef {
  let last = 0;
  for (const key of doc.objects.keys()) last = Math.max(last, parseInt(key, 10) || 0);
  const ref = new PDFRef(last + 1, 0);
  const { dict } = createAnnotationDict(annotation, last + 1);
  if (subject) dict.set('Subj', encodeTextString(subject));
  addAnnotationToPage(doc.pages[pageIndex].dict, dict, ref, doc.objects);
  return ref;
}

/**
 * Change a drawing or mark. It is written anew, under a new reference, so that
 * Undo still has the old one. Null if there is nothing there to change.
 */
export function changeMarkup(doc: PDFDocumentData, pageIndex: number, ref: PDFRef, change: MarkupChange): PDFRef | null {
  const { objects } = doc;
  const old = readMarkup(ref, objects);
  const dict = objects.get(ref.toKey());
  if (!old || !(dict instanceof PDFDict)) return null;
  const color = change.color ?? old.color;
  const lineWidth = change.lineWidth ?? old.lineWidth;
  const { opacity } = old;
  const from = old.box;
  const to = change.box ?? from;
  const mapX = (x: number) => (from.width > 0.01 ? to.x + (x - from.x) * (to.width / from.width) : to.x + (x - from.x));
  const mapY = (y: number) => (from.height > 0.01 ? to.y + (y - from.y) * (to.height / from.height) : to.y + (y - from.y));
  const mapped = (p: number[]) => p.map((v, i) => (i % 2 ? mapY(v) : mapX(v)));

  let next: Annotation;
  switch (old.type) {
    case 'Line': {
      const l = old.line!;
      const [x1, y1, x2, y2] = change.line ? [change.line.x1, change.line.y1, change.line.x2, change.line.y2] : mapped([l.x1, l.y1, l.x2, l.y2]);
      next = lineAnnotation({ x1, y1, x2, y2, arrow: l.arrow }, color, lineWidth, opacity);
      break;
    }
    case 'Ink': {
      const inkPaths = inkOf(dict, objects).map(mapped);
      const b = boundsOf(inkPaths.flat());
      next = {
        type: 'Ink', inkPaths, color, opacity, lineWidth,
        rect: { x: b.x - lineWidth, y: b.y - lineWidth, width: b.width + lineWidth * 2, height: b.height + lineWidth * 2 },
      };
      break;
    }
    case 'Square':
    case 'Circle': {
      const fill = numbers(dict.get('IC'), objects);
      next = { type: old.type, rect: to, color, opacity, lineWidth, fillColor: fill.length === 3 ? fill as RGB : null };
      break;
    }
    default: {
      const quads = numbers(dict.get('QuadPoints'), objects);
      if (quads.length < 8) return null;
      next = { type: old.type, rect: to, quadPoints: mapped(quads), color, opacity };
    }
  }
  const fresh = addMarkup(doc, pageIndex, next);
  // What people wrote on it, and who, stays with it.
  const made = objects.get(fresh.toKey());
  if (made instanceof PDFDict) for (const key of ['T', 'Contents', 'NM', 'Popup', 'Subj']) { const v = dict.get(key); if (v) made.set(key, v); }
  // It keeps its place among the others.
  const items = annotsOf(doc.pages[pageIndex].dict, objects);
  const at = items.findIndex(i => i instanceof PDFRef && i.equals(ref));
  const order = items.filter(i => !(i instanceof PDFRef && i.equals(fresh)));
  if (at >= 0) order.splice(at, 1, fresh);
  doc.pages[pageIndex].dict.set('Annots', new PDFArray(order));
  removeAnnotationFromPage(doc.pages[pageIndex].dict, ref, objects);
  return fresh;
}
