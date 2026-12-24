/** Drawn looks for tick boxes, radio buttons and push buttons (ISO 32000-2 §12.7.5.2). */

import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, PDFStream, type PDFDocumentData } from '../types';
import { resolveRef } from '../parser/parser';
import { getNextObjNum } from '../writer/serializer';

export type CheckMark = 'check' | 'cross' | 'dot' | 'square';

/** The ZapfDingbats letter each mark is stored as in /MK /CA. */
export const MARK_CODES: Record<CheckMark, string> = { check: '4', cross: '8', dot: 'l', square: 'n' };

const n = (v: number) => Number(v.toFixed(3)).toString();
const rgb = (c: number[] | null, op: string) => (c ? `${c.map(n).join(' ')} ${op}` : '');

function circle(cx: number, cy: number, r: number): string {
  const k = r * 0.5523;
  const p = (...v: number[]) => v.map(n).join(' ');
  return `${p(cx + r, cy)} m ${p(cx + r, cy + k, cx + k, cy + r, cx, cy + r)} c ${p(cx - k, cy + r, cx - r, cy + k, cx - r, cy)} c `
    + `${p(cx - r, cy - k, cx - k, cy - r, cx, cy - r)} c ${p(cx + k, cy - r, cx + r, cy - k, cx + r, cy)} c h`;
}

function mark(style: CheckMark, x: number, y: number, s: number, color: number[]): string {
  const at = (u: number, v: number) => `${n(x + u * s)} ${n(y + v * s)}`;
  switch (style) {
    case 'check': return `${rgb(color, 'RG')} ${n(s * 0.13)} w 1 J 1 j ${at(0.2, 0.5)} m ${at(0.42, 0.26)} l ${at(0.8, 0.76)} l S`;
    case 'cross': return `${rgb(color, 'RG')} ${n(s * 0.12)} w 1 J ${at(0.25, 0.25)} m ${at(0.75, 0.75)} l ${at(0.25, 0.75)} m ${at(0.75, 0.25)} l S`;
    case 'dot': return `${rgb(color, 'rg')} ${circle(x + s / 2, y + s / 2, s * 0.26)} f`;
    case 'square': return `${rgb(color, 'rg')} ${at(0.27, 0.27)} ${n(s * 0.46)} ${n(s * 0.46)} re f`;
  }
}

export interface ButtonLook {
  round: boolean;
  mark: CheckMark;
  color: number[];
  border: number[] | null;
  fill: number[] | null;
  borderWidth: number;
}

function drawButton(w: number, h: number, look: ButtonLook, on: boolean): string {
  const s = Math.min(w, h);
  const [x, y] = [(w - s) / 2, (h - s) / 2];
  const lw = look.border ? look.borderWidth : 0;
  const shape = look.round ? circle(w / 2, h / 2, Math.max(0.1, (s - lw) / 2)) : `${n(lw / 2)} ${n(lw / 2)} ${n(w - lw)} ${n(h - lw)} re`;
  const parts = ['q'];
  if (look.fill) parts.push(rgb(look.fill, 'rg'), shape, 'f');
  if (look.border && lw > 0) parts.push(rgb(look.border, 'RG'), `${n(lw)} w`, shape, 'S');
  if (on) parts.push(mark(look.mark, x, y, s, look.color));
  return [...parts, 'Q'].join(' ');
}

/** Give a tick box or radio button its two pictures, on and off. */
export function drawButtonStates(doc: PDFDocumentData, dict: PDFDict, onName: string, w: number, h: number, look: ButtonLook): void {
  const states = new PDFDict();
  for (const on of [true, false]) {
    const bytes = new TextEncoder().encode(drawButton(w, h, look, on));
    const ref = new PDFRef(getNextObjNum(doc), 0);
    doc.objects.set(ref.toKey(), new PDFStream(new PDFDict([
      ['Type', new PDFName('XObject')], ['Subtype', new PDFName('Form')],
      ['BBox', new PDFArray([0, 0, w, h].map(v => new PDFNumber(v)))],
      ['Resources', new PDFDict()], ['Length', new PDFNumber(bytes.length)],
    ]), bytes, bytes));
    states.set(on ? onName : 'Off', ref);
  }
  // New objects each time: undo keeps the old pictures.
  dict.set('AP', new PDFDict([['N', states]]));
}

export function readMark(dict: PDFDict, doc: PDFDocumentData, round: boolean): CheckMark {
  const mk = resolveRef(dict.get('MK') as PDFDict, doc.objects);
  const ca = mk instanceof PDFDict ? mk.get('CA') : null;
  const code = ca && 'value' in ca ? String(ca.value) : '';
  return (Object.keys(MARK_CODES) as CheckMark[]).find(k => MARK_CODES[k] === code) ?? (round ? 'dot' : 'check');
}
