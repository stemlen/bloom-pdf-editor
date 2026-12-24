/**
 * Redaction — mark and apply irreversible content removal.
 */

import {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRef,
  type PDFDocumentData,
  type PDFObject,
  type PDFPageInfo,
  type PDFRectangle,
} from '../types';
import { getPageContentBytes, resolveRef } from '../parser/parser';
import { updatePageContent, concatBytes, isolateGraphicsState } from './stream-compiler';
import { redactContent } from './redact-content';
import {
  createAnnotationDict,
  addAnnotationToPage,
  removeAnnotationFromPage,
  type RedactAnnotation,
} from './annotation-engine';
import { getNextObjNum } from '../writer/serializer';
import { quadPointsToRect } from '../flow/selection-quads';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ApplyRedactionsResult {
  redactedCount: number;
  removedOperatorCount: number;
  removedRuns: number;
  appliedRects: number;
}

export function rectsOverlap(a: Rect, b: Rect): boolean {
  return !(
    a.x + a.width < b.x ||
    b.x + b.width < a.x ||
    a.y + a.height < b.y ||
    b.y + b.height < a.y
  );
}

/**
 * Union overlapping rectangles; leave disjoint ones separate.
 * Returns an array of merged rects.
 */
export function unionRects(rects: Rect[]): Rect[] {
  if (rects.length === 0) return [];
  const result: Rect[] = rects.map(r => ({ ...r }));
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < result.length; i++) {
      for (let j = i + 1; j < result.length; j++) {
        if (rectsOverlap(result[i], result[j])) {
          const a = result[i];
          const b = result[j];
          const minX = Math.min(a.x, b.x);
          const minY = Math.min(a.y, b.y);
          const maxX = Math.max(a.x + a.width, b.x + b.width);
          const maxY = Math.max(a.y + a.height, b.y + b.height);
          result[i] = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
          result.splice(j, 1);
          merged = true;
          break;
        }
      }
      if (merged) break;
    }
  }
  return result;
}

/** Mark a redaction annotation on a page. */
export function markRedaction(
  doc: PDFDocumentData,
  pageIndex: number,
  quadPoints: number[],
  color: [number, number, number] = [0, 0, 0],
  overlayText?: string,
): PDFRef {
  const page = doc.pages[pageIndex];
  const bounds = quadPointsToRect(quadPoints);
  const rect: PDFRectangle = {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
  };

  const annot: RedactAnnotation = {
    type: 'Redact',
    rect,
    color,
    opacity: 0.4,
    quadPoints,
    overlayText,
  };

  const objNum = getNextObjNum(doc);
  const { dict } = createAnnotationDict(annot, objNum);
  const ref = new PDFRef(objNum, 0);
  addAnnotationToPage(page.dict, dict, ref, doc.objects);
  return ref;
}

/** Every area marked and not applied yet. */
export function listRedactionMarks(doc: PDFDocumentData): { pageIndex: number; ref: PDFRef; rect: Rect }[] {
  return doc.pages.flatMap((page, pageIndex) => collectRedactRefs(page.dict, doc.objects).map(({ ref, dict }) => {
    const [x0, y0, x1, y1] = (resolveRef(dict.get('Rect') ?? null!, doc.objects) as PDFArray).asNumbers();
    return { pageIndex, ref, rect: { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) } };
  }));
}

/**
 * Apply all Redact annotations on a page.
 */
export async function applyRedactions(
  doc: PDFDocumentData,
  pageIndex: number,
): Promise<ApplyRedactionsResult> {
  const page = doc.pages[pageIndex];
  const redactRefs = collectRedactRefs(page.dict, doc.objects);
  if (redactRefs.length === 0) {
    return { redactedCount: 0, removedOperatorCount: 0, removedRuns: 0, appliedRects: 0 };
  }

  const redactRects: Rect[] = [];
  for (const { dict } of redactRefs) {
    const qp = dict.get('QuadPoints');
    if (qp instanceof PDFArray) {
      const nums: number[] = [];
      for (let i = 0; i < qp.length; i++) {
        const n = qp.get(i);
        if (n instanceof PDFNumber) nums.push(n.value);
      }
      if (nums.length >= 8) redactRects.push(quadPointsToRect(nums));
    } else {
      const r = dict.get('Rect');
      if (r instanceof PDFArray && r.length >= 4) {
        const x1 = (r.get(0) as PDFNumber).value;
        const y1 = (r.get(1) as PDFNumber).value;
        const x2 = (r.get(2) as PDFNumber).value;
        const y2 = (r.get(3) as PDFNumber).value;
        redactRects.push({
          x: Math.min(x1, x2),
          y: Math.min(y1, y2),
          width: Math.abs(x2 - x1),
          height: Math.abs(y2 - y1),
        });
      }
    }
  }

  let next = getNextObjNum(doc);
  const mcids = new Set<number>();
  const result = await redactContent(getPageContentBytes(page, doc.objects), page.resources, {
    page,
    objects: doc.objects,
    rects: redactRects,
    mcids,
    alloc: (obj) => {
      const ref = new PDFRef(next++, 0);
      doc.objects.set(ref.toKey(), obj);
      return ref;
    },
  });
  page.resources = result.resources;
  page.dict.set('Resources', result.resources);

  const boxes = redactRects.map(r => `${r.x} ${r.y} ${r.width} ${r.height} re f`);
  await updatePageContent(page.contentRefs, concatBytes(
    isolateGraphicsState(result.bytes),
    new TextEncoder().encode(`\nq\n0 0 0 rg\n${boxes.join('\n')}\nQ\n`),
  ), doc.objects);

  for (const { ref } of redactRefs) {
    removeAnnotationFromPage(page.dict, ref, doc.objects);
    doc.objects.delete(ref.toKey());
  }
  removeCoveredAnnotations(doc, page, redactRects);
  if (mcids.size > 0) removeSpokenText(doc, page.ref, mcids);

  return {
    redactedCount: redactRefs.length,
    removedOperatorCount: result.removed,
    removedRuns: result.textOps,
    appliedRects: redactRects.length,
  };
}

