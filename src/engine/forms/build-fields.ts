/**
 * Making and changing form fields: what "Prepare a form" does.
 *
 * Every field is a real AcroForm field (ISO 32000-2 §12.7) with its own drawn
 * appearance, so it works in any reader. Lists that undo keeps by reference
 * (/Annots, /Fields) are replaced, never changed in place.
 */

import {
  PDFArray, PDFDict, PDFName, PDFNull, PDFNumber, PDFRef, PDFString,
  type PDFDocumentData, type PDFObject, type PDFRectangle,
} from '../types';
import { resolveRef } from '../parser/parser';
import { getNextObjNum } from '../writer/serializer';
import { createSignatureField } from '../signatures/crypto/sign';
import { ensureDefaultResources, fieldDictForWidget, removeFieldsForWidgets, removeWidgetAnnots } from './apply-field';
import { MARK_CODES, drawButtonStates, readMark, type CheckMark } from './button-appearance';
import { buildWidget, detectFormFieldsOnPage, listAllFormWidgets, onStateName, strVal } from './detect-fields';
import {
  PLAIN, displayValue, readCalculation, writeCalculation, writeFormat, type FieldCalculation, type FieldFormat,
} from './field-format';
import { inherited } from './inherited';
import { regenerateTextAppearance } from './text-appearance';
import { encodeTextString } from './text-string';
import type { AcroFormWidget } from './types';

export type FieldKind = 'text' | 'checkbox' | 'radio' | 'dropdown' | 'list' | 'date' | 'signature' | 'button';
export type ButtonAction = { type: 'none' | 'reset' | 'print' } | { type: 'link'; url: string };
export type Rgb = [number, number, number];

/** Everything about a field that can be set. */
export interface FieldSettings {
  kind: FieldKind;
  name: string;
  /** Read out to people who can't see the form, and shown on hover. */
  tooltip: string;
  required: boolean;
  readOnly: boolean;
  /** Points; 0 fits the text to the box. */
  fontSize: number;
  color: Rgb;
  align: 0 | 1 | 2;
  border: Rgb | null;
  borderWidth: number;
  fill: Rgb | null;
  multiline: boolean;
  /** 0 for no limit. */
  maxLength: number;
  /** One letter per box; needs `maxLength`. */
  comb: boolean;
  format: FieldFormat;
  calculation: FieldCalculation | null;
  options: string[];
  /** For a dropdown: anything can be typed. */
  editable: boolean;
  mark: CheckMark;
  /** For a radio button: the answer it stands for. */
  choice: string;
  caption: string;
  action: ButtonAction;
}

export type NewField = Partial<FieldSettings> & {
  kind: FieldKind;
  rect: PDFRectangle;
  /** For radio buttons: the question this answer belongs to. */
  group?: string;
};

const FF = {
  readOnly: 1, required: 1 << 1, multiline: 1 << 12, noToggleToOff: 1 << 14, radio: 1 << 15, pushButton: 1 << 16,
  combo: 1 << 17, edit: 1 << 18, comb: 1 << 24,
};
const BLACK: Rgb = [0, 0, 0];
const GREY: Rgb = [0.45, 0.48, 0.53];

const BASE_NAMES: Record<FieldKind, string> = {
  text: 'Text', checkbox: 'Tick box', radio: 'Choice', dropdown: 'Dropdown', list: 'List', date: 'Date', signature: 'Signature', button: 'Button',
};

export function defaultSettings(kind: FieldKind): FieldSettings {
  return {
    kind, name: '', tooltip: '', required: false, readOnly: false,
    fontSize: 0, color: BLACK, align: kind === 'button' ? 1 : 0,
    border: kind === 'signature' ? null : GREY, borderWidth: 0.75, fill: kind === 'button' ? [0.92, 0.93, 0.95] : null,
    multiline: false, maxLength: 0, comb: false,
    format: kind === 'date' ? { type: 'date', pattern: 'dd/mm/yyyy' } : PLAIN, calculation: null,
    options: kind === 'dropdown' || kind === 'list' ? ['Option 1', 'Option 2', 'Option 3'] : [], editable: false,
    mark: kind === 'radio' ? 'dot' : 'check', choice: '', caption: kind === 'button' ? 'Clear form' : '',
    action: { type: kind === 'button' ? 'reset' : 'none' },
  };
}

