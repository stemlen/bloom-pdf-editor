/** A form's answers as a whole: working out totals, clearing, and moving them in and out as files. */

import { PDFArray, PDFNull, PDFRef, PDFDict, type PDFDocumentData } from '../types';
import { resolveRef } from '../parser/parser';
import { fieldDictForWidget, setFormFieldValue } from './apply-field';
import { listAllFormWidgets, strVal } from './detect-fields';
import { calculate, parseNumber, readCalculation, type FieldCalculation } from './field-format';
import { kindOf } from './build-fields';
import { setButtonFieldValue } from './widget-appearances';
import type { AcroFormWidget } from './types';

/** Field name to what is stored in it. */
export type FormData = Record<string, string>;

/** Set a value whatever the field's read-only flag says: that only stops people. */
function write(doc: PDFDocumentData, w: AcroFormWidget, value: string | boolean): void {
  const open = { ...w, readOnly: false };
  if (typeof value === 'boolean') setButtonFieldValue(doc, open, value);
  else setFormFieldValue(doc, open, value);
}

// ─── Totals ─────────────────────────────────────────────────────────────────

/** Work out every calculated field. Returns whether any changed. */
export function recalculateForm(doc: PDFDocumentData): boolean {
  const widgets = listAllFormWidgets(doc);
  const byName = new Map<string, AcroFormWidget>();
  for (const w of widgets) if (!byName.has(w.fieldName)) byName.set(w.fieldName, w);
  const calcs = new Map<string, FieldCalculation>();
  for (const [name, w] of byName) {
    const calc = w.fieldType === 'Tx' ? readCalculation(w.dict, doc.objects) : null;
    if (calc) calcs.set(name, calc);
  }

  // A total can use other totals: those come first. A circle is cut where it closes.
  const order: string[] = [];
  const seen = new Set<string>();
  // "costs" also stands for "costs.rent", "costs.food"…
  const sources = (calc: FieldCalculation) => calc.fields.flatMap(f => (byName.has(f) ? [f] : [...byName.keys()].filter(n => n.startsWith(`${f}.`))));
  const visit = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    const calc = calcs.get(name);
    if (!calc) return;
    sources(calc).forEach(visit);
    order.push(name);
  };
  [...calcs.keys()].forEach(visit);
  writeOrder(doc, order.map(name => fieldRef(byName.get(name)!)));

  let changed = false;
  for (const name of order) {
    const w = byName.get(name)!;
    const calc = calcs.get(name)!;
    const used = sources(calc).filter(f => f !== name);
    const values = used.flatMap((f) => {
      const from = byName.get(f)!;
      const n = typeof from.value === 'string' ? parseNumber(from.value, from.format?.type === 'number' ? from.format.separators : 0) : null;
      return n == null ? [] : [n];
    });
    const comma = w.format?.type === 'number' && w.format.separators >= 2;
    const n = calculate(calc.kind, values);
    // A price without a quantity isn't an amount yet.
    const ready = calc.kind === 'product' ? values.length === used.length && used.length > 0 : values.length > 0;
    const text = ready ? String(Number(n.toFixed(w.format?.type === 'number' ? w.format.decimals : 6))) : '';
    const next = comma ? text.replace('.', ',') : text;
    if ((typeof w.value === 'string' ? w.value : '') === next) continue;
    write(doc, w, next);
    w.value = next;
    changed = true;
  }
  return changed;
}

function fieldRef(w: AcroFormWidget): PDFRef {
  const parent = w.dict.get('Parent');
  return !w.dict.has('T') && parent instanceof PDFRef ? parent : w.ref;
}

function writeOrder(doc: PDFDocumentData, refs: PDFRef[]): void {
  const form = resolveRef(doc.catalog.get('AcroForm') ?? PDFNull.instance, doc.objects);
  if (!(form instanceof PDFDict)) return;
  const old = resolveRef(form.get('CO') ?? PDFNull.instance, doc.objects);
  // Fields that calculate with scripts Bloom doesn't read keep their place.
  const keep = old instanceof PDFArray
    ? old.items.filter((o): o is PDFRef => o instanceof PDFRef && doc.objects.has(o.toKey()) && !refs.some(r => r.toKey() === o.toKey())) : [];
  if (refs.length + keep.length > 0) form.set('CO', new PDFArray([...refs, ...keep]));
  else form.delete('CO');
}

// ─── Clearing ───────────────────────────────────────────────────────────────

/** Put every field back to its default: empty, unless the form says otherwise. */
export function clearForm(doc: PDFDocumentData): void {
  const done = new Set<PDFDict>();
  for (const w of listAllFormWidgets(doc)) {
    const kind = kindOf(w);
    if (kind === 'signature' || kind === 'button') continue;
    const field = fieldDictForWidget(w, doc.objects);
    const dv = strVal(resolveRef(field.get('DV') ?? PDFNull.instance, doc.objects));
    if (kind === 'checkbox' || kind === 'radio') {
      const on = !!dv && dv !== 'Off' && dv === w.onState;
      // One "on" sets the whole group, so the ones that are off go first and only once.
      if (!done.has(field)) write(doc, w, false);
      if (on) write(doc, w, true);
    } else if (!done.has(field) && (w.value || dv)) {
      write(doc, w, dv);
    }
    done.add(field);
  }
  recalculateForm(doc);
}

// ─── Files ──────────────────────────────────────────────────────────────────

