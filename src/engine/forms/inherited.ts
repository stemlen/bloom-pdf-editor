import { PDFDict, type PDFObject } from '../types';
import { resolveRef } from '../parser/parser';

/** An inherited field attribute: the widget's own, else the nearest one above it. */
export function inherited(dict: PDFDict, key: string, objects: Map<string, PDFObject>): PDFObject | undefined {
  let cur: PDFDict | null = dict;
  for (let depth = 0; cur && depth < 32; depth++) {
    const v = cur.get(key);
    if (v !== undefined) return v;
    const parent = resolveRef(cur.get('Parent') as PDFObject, objects);
    cur = parent instanceof PDFDict ? parent : null;
  }
  return undefined;
}