/** Size a field gets when the page is clicked rather than dragged over. */
export const DEFAULT_SIZES: Record<FieldKind, { width: number; height: number }> = {
  text: { width: 180, height: 22 }, checkbox: { width: 14, height: 14 }, radio: { width: 14, height: 14 },
  dropdown: { width: 160, height: 22 }, list: { width: 160, height: 64 }, date: { width: 100, height: 22 },
  signature: { width: 180, height: 48 }, button: { width: 100, height: 26 },
};

// ─── The form itself ────────────────────────────────────────────────────────

function acroForm(doc: PDFDocumentData): PDFDict {
  const found = resolveRef(doc.catalog.get('AcroForm') ?? PDFNull.instance, doc.objects);
  if (found instanceof PDFDict) return found;
  const form = new PDFDict([['Fields', new PDFArray([])], ['DA', new PDFString('/Helv 0 Tf 0 g')]]);
  doc.catalog.set('AcroForm', form);
  return form;
}

function listFields(doc: PDFDocumentData, ref: PDFRef): void {
  const form = acroForm(doc);
  const old = resolveRef(form.get('Fields') ?? PDFNull.instance, doc.objects);
  form.set('Fields', new PDFArray([...(old instanceof PDFArray ? old.items : []), ref]));
}

function annotRefs(doc: PDFDocumentData, pageIndex: number): PDFObject[] {
  const list = resolveRef(doc.pages[pageIndex].dict.get('Annots') ?? PDFNull.instance, doc.objects);
  return list instanceof PDFArray ? list.items : [];
}

const toArray = (r: PDFRectangle) => new PDFArray([r.x, r.y, r.x + r.width, r.y + r.height].map(v => new PDFNumber(Number(v.toFixed(3)))));

/** Reads down the page, then across: a field comes before those below it or to its right. */
export function readsBefore(a: PDFRectangle, b: PDFRectangle): boolean {
  const [ma, mb] = [a.y + a.height / 2, b.y + b.height / 2];
  const sameLine = Math.abs(ma - mb) < Math.max(4, Math.min(a.height, b.height) * 0.6);
  return sameLine ? a.x < b.x : ma > mb;
}

/** Puts a new widget among the page's others where someone filling in the form would reach it. */
function placeInOrder(doc: PDFDocumentData, pageIndex: number, ref: PDFRef, rect: PDFRectangle): void {
  const items = annotRefs(doc, pageIndex).filter(o => !(o instanceof PDFRef && o.toKey() === ref.toKey()));
  const widgets = new Map(detectFormFieldsOnPage(doc, pageIndex).map(w => [w.ref.toKey(), w.rect]));
  const at = items.findIndex((o) => {
    const other = o instanceof PDFRef ? widgets.get(o.toKey()) : undefined;
    return !!other && readsBefore(rect, other);
  });
  const next = [...items];
  next.splice(at < 0 ? next.length : at, 0, ref);
  doc.pages[pageIndex].dict.set('Annots', new PDFArray(next));
}

/** Names can't hold a full stop: it separates a field from its group. */
export const cleanFieldName = (name: string) => name.replace(/\s+/g, ' ').replace(/\./g, '').trim();

/** Names of every field and every group of fields. */
function namesInUse(doc: PDFDocumentData): Set<string> {
  const out = new Set<string>();
  for (const w of listAllFormWidgets(doc)) {
    const parts = w.fieldName.split('.');
    parts.forEach((_, i) => out.add(parts.slice(0, i + 1).join('.')));
  }
  return out;
}

