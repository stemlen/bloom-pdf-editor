/** Colours as painting operators write them (ISO 32000-1 §8.6), turned into RGB. */

import { resolveRef } from '../parser/parser';
import { PDFArray, PDFHexString, PDFName, PDFNumber, PDFStream, PDFString, type PDFObject } from '../types';
import { parseColorSpace } from '../render/color-space';
import { evaluateFunction } from './pdf-function';

type Objects = Map<string, PDFObject>;
type RGB = [number, number, number];

export interface PaintSpace {
  components: number;
  /** The colour a space starts with. */
  initial: number[];
  rgb: (values: number[]) => RGB;
  /** Colours are patterns; `rgb` is for the ones without a colour of their own. */
  pattern?: true;
}

const unit = (v: number | undefined) => Math.max(0, Math.min(1, v ?? 0));
const GRAY: PaintSpace = { components: 1, initial: [0], rgb: v => [unit(v[0]), unit(v[0]), unit(v[0])] };
const RGB_SPACE: PaintSpace = { components: 3, initial: [0, 0, 0], rgb: v => [unit(v[0]), unit(v[1]), unit(v[2])] };
const CMYK: PaintSpace = { components: 4, initial: [0, 0, 0, 1], rgb: v => { const k = 1 - unit(v[3]); return [(1 - unit(v[0])) * k, (1 - unit(v[1])) * k, (1 - unit(v[2])) * k]; } };

const known = new WeakMap<PDFArray, PaintSpace>();

export function paintSpace(raw: PDFObject | undefined, objects: Objects, depth = 0): PaintSpace {
  const cs = raw ? resolveRef(raw, objects) : undefined;
  if (cs instanceof PDFName) {
    switch (cs.name) {
      case 'DeviceGray': case 'G': case 'CalGray': return GRAY;
      case 'DeviceCMYK': case 'CMYK': return CMYK;
      case 'Pattern': return { ...GRAY, pattern: true };
      default: return RGB_SPACE;
    }
  }
  if (!(cs instanceof PDFArray) || depth > 4) return RGB_SPACE;
  const have = known.get(cs);
  if (have) return have;
  const space = read(cs, objects, depth);
  known.set(cs, space);
  return space;
}

function read(cs: PDFArray, objects: Objects, depth: number): PaintSpace {
  const kind = cs.get(0);
  const at = (i: number) => { const v = cs.get(i); return v ? resolveRef(v, objects) : undefined; };
  switch (kind instanceof PDFName ? kind.name : '') {
    case 'DeviceGray': case 'G': case 'CalGray': return GRAY;
    case 'DeviceCMYK': case 'CMYK': return CMYK;
    case 'ICCBased': {
      const profile = at(1);
      const n = profile instanceof PDFStream ? profile.dict.getNumber('N') : 3;
      return n === 1 ? GRAY : n === 4 ? CMYK : RGB_SPACE;
    }
    case 'Lab': {
      const lab = parseColorSpace(cs, objects);
      return { components: 3, initial: [0, 0, 0], rgb: v => lab.toRGB([(v[0] ?? 0) / 100, ((v[1] ?? 0) + 128) / 255, ((v[2] ?? 0) + 128) / 255]) };
    }
    case 'Indexed': case 'I': {
      const base = paintSpace(cs.get(1), objects, depth + 1);
      const table = at(3);
      const bytes = table instanceof PDFStream ? table.getBytes() : table instanceof PDFString || table instanceof PDFHexString ? table.toBytes() : new Uint8Array(0);
      const last = at(2);
      const max = last instanceof PDFNumber ? last.value : 255;
      return { components: 1, initial: [0], rgb: v => {
        const i = Math.max(0, Math.min(max, Math.round(v[0] ?? 0))) * base.components;
        return base.rgb(Array.from({ length: base.components }, (_, c) => (bytes[i + c] ?? 0) / 255));
      } };
    }
    case 'Separation': case 'DeviceN': {
      const names = at(1);
      const components = names instanceof PDFArray ? names.length : 1;
      const base = paintSpace(cs.get(2), objects, depth + 1);
      return { components, initial: new Array<number>(components).fill(1), rgb: v => {
        const out = evaluateFunction(cs.get(3), v.slice(0, components), objects);
        if (out && out.length >= base.components) return base.rgb(out);
        // Inks: more of them is darker.
        const g = 1 - unit(Math.max(...v, 0));
        return [g, g, g];
      } };
    }
    case 'Pattern': return { ...paintSpace(cs.get(1) ?? new PDFName('DeviceGray'), objects, depth + 1), pattern: true };
    default: return RGB_SPACE;
  }
}
