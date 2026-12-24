'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { PDFArray, PDFDict, PDFNull, PDFRef, resolveRef, type PDFDocumentData, type PDFObject, type RenderResult } from '@/engine';

type Engine = typeof import('@/engine');

/** Pixels of finished pages to keep: about 70 A4 pages on a sharp screen. Pages beyond that are drawn as they come near. */
const roomFor = () => (window.matchMedia('(max-width: 767px)').matches ? 45e6 : 150e6);

/**
 * Everything a page's picture depends on. Edits put new objects in place of old
 * ones, so comparing them tells whether a picture is still right.
 */
function partsOf(doc: PDFDocumentData, pageIndex: number): unknown[] {
  const page = doc.pages[pageIndex];
  const { objects } = doc;
  const at = (o: PDFObject | undefined) => resolveRef(o ?? PDFNull.instance, objects);
  const parts: unknown[] = [page.rotate, page.mediaBox.width, page.mediaBox.height, page.mediaBox.x, page.mediaBox.y, page.resources];
  for (const ref of page.contentRefs) parts.push(objects.get(ref.toKey()));
  const annots = at(page.dict.get('Annots'));
  if (annots instanceof PDFArray) {
    for (const item of annots.items) {
      const annot = at(item);
      if (!(annot instanceof PDFDict)) continue;
      parts.push(item instanceof PDFRef ? item.toKey() : annot, String(at(annot.get('F'))), String(at(annot.get('AS'))));
      const rect = at(annot.get('Rect'));
      if (rect instanceof PDFArray) for (const n of rect.items) parts.push((at(n) as { value?: number }).value);
      const ap = at(annot.get('AP'));
      const n = ap instanceof PDFDict ? at(ap.get('N')) : null;
      parts.push(n);
    }
  }
  return parts;
}
const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((v, i) => v === b[i]);

export interface DrawnPage { canvas: HTMLCanvasElement; result: RenderResult; scale: number; dpr: number; parts: unknown[] }

interface Options {
  doc: PDFDocumentData | null;
  engineRef: React.RefObject<Engine | null>;
  scale: number;
  currentPage: number;
  /** Goes up with every change to the document. */
  version: unknown;
  /** The page being worked on is on screen, so there is time for the others. */
  ready: boolean;
}

/**
 * Draws every page once, right after the document opens, and keeps the pictures.
 * Scrolling through the document then draws nothing; only a changed page or
 * another zoom does.
 */
export function usePageCanvases({ doc, engineRef, scale, currentPage, version, ready }: Options) {
  // By page, not by number: pages keep their picture when they are moved.
  const kept = useRef(new Map<PDFDict, DrawnPage>());
  const [, showMore] = useState(0);

  const drawnPage = useCallback((d: PDFDocumentData, i: number) => kept.current.get(d.pages[i]?.dict) ?? null, []);

  const draw = useCallback(async (d: PDFDocumentData, i: number, atScale: number, again = false): Promise<RenderResult> => {
    const page = d.pages[i].dict;
    const dpr = window.devicePixelRatio || 1;
    const have = kept.current.get(page);
    const parts = partsOf(d, i);
    if (!again && have && have.scale === atScale && have.dpr === dpr && same(have.parts, parts)) return have.result;
    const result = await engineRef.current!.renderPage(d, i, { scale: atScale });
    result.canvas.className = 'pdf-canvas';
    Object.assign(result.canvas.style, { display: 'block', position: 'relative', zIndex: '1', width: '100%', height: '100%' });
    kept.current.set(page, { canvas: result.canvas, result, scale: atScale, dpr, parts });
    return result;
  }, [engineRef]);

  useEffect(() => {
    if (!doc || !ready) return;
    let cancelled = false;
    void (async () => {
      const total = doc.pages.length;
      const near = doc.pages.map((_, i) => i).sort((a, b) => Math.abs(a - currentPage) - Math.abs(b - currentPage));
      for (const page of kept.current.keys()) if (!doc.pages.some(p => p.dict === page)) kept.current.delete(page);
      let room = roomFor();
      const keep = new Set<number>();
      const dpr = window.devicePixelRatio || 1;
      for (const i of near) {
        const { width, height } = doc.pages[i].mediaBox;
        room -= width * height * (scale * dpr) ** 2;
        // The neighbours are always there, however large the pages are.
        if (room < 0 && keep.size >= Math.min(3, total)) break;
        keep.add(i);
      }
      doc.pages.forEach((p, i) => { if (!keep.has(i) && kept.current.delete(p.dict)) showMore(n => n + 1); });
      for (const i of keep) {
        // The page in view is drawn by the editor itself.
        if (i === currentPage) continue;
        const before = kept.current.get(doc.pages[i].dict);
        try { await draw(doc, i, scale); } catch (e) { console.warn(`[Editor] Page ${i + 1} couldn't be drawn:`, e); continue; }
        if (cancelled) return;
        if (kept.current.get(doc.pages[i].dict) === before) continue;
        showMore(n => n + 1);
        // Clicks and scrolling go first.
        await new Promise(r => setTimeout(r, 0));
        if (cancelled) return;
      }
    })();
    return () => { cancelled = true; };
  }, [doc, scale, currentPage, version, ready, draw]);

  return { draw, drawnPage };
}
