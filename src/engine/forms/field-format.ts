/**
 * How a field's value is written out, and how it is worked out from others.
 *
 * Both are stored the way Acrobat stores them, as calls to its AF… functions in
 * the field's /AA scripts, so other readers follow them too. Bloom never runs
 * the scripts: it only recognises these calls and does the same itself.
 */

import { PDFDict, PDFHexString, PDFName, PDFStream, PDFString, type PDFObject } from '../types';
import { resolveRef } from '../parser/parser';
import { inherited } from './inherited';
import { encodeTextString } from './text-string';

/** 0: 1,234.56   1: 1234.56   2: 1.234,56   3: 1234,56 */
export type SeparatorStyle = 0 | 1 | 2 | 3;

export type FieldFormat =
  | { type: 'none' }
  | { type: 'number'; decimals: number; separators: SeparatorStyle; currency: string; currencyFirst: boolean }
  | { type: 'date'; pattern: string };

export type CalculationKind = 'sum' | 'product' | 'average' | 'min' | 'max';
export interface FieldCalculation { kind: CalculationKind; fields: string[] }

export const PLAIN: FieldFormat = { type: 'none' };
export const DATE_PATTERNS = ['dd/mm/yyyy', 'mm/dd/yyyy', 'yyyy-mm-dd', 'dd-mm-yyyy', 'dd.mm.yyyy', 'd mmm yyyy', 'mmm d, yyyy'];

