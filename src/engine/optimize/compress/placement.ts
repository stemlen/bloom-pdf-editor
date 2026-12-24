/**
 * How large each picture is drawn, found by reading the page contents, forms,
 * patterns, annotations and Type 3 fonts. A picture's real resolution is its
 * pixels over this size: a 3000-pixel photo is sharp at 5 cm and just enough on
 * a poster, so nothing can be decided from the pixels alone.
 */

import { PDFArray, PDFDict, PDFName, PDFStream, type PDFDocumentData, type PDFObject } from '../../types';
import { getPageContentBytes, resolveRef } from '../../parser/parser';
import { parseContentStream } from '../../content/operator-lexer';

type Matrix = [number, number, number, number];
const times = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
];
const scaleOf = (m: Matrix) => Math.max(Math.hypot(m[0], m[1]), Math.hypot(m[2], m[3]));

export interface Placements {
  /** Largest drawn size of each picture, in points. */
  sizes: Map<PDFStream, { width: number; height: number }>;
  /** /XObject names used from each resource dictionary that a page has. */
  usedNames: Map<PDFDict, Set<string>>;
  /** Everything was read, so names not in `usedNames` are never drawn. */
  complete: boolean;
}

export function findPlacements(doc: PDFDocumentData): Placements {
  const { objects } = doc;
  const sizes: Placements['sizes'] = new Map();
  const used = new Map<PDFDict, Set<string>>();
  const pageDicts = new Set<PDFDict>();
  /** Largest scale each stream was read at, per set of resources. */
  const visited = new Map<PDFStream, Map<PDFDict, number>>();
  let complete = true;

  const get = (d: PDFDict | undefined, key: string): PDFObject | undefined => {
    const v = d?.get(key);
    return v ? resolveRef(v, objects) : undefined;
  };
  const dictOf = (d: PDFDict | undefined, key: string) => {
    const v = get(d, key);
    return v instanceof PDFDict ? v : undefined;
  };
  const matrixOf = (d: PDFDict): Matrix => {
    const m = get(d, 'Matrix');
    const n = m instanceof PDFArray ? m.asNumbers() : [];
    return n.length >= 4 && n.slice(0, 4).every(Number.isFinite) ? [n[0], n[1], n[2], n[3]] : [1, 0, 0, 1];
  };

  const enter = (stream: PDFStream, inherited: PDFDict, ctm: Matrix, depth: number) => {
    const resources = dictOf(stream.dict, 'Resources') ?? inherited;
    const seen = visited.get(stream) ?? new Map<PDFDict, number>();
    visited.set(stream, seen);
    const scale = scaleOf(ctm);
    if (depth > 20 || (seen.get(resources) ?? -1) >= scale) return;
    seen.set(resources, scale);
    read(stream.getBytes(), resources, ctm, depth + 1);
  };

  const readFonts = (resources: PDFDict, depth: number) => {
    for (const [, ref] of dictOf(resources, 'Font')?.entries() ?? []) {
      const font = resolveRef(ref, objects);
      if (!(font instanceof PDFDict) || font.getName('Subtype') !== 'Type3') continue;
      const own = dictOf(font, 'Resources') ?? resources;
      for (const [, proc] of dictOf(font, 'CharProcs')?.entries() ?? []) {
        const glyph = resolveRef(proc, objects);
        // Glyphs can be any size: keep their pictures at full resolution.
        if (glyph instanceof PDFStream) enter(glyph, own, [1e6, 0, 0, 1e6], depth);
      }
    }
  };

  const fontsRead = new Set<PDFDict>();
  const read = (bytes: Uint8Array, resources: PDFDict, start: Matrix, depth: number) => {
    if (!fontsRead.has(resources)) { fontsRead.add(resources); readFonts(resources, depth); }
    const names = used.get(resources) ?? new Set<string>();
    used.set(resources, names);
    let ops: ReturnType<typeof parseContentStream>;
    try { ops = parseContentStream(bytes); } catch { complete = false; return; }
    let ctm = start;
    const stack: Matrix[] = [];
    for (const { operator, operands } of ops) {
      const name = operands.at(-1) instanceof PDFName ? (operands.at(-1) as PDFName).name : null;
      if (operator === 'q') stack.push(ctm);
      else if (operator === 'Q') ctm = stack.pop() ?? ctm;
      else if (operator === 'cm') {
        const n = new PDFArray(operands).asNumbers();
        if (n.length >= 4) ctm = times([n[0], n[1], n[2], n[3]], ctm);
      } else if (operator === 'Do' && name) {
        names.add(name);
        const target = get(dictOf(resources, 'XObject'), name);
        if (!(target instanceof PDFStream)) continue;
        if (target.dict.getName('Subtype') === 'Image') note(target, ctm);
        else enter(target, resources, times(matrixOf(target.dict), ctm), depth);
      } else if ((operator === 'scn' || operator === 'SCN') && name) {
        const pattern = get(dictOf(resources, 'Pattern'), name);
        if (pattern instanceof PDFStream) enter(pattern, resources, times(matrixOf(pattern.dict), start), depth);
      } else if (operator === 'gs' && name) {
        const mask = dictOf(dictOf(dictOf(resources, 'ExtGState'), name), 'SMask');
        const group = get(mask, 'G');
        if (group instanceof PDFStream) enter(group, resources, times(matrixOf(group.dict), ctm), depth);
      }
    }
  };

  const note = (image: PDFStream, m: Matrix) => {
    const width = Math.hypot(m[0], m[1]) || 1e6;
    const height = Math.hypot(m[2], m[3]) || 1e6;
    const known = sizes.get(image);
    sizes.set(image, { width: Math.max(width, known?.width ?? 0), height: Math.max(height, known?.height ?? 0) });
    for (const key of ['SMask', 'Mask']) {
      const mask = get(image.dict, key);
      if (mask instanceof PDFStream) note(mask, m);
    }
  };

  for (const page of doc.pages) {
    const unit = page.dict.getNumber('UserUnit') ?? 1;
    const base: Matrix = [unit, 0, 0, unit];
    const resources = dictOf(page.dict, 'Resources') ?? page.resources;
    pageDicts.add(resources);
    read(getPageContentBytes(page, objects), resources, base, 0);
    const annots = get(page.dict, 'Annots');
    for (const ref of annots instanceof PDFArray ? annots.items : []) {
      const annot = resolveRef(ref, objects);
      if (!(annot instanceof PDFDict)) continue;
      const rect = get(annot, 'Rect');
      const r = rect instanceof PDFArray ? rect.asNumbers() : [];
      const appearance = (v: PDFObject | undefined, depth: number) => {
        const o = v && resolveRef(v, objects);
        if (o instanceof PDFStream) {
          const box = get(o.dict, 'BBox');
          const b = box instanceof PDFArray ? box.asNumbers() : [];
          const fit = (i: number) => Math.abs((r[i + 2] - r[i]) / (b[i + 2] - b[i])) || 1;
          // Rotated appearances swap the sides; the larger factor is safe for both.
          const f = Math.max(fit(0), fit(1)) * unit;
          enter(o, resources, times(matrixOf(o.dict), [f, 0, 0, f]), 1);
        } else if (o instanceof PDFDict && depth < 3) for (const [, s] of o.entries()) appearance(s, depth + 1);
      };
      appearance(annot.get('AP'), 0);
    }
  }

  const usedNames: Placements['usedNames'] = new Map();
  for (const d of pageDicts) usedNames.set(d, used.get(d) ?? new Set());
  return { sizes, usedNames, complete };
}
