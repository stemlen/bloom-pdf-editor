/**
 * The specification wants every font to be an object of its own, and some readers
 * complain about ones written in the middle of a resource list. Makes a copy for
 * saving; the same font in several places becomes one object.
 */
import { PDFArray, PDFDict, PDFRef, PDFStream, type PDFObject } from '../types';

export function separateFonts(objects: Map<string, PDFObject>): Map<string, PDFObject> {
  let last = 0;
  for (const key of objects.keys()) last = Math.max(last, parseInt(key, 10) || 0);
  const out = new Map(objects);
  const made = new Map<string, PDFRef>();

  const ownObject = (font: PDFDict): PDFRef => {
    const id = [...font.entries()].map(([k, v]) => `${k} ${v}`).sort().join('\n');
    const plain = [...font.entries()].every(([, v]) => !(v instanceof PDFDict || v instanceof PDFArray));
    let ref = plain ? made.get(id) : undefined;
    if (!ref) {
      ref = new PDFRef(++last, 0);
      out.set(ref.toKey(), font);
      if (plain) made.set(id, ref);
    }
    return ref;
  };

  /** The same object back when there is nothing to change in it. */
  const visit = (obj: PDFObject, isFontList: boolean): PDFObject => {
    if (obj instanceof PDFStream) {
      const dict = visit(obj.dict, false) as PDFDict;
      return dict === obj.dict ? obj : new PDFStream(dict, obj.rawBytes, obj.decodedBytes);
    }
    if (obj instanceof PDFArray) {
      const items = obj.items.map(i => visit(i, false));
      return items.some((i, n) => i !== obj.items[n]) ? new PDFArray(items) : obj;
    }
    if (!(obj instanceof PDFDict)) return obj;
    let changed = false;
    const entries = [...obj.entries()].map(([key, value]): [string, PDFObject] => {
      const next = isFontList && value instanceof PDFDict && value.getName('Type') === 'Font' ? ownObject(value) : visit(value, key === 'Font');
      changed ||= next !== value;
      return [key, next];
    });
    return changed ? new PDFDict(entries) : obj;
  };

  // A font list can be an object of its own too.
  const lists = new Set<string>();
  for (const obj of objects.values()) {
    const dict = obj instanceof PDFStream ? obj.dict : obj;
    if (!(dict instanceof PDFDict)) continue;
    for (const d of [dict, dict.get('Resources'), dict.get('DR')]) {
      const fonts = d instanceof PDFDict ? d.get('Font') : undefined;
      if (fonts instanceof PDFRef) lists.add(fonts.toKey());
    }
  }
  for (const [key, obj] of objects) {
    const next = visit(obj, lists.has(key));
    if (next !== obj) out.set(key, next);
  }
  return out;
}
