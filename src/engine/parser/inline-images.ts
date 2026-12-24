/**
 * Inline images (BI … ID … EI) keep their pixels in the middle of the page's
 * drawing instructions, where editing those instructions would lose them.
 * liftInlineImages() turns each one into an ordinary image resource, so it is
 * drawn, moved, redacted and saved like any other picture.
 */

import { parseContentStream } from '../content/operator-lexer';
import { PDFDict, PDFName, PDFNumber, PDFRef, PDFStream, type PDFDocumentData, type PDFObject } from '../types';
import { applyFilters } from './filters';
import { getPageContentBytes, getResource, resolveRef } from './parser';

const isSpace = (b: number | undefined) => b === undefined || b <= 0x20;

/** A stand-alone "BI". Cheap, so that pages without one cost nothing. */
function mayHaveInlineImage(bytes: Uint8Array): boolean {
  for (let i = bytes.indexOf(0x42); i >= 0; i = bytes.indexOf(0x42, i + 1)) {
    if (bytes[i + 1] === 0x49 && isSpace(bytes[i + 2]) && (i === 0 || isSpace(bytes[i - 1]))) return true;
  }
  return false;
}

export async function liftInlineImages(doc: PDFDocumentData): Promise<void> {
  const { objects } = doc;
  let nextNum = 0;
  const add = (obj: PDFObject): PDFRef => {
    if (!nextNum) for (const key of objects.keys()) nextNum = Math.max(nextNum, parseInt(key, 10) || 0);
    const ref = new PDFRef(++nextNum, 0);
    objects.set(ref.toKey(), obj);
    return ref;
  };

  /** Returns the new instructions and resources, or null when nothing was lifted. */
  const lift = async (bytes: Uint8Array, resources: PDFDict): Promise<{ bytes: Uint8Array; resources: PDFDict } | null> => {
    if (!mayHaveInlineImage(bytes)) return null;
    const old = resolveRef(resources.get('XObject') ?? null!, objects);
    const xobjects = new PDFDict(old instanceof PDFDict ? [...old.entries()] : []);
    const parts: Uint8Array[] = [];
    let from = 0;
    let count = 0;
    for (const { operator, operands: [info], offset } of parseContentStream(bytes)) {
      if (operator !== 'BI' || !(info instanceof PDFDict)) continue;
      const start = info.getNumber('__imageDataOffset') ?? 0;
      const length = info.getNumber('__imageDataLength') ?? 0;
      const begin = bytes.indexOf(0x42, offset);
      const raw = bytes.slice(start, start + length);
      const dict = new PDFDict([...info.entries()].filter(([k]) => !k.startsWith('__')));
      dict.set('Type', new PDFName('XObject'));
      dict.set('Subtype', new PDFName('Image'));
      dict.set('Length', new PDFNumber(length));
      const cs = dict.get('ColorSpace');
      if (cs instanceof PDFName) {
        const named = getResource(resources, 'ColorSpace', cs.name, objects);
        if (named) dict.set('ColorSpace', named);
      }
      const image = new PDFStream(dict, raw);
      try {
        image.decodedBytes = await applyFilters(raw, image.getFilters(), image.getDecodeParams());
      } catch {
        image.decodedBytes = raw;
      }
      let name = `Inline${++count}`;
      while (xobjects.has(name)) name = `Inline${++count}`;
      xobjects.set(name, add(image));
      parts.push(bytes.subarray(from, begin), new TextEncoder().encode(`/${name} Do `));
      from = start + length + 2;
    }
    if (from === 0) return null;
    parts.push(bytes.subarray(from));
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    parts.reduce((at, p) => { out.set(p, at); return at + p.length; }, 0);
    const next = new PDFDict([...resources.entries()]);
    next.set('XObject', xobjects);
    return { bytes: out, resources: next };
  };

  const plainStream = (bytes: Uint8Array, dict = new PDFDict()) => {
    const d = new PDFDict([...dict.entries()].filter(([k]) => k !== 'Filter' && k !== 'DecodeParms'));
    d.set('Length', new PDFNumber(bytes.length));
    return new PDFStream(d, bytes, bytes);
  };

  for (const page of doc.pages) {
    const lifted = await lift(getPageContentBytes(page, objects), page.resources);
    if (!lifted) continue;
    // New objects: contents and resources may be shared with other pages.
    const ref = add(plainStream(lifted.bytes));
    page.dict.set('Contents', ref);
    page.dict.set('Resources', lifted.resources);
    page.contentRefs = [ref];
    page.resources = lifted.resources;
  }

  for (const [key, obj] of [...objects]) {
    if (obj instanceof PDFStream && obj.dict.getName('Subtype') === 'Form') {
      const resources = resolveRef(obj.dict.get('Resources') ?? null!, objects);
      const lifted = resources instanceof PDFDict ? await lift(obj.getBytes(), resources) : null;
      if (!lifted) continue;
      const form = plainStream(lifted.bytes, obj.dict);
      form.dict.set('Resources', lifted.resources);
      objects.set(key, form);
    } else if (obj instanceof PDFDict && obj.getName('Subtype') === 'Type3') {
      const procs = resolveRef(obj.get('CharProcs') ?? null!, objects);
      if (!(procs instanceof PDFDict)) continue;
      const own = resolveRef(obj.get('Resources') ?? null!, objects);
      let resources = own instanceof PDFDict ? own : new PDFDict();
      for (const [, proc] of [...procs.entries()]) {
        const glyph = resolveRef(proc, objects);
        if (!(proc instanceof PDFRef) || !(glyph instanceof PDFStream)) continue;
        const lifted = await lift(glyph.getBytes(), resources);
        if (!lifted) continue;
        objects.set(proc.toKey(), plainStream(lifted.bytes, glyph.dict));
        resources = lifted.resources;
      }
      if (resources !== own) obj.set('Resources', resources);
    }
  }
}