function collectRedactRefs(
  pageDict: PDFDict,
  objects: Map<string, PDFObject>,
): Array<{ ref: PDFRef; dict: PDFDict }> {
  const result: Array<{ ref: PDFRef; dict: PDFDict }> = [];
  const annots = pageDict.get('Annots');
  if (!annots) return result;

  const arr = annots instanceof PDFRef ? resolveRef(annots, objects) : annots;
  if (!(arr instanceof PDFArray)) return result;

  for (let i = 0; i < arr.length; i++) {
    const item = arr.get(i);
    if (!(item instanceof PDFRef)) continue;
    const dict = resolveRef(item, objects);
    if (!(dict instanceof PDFDict)) continue;
    const subtype = dict.get('Subtype');
    if (subtype instanceof PDFName && subtype.name === 'Redact') {
      result.push({ ref: item, dict });
    }
  }
  return result;
}

/** Form fields, comments and links under a redaction go too: they can hold the same words. */
function removeCoveredAnnotations(doc: PDFDocumentData, page: PDFPageInfo, rects: Rect[]): void {
  const annots = resolveRef(page.dict.get('Annots') ?? null!, doc.objects);
  if (!(annots instanceof PDFArray)) return;
  const kept = annots.items.filter((item) => {
    const dict = resolveRef(item, doc.objects);
    const r = dict instanceof PDFDict ? resolveRef(dict.get('Rect') ?? null!, doc.objects) : null;
    if (!(dict instanceof PDFDict) || !(r instanceof PDFArray) || r.length < 4) return true;
    const [x0, y0, x1, y1] = r.asNumbers();
    const [left, right, bottom, top] = [Math.min(x0, x1), Math.max(x0, x1), Math.min(y0, y1), Math.max(y0, y1)];
    const area = Math.max((right - left) * (top - bottom), 0.01);
    const covered = rects.some((q) => {
      const w = Math.min(right, q.x + q.width) - Math.max(left, q.x);
      const h = Math.min(top, q.y + q.height) - Math.max(bottom, q.y);
      return w > 0 && h > 0 && w * h > area * 0.1;
    });
    if (!covered) return true;
    if (dict.getName('Subtype') === 'Widget' && item instanceof PDFRef) detachField(doc, item, dict);
    if (item instanceof PDFRef) doc.objects.delete(item.toKey());
    return false;
  });
  if (kept.length !== annots.length) page.dict.set('Annots', new PDFArray(kept));
}

/** Take a form field out of the form: from its parent, or from the form's own list. */
function detachField(doc: PDFDocumentData, ref: PDFRef, dict: PDFDict): void {
  const parentRef = dict.get('Parent');
  const parent = resolveRef(parentRef ?? null!, doc.objects);
  const without = (list: PDFArray) => new PDFArray(list.items.filter((x) => !(x instanceof PDFRef && x.equals(ref))));
  if (parent instanceof PDFDict) {
    const kids = resolveRef(parent.get('Kids') ?? null!, doc.objects);
    if (kids instanceof PDFArray) {
      const rest = without(kids);
      parent.set('Kids', rest);
      parent.delete('V');
      parent.delete('DV');
      if (rest.length === 0 && parentRef instanceof PDFRef) detachField(doc, parentRef, parent);
    }
    return;
  }
  const form = resolveRef(doc.catalog.get('AcroForm') ?? null!, doc.objects);
  const fields = form instanceof PDFDict ? resolveRef(form.get('Fields') ?? null!, doc.objects) : null;
  if (form instanceof PDFDict && fields instanceof PDFArray) form.set('Fields', without(fields));
}

/** The document outline for screen readers can repeat text that was redacted. */
function removeSpokenText(doc: PDFDocumentData, pageRef: PDFRef, mcids: Set<number>): void {
  for (const obj of doc.objects.values()) {
    if (!(obj instanceof PDFDict) || !obj.has('S') || !obj.has('K')) continue;
    if (!['ActualText', 'Alt', 'E'].some((k) => obj.has(k))) continue;
    const onPage = obj.get('Pg');
    if (onPage instanceof PDFRef && !onPage.equals(pageRef)) continue;
    const kids = resolveRef(obj.get('K')!, doc.objects);
    const ids = (kids instanceof PDFArray ? kids.items : [kids]).map((k) => {
      const kid = resolveRef(k, doc.objects);
      return kid instanceof PDFNumber ? kid.value : kid instanceof PDFDict ? kid.getNumber('MCID') : null;
    });
    if (ids.some((id) => id != null && mcids.has(id))) for (const k of ['ActualText', 'Alt', 'E']) obj.delete(k);
  }
}