export function readFormData(doc: PDFDocumentData): FormData {
  const out: FormData = {};
  for (const w of listAllFormWidgets(doc)) {
    const kind = kindOf(w);
    if (!w.fieldName || kind === 'signature' || kind === 'button') continue;
    if (kind === 'checkbox' || kind === 'radio') {
      if (w.value === true) out[w.fieldName] = w.exportValue ?? 'Yes';
      else out[w.fieldName] ??= 'Off';
    } else out[w.fieldName] = Array.isArray(w.value) ? w.value.join('\n') : typeof w.value === 'string' ? w.value : '';
  }
  return out;
}

/** Fill the form in. Names the form doesn't have are returned, not guessed at. */
export function applyFormData(doc: PDFDocumentData, data: FormData): { filled: number; unknown: string[] } {
  const byName = new Map<string, AcroFormWidget[]>();
  for (const w of listAllFormWidgets(doc)) {
    const kind = kindOf(w);
    if (kind !== 'signature' && kind !== 'button') byName.set(w.fieldName, [...byName.get(w.fieldName) ?? [], w]);
  }
  let filled = 0;
  const unknown: string[] = [];
  for (const [name, value] of Object.entries(data)) {
    const places = byName.get(name);
    if (!places) { unknown.push(name); continue; }
    const kind = kindOf(places[0]);
    if (kind === 'checkbox' || kind === 'radio') {
      const wanted = value.trim();
      const off = !wanted || /^(off|no|false|0)$/i.test(wanted);
      const on = places.find(w => w.exportValue === wanted || w.onState === wanted)
        ?? (kind === 'checkbox' && !off ? places[0] : undefined);
      if (on) write(doc, on, true);
      else if (off) write(doc, places[0], false);
      else continue;
    } else {
      const max = places[0].maxLength ?? 0;
      write(doc, places[0], max > 0 ? [...value].slice(0, max).join('') : value);
    }
    filled++;
  }
  recalculateForm(doc);
  return { filled, unknown };
}

const escapeXml = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/\r/g, '&#13;');
function unescapeXml(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>|&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (all, cdata, e) => {
    if (cdata != null) return cdata;
    if (e[0] !== '#') return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase() as 'amp'] ?? all;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

/** Adobe's XML format for form answers (ISO 19444-1), which Acrobat imports. */
export function toXfdf(data: FormData): string {
  interface Node { value?: string; kids: Map<string, Node> }
  const root: Node = { kids: new Map() };
  for (const [name, value] of Object.entries(data)) {
    let node = root;
    for (const part of name.split('.')) {
      if (!node.kids.has(part)) node.kids.set(part, { kids: new Map() });
      node = node.kids.get(part)!;
    }
    node.value = value;
  }
  const print = (node: Node, pad: string): string => [...node.kids].map(([name, kid]) => `${pad}<field name="${escapeXml(name)}">`
    + (kid.value != null ? `<value>${escapeXml(kid.value)}</value>` : '')
    + (kid.kids.size ? `\n${print(kid, `${pad}  `)}${pad}` : '') + '</field>\n').join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">\n  <fields>\n${print(root, '    ')}  </fields>\n</xfdf>\n`;
}

export function fromXfdf(xml: string): FormData {
  const out: FormData = {};
  const path: string[] = [];
  const tags = /<field\b([^>]*?)(\/?)>|<\/field\s*>|<value\s*>([\s\S]*?)<\/value\s*>/g;
  for (const m of xml.replace(/<!--[\s\S]*?-->/g, '').matchAll(tags)) {
    if (m[0].startsWith('</field')) path.pop();
    else if (m[0].startsWith('<field')) {
      const name = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(m[1]);
      if (!m[2]) path.push(unescapeXml(name?.[1] ?? name?.[2] ?? ''));
    } else {
      const name = path.filter(Boolean).join('.');
      if (name) out[name] = unescapeXml(m[3]);
    }
  }
  return out;
}

/** A spreadsheet row: names in the first line, answers in the second. */
export function toCsv(data: FormData): string {
  // Spreadsheets run cells that start like a formula.
  const cell = (s: string) => {
    const safe = /^[=@\t\r]|^[+-](?![\d.,]+$)/.test(s) ? `'${s}` : s;
    return /[",\r\n]/.test(safe) || safe !== safe.trim() ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  // The mark at the start tells Excel this is UTF-8.
  return `\ufeff${Object.keys(data).map(cell).join(',')}\r\n${Object.values(data).map(cell).join(',')}\r\n`;
}

export function fromCsv(csv: string): FormData {
  const rows: string[][] = [[]];
  const text = csv.replace(/^\ufeff/, '');
  const first = text.split(/\r?\n/, 1)[0];
  const comma = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === comma) { rows[rows.length - 1].push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      rows[rows.length - 1].push(cell);
      cell = '';
      rows.push([]);
    } else cell += c;
  }
  if (cell || rows[rows.length - 1].length) rows[rows.length - 1].push(cell);
  const [names, values] = rows.filter(r => r.some(Boolean) || r === rows[0]);
  if (!names || !values) return {};
  const plain = (s: string) => s.replace(/^'(?=[=@+-])/, '');
  return Object.fromEntries(names.flatMap((name, i) => (name ? [[plain(name), plain(values[i] ?? '')]] : [])));
}

export function parseFormFile(text: string): FormData {
  return /<xfdf\b|<field\b/.test(text) ? fromXfdf(text) : fromCsv(text);
}