const KINDS: Record<string, CalculationKind> = { SUM: 'sum', PRD: 'product', AVG: 'average', MIN: 'min', MAX: 'max' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ─── Scripts ────────────────────────────────────────────────────────────────

type Trigger = 'F' | 'K' | 'C';

function script(dict: PDFDict, trigger: Trigger, objects: Map<string, PDFObject>): string {
  const aa = resolveRef(inherited(dict, 'AA', objects) as PDFObject, objects);
  const action = aa instanceof PDFDict ? resolveRef(aa.get(trigger) as PDFObject, objects) : null;
  const js = action instanceof PDFDict ? resolveRef(action.get('JS') as PDFObject, objects) : null;
  if (!(js instanceof PDFString || js instanceof PDFHexString || js instanceof PDFStream)) return '';
  const bytes = js instanceof PDFStream ? js.getBytes() : js.toBytes();
  return new TextDecoder(bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'latin1').decode(bytes);
}

/** The text of a script's string: "\u20b9 " and "\"" are written out. */
function unquote(s: string): string {
  return s.replace(/\\(?:u([0-9a-f]{4})|x([0-9a-f]{2})|(.))/gi, (_, u, x, c) => (u || x ? String.fromCharCode(parseInt(u ?? x, 16)) : c));
}
function quote(s: string): string {
  return `"${s.replace(/["\\]/g, '\\$&').replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}"`;
}

const NUMBER = /AFNumber_Format\(\s*(\d+)\s*,\s*(\d)\s*,\s*\d\s*,\s*\d\s*,\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*,\s*(true|false)/;
const DATE = /AFDate_FormatEx\(\s*(?:"([^"]*)"|'([^']*)')/;

export function readFormat(dict: PDFDict, objects: Map<string, PDFObject>): FieldFormat {
  const js = script(dict, 'F', objects);
  if (!js) return PLAIN;
  const n = NUMBER.exec(js);
  if (n) return { type: 'number', decimals: Math.min(10, Number(n[1])), separators: Math.min(3, Number(n[2])) as SeparatorStyle, currency: unquote(n[3] ?? n[4]), currencyFirst: n[5] === 'true' };
  const d = DATE.exec(js);
  // Patterns with a time in them are left as typed.
  if (d && !/h|t|s/i.test(d[1] ?? d[2])) return { type: 'date', pattern: d[1] ?? d[2] };
  return PLAIN;
}

export function readCalculation(dict: PDFDict, objects: Map<string, PDFObject>): FieldCalculation | null {
  const js = script(dict, 'C', objects);
  const m = /AFSimple_Calculate\(\s*["'](\w+)["']\s*,\s*([\s\S]*)\)/.exec(js);
  if (!m || !KINDS[m[1]]) return null;
  const names = [...m[2].matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)].map(x => unquote(x[1] ?? x[2]));
  // Older files give one string with commas in it.
  const fields = names.length === 1 ? names[0].split(',').map(x => x.trim()) : names;
  return { kind: KINDS[m[1]], fields: fields.filter(Boolean) };
}

function setScripts(field: PDFDict, objects: Map<string, PDFObject>, scripts: Partial<Record<Trigger, string | null>>): void {
  const old = resolveRef(field.get('AA') as PDFObject, objects);
  // A copy: undo keeps the old one.
  const aa = new PDFDict(old instanceof PDFDict ? [...old.entries()] : []);
  for (const [trigger, js] of Object.entries(scripts)) {
    if (js == null) { aa.delete(trigger); continue; }
    aa.set(trigger, new PDFDict([['S', new PDFName('JavaScript')], ['JS', encodeTextString(js)]]));
  }
  if (aa.size > 0) field.set('AA', aa);
  else field.delete('AA');
}

export function writeFormat(field: PDFDict, format: FieldFormat, objects: Map<string, PDFObject>): void {
  if (format.type === 'number') {
    const args = `${format.decimals}, ${format.separators}, 0, 0, ${quote(format.currency)}, ${format.currencyFirst}`;
    setScripts(field, objects, { F: `AFNumber_Format(${args});`, K: `AFNumber_Keystroke(${args});` });
  } else if (format.type === 'date') {
    setScripts(field, objects, { F: `AFDate_FormatEx(${quote(format.pattern)});`, K: `AFDate_KeystrokeEx(${quote(format.pattern)});` });
  } else setScripts(field, objects, { F: null, K: null });
}

export function writeCalculation(field: PDFDict, calc: FieldCalculation | null, objects: Map<string, PDFObject>): void {
  const code = calc && Object.keys(KINDS).find(k => KINDS[k] === calc.kind);
  setScripts(field, objects, { C: calc ? `AFSimple_Calculate("${code}", new Array(${calc.fields.map(quote).join(', ')}));` : null });
}

// ─── Values ─────────────────────────────────────────────────────────────────

/** The number someone typed, whichever way they group digits; null if it isn't one. */
export function parseNumber(value: string, separators: SeparatorStyle = 0): number | null {
  let s = value.replace(/[\s\u00a0]/g, '').replace(/^[^\d.,()+-]+|[^\d.,()]+$/g, '');
  const negative = /^\(.*\)$/.test(s) || s.startsWith('-');
  s = s.replace(/[()+-]/g, '');
  s = separators >= 2 && s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  return negative ? -Number(s) : Number(s);
}

export function formatNumber(n: number, f: Extract<FieldFormat, { type: 'number' }>): string {
  const [whole, part] = Math.abs(n).toFixed(f.decimals).split('.');
  const group = f.separators === 0 ? ',' : f.separators === 2 ? '.' : '';
  const digits = group ? whole.replace(/\B(?=(\d{3})+$)/g, group) : whole;
  const text = part ? `${digits}${f.separators >= 2 ? ',' : '.'}${part}` : digits;
  const minus = n < 0 && /[1-9]/.test(text) ? '-' : '';
  return f.currencyFirst ? `${minus}${f.currency}${text}` : `${minus}${text}${f.currency}`;
}

/** What the page shows for a stored value. */
export function displayValue(value: string, format: FieldFormat | undefined): string {
  if (!value || format?.type !== 'number') return value;
  const n = parseNumber(value, format.separators);
  return n == null ? value : formatNumber(n, format);
}

/** Whether `value` is something this field can hold. */
export function fitsFormat(value: string, format: FieldFormat | undefined): boolean {
  if (!value || !format || format.type === 'none') return true;
  return format.type === 'number' ? parseNumber(value, format.separators) != null : parseDate(value, format.pattern) != null;
}

/** yyyy-mm-dd as a date in the field's own pattern. */
export function formatDate(iso: string, pattern: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return '';
  return pattern.replace(/yyyy|yy|mmm|mm|m|dd|d/g, (k) => {
    switch (k) {
      case 'yyyy': return String(y).padStart(4, '0');
      case 'yy': return String(y % 100).padStart(2, '0');
      case 'mmm': return MONTHS[m - 1];
      case 'mm': return String(m).padStart(2, '0');
      case 'm': return String(m);
      case 'dd': return String(d).padStart(2, '0');
      default: return String(d);
    }
  });
}

/** A date in the field's pattern as yyyy-mm-dd; null if it isn't a real one. */
export function parseDate(value: string, pattern: string): string | null {
  const keys: string[] = [];
  const re = pattern.replace(/yyyy|yy|mmm|mm|m|dd|d|[^a-z]/g, (k) => {
    if (!/[a-z]/.test(k)) return /\s/.test(k) ? '\\s+' : `\\${k}`;
    keys.push(k[0]);
    return k === 'yyyy' ? '(\\d{4})' : k === 'mmm' ? '([A-Za-z]{3})[a-z]*' : k === 'yy' ? '(\\d{2})' : '(\\d{1,2})';
  });
  const m = new RegExp(`^\\s*${re}\\s*$`).exec(value);
  if (!m) return null;
  const at = (k: string) => {
    const part = m[keys.indexOf(k) + 1] ?? '1';
    return /\D/.test(part) ? MONTHS.findIndex(x => x.toLowerCase() === part.toLowerCase()) + 1 : Number(part);
  };
  let year = at('y');
  if (year < 100) year += year < 50 ? 2000 : 1900;
  const [month, day] = [at('m'), at('d')];
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function calculate(kind: CalculationKind, values: number[]): number {
  if (values.length === 0) return 0;
  switch (kind) {
    case 'sum': return values.reduce((a, b) => a + b, 0);
    case 'product': return values.reduce((a, b) => a * b, 1);
    case 'average': return values.reduce((a, b) => a + b, 0) / values.length;
    case 'min': return Math.min(...values);
    case 'max': return Math.max(...values);
  }
}