function uniqueName(wanted: string, used: Set<string>, prefix = ''): string {
  if (!used.has(prefix + wanted)) return wanted;
  const base = wanted.replace(/ \d+$/, '');
  let i = 2;
  while (used.has(`${prefix}${base} ${i}`)) i++;
  return `${base} ${i}`;
}

// ─── Reading ────────────────────────────────────────────────────────────────

const colorOf = (o: PDFObject | undefined): Rgb | null => {
  if (!(o instanceof PDFArray)) return null;
  const v = o.asNumbers();
  if (v.length === 1) return [v[0], v[0], v[0]];
  if (v.length === 3) return [v[0], v[1], v[2]];
  if (v.length === 4) return [0, 1, 2].map(i => (1 - v[i]) * (1 - v[3])) as Rgb;
  return null;
};

export function kindOf(w: AcroFormWidget): FieldKind {
  switch (w.fieldType) {
    case 'Sig': return 'signature';
    case 'Ch': return w.choiceFlags & FF.combo ? 'dropdown' : 'list';
    case 'Btn': return w.buttonFlags & FF.pushButton ? 'button' : w.buttonFlags & FF.radio ? 'radio' : 'checkbox';
    default: return w.format?.type === 'date' ? 'date' : 'text';
  }
}

function readAction(dict: PDFDict, doc: PDFDocumentData): ButtonAction {
  const a = resolveRef(dict.get('A') ?? PDFNull.instance, doc.objects);
  const type = a instanceof PDFDict ? a.getName('S') : undefined;
  if (type === 'ResetForm') return { type: 'reset' };
  if (type === 'Named' && (a as PDFDict).getName('N') === 'Print') return { type: 'print' };
  if (type === 'URI') return { type: 'link', url: strVal((a as PDFDict).get('URI')) };
  return { type: 'none' };
}

export function readFieldSettings(doc: PDFDocumentData, w: AcroFormWidget): FieldSettings {
  const { objects } = doc;
  const kind = kindOf(w);
  const ffObj = resolveRef(inherited(w.dict, 'Ff', objects) ?? PDFNull.instance, objects);
  const ff = ffObj instanceof PDFNumber ? ffObj.value : 0;
  const q = inherited(w.dict, 'Q', objects) ?? acroForm(doc).get('Q');
  const mk = resolveRef(w.dict.get('MK') ?? PDFNull.instance, objects);
  const mkGet = (key: string) => (mk instanceof PDFDict ? mk.get(key) : undefined);
  const da = w.defaultAppearance;
  const rg = /([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/.exec(da);
  const g = /(?:^|\s)([\d.]+)\s+g(?:\s|$)/.exec(da);
  return {
    kind,
    name: strVal(fieldDictForWidget(w, objects).get('T')),
    tooltip: w.tooltip ?? '',
    required: w.required,
    readOnly: w.readOnly,
    fontSize: Number(/([\d.]+)\s+Tf/.exec(da)?.[1] ?? 0),
    color: rg ? [Number(rg[1]), Number(rg[2]), Number(rg[3])] : g ? [Number(g[1]), Number(g[1]), Number(g[1])] : BLACK,
    align: (q instanceof PDFNumber && (q.value === 1 || q.value === 2) ? q.value : 0) as 0 | 1 | 2,
    border: colorOf(mkGet('BC')),
    borderWidth: w.borderWidth,
    fill: colorOf(mkGet('BG')),
    multiline: w.multiline,
    maxLength: w.maxLength ?? 0,
    comb: w.fieldType === 'Tx' && (ff & FF.comb) !== 0,
    format: w.format ?? PLAIN,
    calculation: w.fieldType === 'Tx' ? readCalculation(w.dict, objects) : null,
    options: w.options,
    editable: kind === 'dropdown' && (ff & FF.edit) !== 0,
    mark: readMark(w.dict, doc, kind === 'radio'),
    choice: kind === 'radio' ? w.exportValue ?? '' : '',
    caption: kind === 'button' ? strVal(mkGet('CA')) : '',
    action: kind === 'button' ? readAction(w.dict, doc) : { type: 'none' },
  };
}

/** The widget as it is now, by reference. */
export function widgetByRef(doc: PDFDocumentData, ref: PDFRef): AcroFormWidget | null {
  const dict = doc.objects.get(ref.toKey());
  if (!(dict instanceof PDFDict)) return null;
  const names: string[] = [];
  let cur: PDFObject = dict;
  for (let depth = 0; cur instanceof PDFDict && depth < 32; depth++) {
    const t = strVal(cur.get('T'));
    if (t) names.unshift(t);
    cur = resolveRef(cur.get('Parent') ?? PDFNull.instance, doc.objects);
  }
  const p = dict.get('P');
  return buildWidget(dict, ref, names.join('.'), p instanceof PDFRef ? p : null, doc.objects);
}

// ─── Writing ────────────────────────────────────────────────────────────────

const numbers = (c: number[]) => new PDFArray(c.map(v => new PDFNumber(v)));

/** Settings that belong to the box on the page rather than to the field. */
function writeLook(dict: PDFDict, s: FieldSettings, doc: PDFDocumentData): void {
  const old = resolveRef(dict.get('MK') ?? PDFNull.instance, doc.objects);
  const mk = new PDFDict(old instanceof PDFDict ? [...old.entries()] : []);
  const put = (key: string, value: PDFObject | null) => { if (value) mk.set(key, value); else mk.delete(key); };
  put('BC', s.border && numbers(s.border));
  put('BG', s.fill && numbers(s.fill));
  if (s.kind === 'checkbox' || s.kind === 'radio') put('CA', new PDFString(MARK_CODES[s.mark]));
  if (s.kind === 'button') put('CA', encodeTextString(s.caption));
  if (mk.size > 0) dict.set('MK', mk);
  else dict.delete('MK');
  dict.delete('Border');
  dict.set('BS', new PDFDict([['W', new PDFNumber(s.border ? s.borderWidth : 0)], ['S', new PDFName('S')]]));
  const font = s.kind === 'checkbox' || s.kind === 'radio' ? 'ZaDb' : /\/(\S+)\s+[\d.]+\s+Tf/.exec(strVal(dict.get('DA')))?.[1] ?? 'Helv';
  const color = s.color.every(v => v === s.color[0]) ? `${s.color[0]} g` : `${s.color.join(' ')} rg`;
  dict.set('DA', new PDFString(`/${font} ${s.fontSize} Tf ${color}`));
  if (s.align) dict.set('Q', new PDFNumber(s.align));
  else if (inherited(dict, 'Q', doc.objects)) dict.set('Q', new PDFNumber(0));
}

/** Settings the field shares between all its places. */
function writeField(field: PDFDict, s: FieldSettings, doc: PDFDocumentData): void {
  if (s.tooltip) field.set('TU', encodeTextString(s.tooltip));
  else field.delete('TU');
  const inheritedFf = resolveRef(inherited(field, 'Ff', doc.objects) ?? PDFNull.instance, doc.objects);
  let ff = inheritedFf instanceof PDFNumber ? inheritedFf.value : 0;
  const flag = (bit: number, on: boolean) => { ff = on ? ff | bit : ff & ~bit; };
  flag(FF.readOnly, s.readOnly);
  flag(FF.required, s.required);
  if (s.kind === 'text' || s.kind === 'date') {
    flag(FF.multiline, s.multiline);
    // Boxes for single letters need a limit, and a single line.
    flag(FF.comb, s.comb && s.maxLength > 0 && !s.multiline);
    if (s.maxLength > 0) field.set('MaxLen', new PDFNumber(s.maxLength));
    else field.delete('MaxLen');
    writeFormat(field, s.format, doc.objects);
    writeCalculation(field, s.calculation, doc.objects);
  } else if (s.kind === 'dropdown' || s.kind === 'list') {
    flag(FF.combo, s.kind === 'dropdown');
    flag(FF.edit, s.kind === 'dropdown' && s.editable);
  } else if (s.kind === 'radio') {
    flag(FF.radio, true);
    flag(FF.noToggleToOff, true);
  } else if (s.kind === 'button') flag(FF.pushButton, true);
  field.set('Ff', new PDFNumber(ff));
}

function writeAction(dict: PDFDict, action: ButtonAction): void {
  const name = (v: string) => new PDFName(v);
  if (action.type === 'reset') dict.set('A', new PDFDict([['S', name('ResetForm')]]));
  else if (action.type === 'print') dict.set('A', new PDFDict([['S', name('Named')], ['N', name('Print')]]));
  else if (action.type === 'link' && action.url.trim()) dict.set('A', new PDFDict([['S', name('URI')], ['URI', new PDFString(encodeURI(decodeSafe(action.url.trim())))]]));
  else dict.delete('A');
}

function decodeSafe(url: string): string {
  try { return decodeURI(url); } catch { return url; }
}

/** Draw a widget again from its settings and its field's value. */
export function redrawField(doc: PDFDocumentData, ref: PDFRef): void {
  const w = widgetByRef(doc, ref);
  if (!w || w.fieldType === 'Sig') return;
  const s = readFieldSettings(doc, w);
  if (s.kind === 'checkbox' || s.kind === 'radio') {
    drawButtonStates(doc, w.dict, w.onState ?? 'Yes', w.rect.width, w.rect.height, {
      round: s.kind === 'radio', mark: s.mark, color: s.color, border: s.border, fill: s.fill, borderWidth: s.borderWidth,
    });
    return;
  }
  const value = s.kind === 'button' ? s.caption : typeof w.value === 'string' ? displayValue(w.value, w.format) : '';
  regenerateTextAppearance(doc, w, value);
}

/** Every place a field is shown. */
function placesOf(doc: PDFDocumentData, w: AcroFormWidget): PDFRef[] {
  const field = fieldDictForWidget(w, doc.objects);
  const kids = resolveRef(field.get('Kids') ?? PDFNull.instance, doc.objects);
  return field === w.dict || !(kids instanceof PDFArray) ? [w.ref] : kids.items.filter((k): k is PDFRef => k instanceof PDFRef);
}

/** /Opt holds the answers' real names once one of them can't be a PDF name. */
function nameChoices(doc: PDFDocumentData, group: PDFDict, labels: string[]): void {
  const kids = resolveRef(group.get('Kids') ?? PDFNull.instance, doc.objects);
  if (!(kids instanceof PDFArray)) return;
  const plain = labels.every((l, i) => /^[A-Za-z][\w-]*$/.test(l) && l !== 'Off' && labels.indexOf(l) === i);
  if (plain) group.delete('Opt');
  else group.set('Opt', new PDFArray(labels.map(encodeTextString)));
  kids.items.forEach((kid, i) => {
    const dict = resolveRef(kid, doc.objects);
    if (!(dict instanceof PDFDict)) return;
    const old = onStateName(dict, doc.objects);
    const next = plain ? labels[i] : String(i);
    const ap = resolveRef(dict.get('AP') ?? PDFNull.instance, doc.objects);
    const states = ap instanceof PDFDict ? resolveRef(ap.get('N') ?? PDFNull.instance, doc.objects) : null;
    if (old === next) return;
    const picture = old && states instanceof PDFDict ? states.get(old) : undefined;
    const off = states instanceof PDFDict ? states.get('Off') : undefined;
    dict.set('AP', new PDFDict([['N', new PDFDict([[next, picture ?? PDFNull.instance], ['Off', off ?? PDFNull.instance]])]]));
    const on = dict.getName('AS') !== 'Off' && dict.getName('AS') === old;
    if (on) {
      dict.set('AS', new PDFName(next));
      group.set('V', new PDFName(next));
    }
  });
}

function choiceLabels(doc: PDFDocumentData, group: PDFDict): string[] {
  const kids = resolveRef(group.get('Kids') ?? PDFNull.instance, doc.objects);
  if (!(kids instanceof PDFArray)) return [];
  return kids.items.map((k, i) => (k instanceof PDFRef ? widgetByRef(doc, k)?.exportValue : null) ?? `Option ${i + 1}`);
}

/** Add fields to a page. Returns the new widgets, in the order given. */
export function createFormFields(doc: PDFDocumentData, pageIndex: number, specs: NewField[]): AcroFormWidget[] {
  const page = doc.pages[pageIndex];
  acroForm(doc);
  ensureDefaultResources(doc);
  const used = namesInUse(doc);
  const groups = new Map<string, PDFRef>();
  for (const w of listAllFormWidgets(doc)) {
    const parent = w.dict.get('Parent');
    if (kindOf(w) === 'radio' && parent instanceof PDFRef && !w.dict.has('T')) groups.set(w.fieldName, parent);
  }
  const made: PDFRef[] = [];

  for (const spec of specs) {
    const s: FieldSettings = { ...defaultSettings(spec.kind), ...spec };
    const wanted = cleanFieldName(spec.name ?? '') || `${BASE_NAMES[s.kind]} 1`;

    if (s.kind === 'signature') {
      const name = uniqueName(wanted, used);
      used.add(name);
      const ref = createSignatureField(doc, pageIndex, spec.rect, name);
      const dict = doc.objects.get(ref.toKey()) as PDFDict;
      dict.set('T', encodeTextString(name));
      writeField(dict, s, doc);
      placeInOrder(doc, pageIndex, ref, spec.rect);
      made.push(ref);
      continue;
    }

    const ref = new PDFRef(getNextObjNum(doc), 0);
    const dict = new PDFDict([
      ['Type', new PDFName('Annot')], ['Subtype', new PDFName('Widget')],
      ['Rect', toArray(spec.rect)], ['F', new PDFNumber(4)], ['P', page.ref],
    ]);
    doc.objects.set(ref.toKey(), dict);
    if (s.kind === 'radio') {
      const wantedGroup = cleanFieldName(spec.group ?? '') || wanted;
      let groupRef = spec.group ? groups.get(wantedGroup) : undefined;
      const existing = groupRef && doc.objects.get(groupRef.toKey());
      const labels = existing instanceof PDFDict ? choiceLabels(doc, existing) : [];
      if (!(existing instanceof PDFDict)) {
        const name = uniqueName(wantedGroup, used);
        used.add(name);
        groupRef = new PDFRef(getNextObjNum(doc), 0);
        const group = new PDFDict([['FT', new PDFName('Btn')], ['T', encodeTextString(name)], ['Kids', new PDFArray([])], ['V', new PDFName('Off')]]);
        doc.objects.set(groupRef.toKey(), group);
        writeField(group, s, doc);
        listFields(doc, groupRef);
        groups.set(wantedGroup, groupRef);
      }
      const group = doc.objects.get(groupRef!.toKey()) as PDFDict;
      const kids = resolveRef(group.get('Kids') ?? PDFNull.instance, doc.objects) as PDFArray;
      group.set('Kids', new PDFArray([...kids.items, ref]));
      dict.set('Parent', groupRef!);
      dict.set('AS', new PDFName('Off'));
      writeLook(dict, s, doc);
      redrawField(doc, ref);
      const choice = s.choice.trim() || `Option ${labels.length + 1}`;
      nameChoices(doc, group, [...labels, uniqueName(choice, new Set(labels))]);
    } else {
      const name = uniqueName(wanted, used);
      used.add(name);
      dict.set('FT', new PDFName(s.kind === 'checkbox' || s.kind === 'button' ? 'Btn' : s.kind === 'dropdown' || s.kind === 'list' ? 'Ch' : 'Tx'));
      dict.set('T', encodeTextString(name));
      listFields(doc, ref);
      writeField(dict, s, doc);
      writeLook(dict, s, doc);
      if (s.kind === 'dropdown' || s.kind === 'list') dict.set('Opt', new PDFArray(s.options.map(encodeTextString)));
      if (s.kind === 'button') writeAction(dict, s.action);
      if (s.kind === 'checkbox') { dict.set('V', new PDFName('Off')); dict.set('AS', new PDFName('Off')); }
      redrawField(doc, ref);
    }
    placeInOrder(doc, pageIndex, ref, spec.rect);
    made.push(ref);
  }
  return made.flatMap(ref => widgetByRef(doc, ref) ?? []);
}

/** Change a field. Returns the name it ended up with (names stay unique). */
export function updateFormField(doc: PDFDocumentData, ref: PDFRef, patch: Partial<Omit<FieldSettings, 'kind'>>): string {
  const w = widgetByRef(doc, ref);
  if (!w) return '';
  const { objects } = doc;
  const field = fieldDictForWidget(w, objects);
  const s: FieldSettings = { ...readFieldSettings(doc, w), ...patch };

  if (patch.name != null) {
    const partial = strVal(field.get('T'));
    const prefix = w.fieldName.slice(0, w.fieldName.length - partial.length);
    const wanted = cleanFieldName(patch.name);
    if (wanted && wanted !== partial) {
      const used = namesInUse(doc);
      used.delete(w.fieldName);
      const name = uniqueName(wanted, used, prefix);
      field.set('T', encodeTextString(name));
      renameInCalculations(doc, w.fieldName, prefix + name);
      s.name = name;
    } else s.name = partial;
  }
  // Settings moved to the field must not stay behind on the widget.
  if (field !== w.dict) for (const key of ['Ff', 'TU', 'MaxLen', 'AA']) w.dict.delete(key);
  writeField(field, s, doc);
  if (s.kind === 'signature') return s.name;

  if (patch.options) {
    // What a file stores for an option it already had is kept.
    const stored = new Map(w.options.map((o, i) => [o, w.optionValues?.[i] ?? o]));
    field.set('Opt', new PDFArray(patch.options.map((o) => {
      const value = stored.get(o) ?? o;
      return value === o ? encodeTextString(o) : new PDFArray([encodeTextString(value), encodeTextString(o)]);
    })));
    if (typeof w.value === 'string' && w.value && !s.editable && !patch.options.includes(w.value)) {
      field.delete('V');
      field.delete('I');
    } else if (typeof w.value === 'string' && patch.options.includes(w.value)) field.set('I', new PDFArray([new PDFNumber(patch.options.indexOf(w.value))]));
  }
  if (s.kind === 'button') writeAction(w.dict, s.action);
  writeLook(w.dict, s, doc);
  if (patch.choice != null && s.kind === 'radio' && field !== w.dict) {
    const labels = choiceLabels(doc, field);
    const at = placesOf(doc, w).findIndex(r => r.toKey() === ref.toKey());
    const others = new Set(labels.filter((_, i) => i !== at));
    labels[at] = uniqueName(patch.choice.trim() || `Option ${at + 1}`, others);
    nameChoices(doc, field, labels);
  }
  for (const place of placesOf(doc, w)) redrawField(doc, place);
  return s.name;
}

/** Move or resize a widget. */
export function setFieldRect(doc: PDFDocumentData, ref: PDFRef, rect: PDFRectangle): void {
  const w = widgetByRef(doc, ref);
  if (!w) return;
  w.dict.set('Rect', toArray(rect));
  // A move keeps the drawing; a new size needs a new one.
  if (Math.abs(w.rect.width - rect.width) > 0.01 || Math.abs(w.rect.height - rect.height) > 0.01) redrawField(doc, ref);
}

/** Take fields off a page, and out of the form once they are shown nowhere. */
export function deleteFormFields(doc: PDFDocumentData, pageIndex: number, refs: PDFRef[]): void {
  removeWidgetAnnots(doc.pages[pageIndex].dict, refs, doc.objects);
  // Answers of a radio group are named by position, so their names are read before any goes.
  const groups = new Map<PDFDict, Array<{ key: string; label: string }>>();
  const gone = new Set(refs.map(r => r.toKey()));
  for (const ref of refs) {
    const w = widgetByRef(doc, ref);
    if (!w || kindOf(w) !== 'radio') continue;
    const group = fieldDictForWidget(w, doc.objects);
    if (group === w.dict || groups.has(group)) continue;
    const labels = choiceLabels(doc, group);
    groups.set(group, placesOf(doc, w).map((r, i) => ({ key: r.toKey(), label: labels[i] })));
  }
  removeFieldsForWidgets(doc, refs);
  for (const ref of refs) doc.objects.delete(ref.toKey());
  for (const [group, answers] of groups) {
    const left = answers.filter(a => !gone.has(a.key));
    if (!left.length) continue;
    nameChoices(doc, group, left.map(a => a.label));
    const chosen = left.some(a => (doc.objects.get(a.key) as PDFDict | undefined)?.getName('AS') === group.getName('V'));
    if (!chosen) group.set('V', new PDFName('Off'));
  }
}

/** Copies of fields, moved by (dx, dy). A copied radio button joins the same question. */
export function duplicateFormFields(doc: PDFDocumentData, pageIndex: number, refs: PDFRef[], dx: number, dy: number): AcroFormWidget[] {
  return createFormFields(doc, pageIndex, refs.flatMap((ref): NewField[] => {
    const w = widgetByRef(doc, ref);
    if (!w) return [];
    const s = readFieldSettings(doc, w);
    return [{
      ...s, rect: { ...w.rect, x: w.rect.x + dx, y: w.rect.y + dy },
      ...(s.kind === 'radio' ? { group: w.fieldName, choice: '' } : {}),
    }];
  }));
}

// ─── Tab order ──────────────────────────────────────────────────────────────

/** Set the order Tab goes through the page's fields. */
export function setTabOrder(doc: PDFDocumentData, pageIndex: number, order: PDFRef[]): void {
  const wanted = order.map(r => r.toKey());
  const fields = new Set(wanted);
  const queue = [...order];
  // Fields swap places among themselves; other annotations stay where they are.
  const next = annotRefs(doc, pageIndex).map(o => (o instanceof PDFRef && fields.has(o.toKey()) ? queue.shift()! : o));
  doc.pages[pageIndex].dict.set('Annots', new PDFArray(next));
  // /Tabs would make readers use rows, columns or structure instead.
  doc.pages[pageIndex].dict.delete('Tabs');
}

export function sortTabOrder(doc: PDFDocumentData, pageIndex: number): void {
  const left = detectFormFieldsOnPage(doc, pageIndex);
  const sorted: AcroFormWidget[] = [];
  for (const w of left) {
    const at = sorted.findIndex(o => readsBefore(w.rect, o.rect));
    sorted.splice(at < 0 ? sorted.length : at, 0, w);
  }
  setTabOrder(doc, pageIndex, sorted.map(w => w.ref));
}

function renameInCalculations(doc: PDFDocumentData, from: string, to: string): void {
  for (const w of listAllFormWidgets(doc)) {
    const calc = w.fieldType === 'Tx' ? readCalculation(w.dict, doc.objects) : null;
    if (!calc?.fields.includes(from)) continue;
    writeCalculation(fieldDictForWidget(w, doc.objects), { ...calc, fields: calc.fields.map(f => (f === from ? to : f)) }, doc.objects);
  }
}


