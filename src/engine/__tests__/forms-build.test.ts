/** Making a form: finding places to fill in, and creating, changing, ordering and removing fields. */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import * as engine from '../index';
import { captureHistoryEntry, restoreAnnotSnapshot, restoreHistoryResources } from '../editing/editor-history';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, PDFStream, PDFString, type PDFDocumentData } from '../types';
import { resolveRef } from '../parser/parser';

const load = (name: string) => engine.parsePDF(new Uint8Array(readFileSync(join(__dirname, 'fixtures/forms', name))));
const blank = async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([600, 800]);
  pdf.addPage([600, 800]);
  return engine.parsePDF(await pdf.save());
};
const reopen = async (doc: PDFDocumentData) => engine.parsePDF(await engine.saveOptimized(doc));
const fields = (doc: PDFDocumentData, page = 0) => engine.detectFormFieldsOnPage(doc, page);
const field = (doc: PDFDocumentData, name: string) => fields(doc).find(f => f.fieldName === name)!;
const settings = (doc: PDFDocumentData, name: string) => engine.readFieldSettings(doc, field(doc, name));
const rect = (x: number, y: number, width = 100, height = 20) => ({ x, y, width, height });
const drawing = (doc: PDFDocumentData, name: string) => {
  const ap = resolveRef(field(doc, name).dict.get('AP')!, doc.objects) as PDFDict;
  return new TextDecoder('latin1').decode((resolveRef(ap.get('N')!, doc.objects) as PDFStream).getBytes());
};

beforeAll(() => {
  // Fonts come from the web server in the app; letter widths don't matter here.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('finding fields on a printed form', () => {
  it('finds lines, blanks, tick boxes, choices, letter boxes, table cells and signatures', async () => {
    const found = await engine.findFormFields(await load('printed-form.pdf'), 0);
    const by = (name: string) => found.find(f => f.name === name);
    expect(by('Full name')).toMatchObject({ kind: 'text', required: true });
    expect(by('Email')).toMatchObject({ kind: 'text', required: false });
    expect(by('Date of birth')).toMatchObject({ kind: 'date', format: { type: 'date', pattern: 'dd/mm/yyyy' } });
    expect(by('Phone')).toMatchObject({ kind: 'text' });
    expect(by('Joined on')).toMatchObject({ kind: 'date' });
    expect(found.filter(f => f.kind === 'checkbox').map(f => f.name)).toEqual(['Male', 'Female', 'Other']);
    expect(found.filter(f => f.kind === 'radio').map(f => [f.group, f.choice])).toEqual([
      ['Payment method', 'Cash'], ['Payment method', 'Card'], ['Payment method', 'Bank transfer'],
    ]);
    expect(by('PAN')).toMatchObject({ comb: true, maxLength: 10 });
    expect(found.filter(f => f.name === 'Address')).toHaveLength(3);
    expect(by('Comments')).toMatchObject({ multiline: true });
    expect(found.filter(f => f.name === 'Qty')).toHaveLength(4);
    expect(by('Signature of applicant')).toMatchObject({ kind: 'signature' });
    // The rule under the title and the one above the footer aren't for writing on.
    expect(found).toHaveLength(37);
  });

  it('names boxed fields by the small print inside them, and ticks Yes and No columns', async () => {
    const found = await engine.findFormFields(await load('boxed-form.pdf'), 0);
    const names = found.map(f => f.name);
    expect(names).toEqual(expect.arrayContaining(['Last name', 'Middle initial', 'Street address', 'ZIP code', 'Account number', 'Reference code']));
    expect(found.find(f => f.name === 'Describe the duties performed')).toMatchObject({ multiline: true });
    expect(found.find(f => f.name?.startsWith('Start date'))).toMatchObject({ kind: 'date', format: { pattern: 'mm/dd/yyyy' } });
    expect(found.filter(f => f.kind === 'checkbox').map(f => f.name)).toEqual([
      'Do you need a permit? Yes', 'Do you need a permit? No', 'Have you worked here before? Yes', 'Have you worked here before? No',
      'Can you travel? Yes', 'Can you travel? No', 'I agree to the terms', 'Send me updates', 'Active', 'Retired',
    ]);
  });

  it('leaves reports, contents lists, filled tables and footnote rules alone', async () => {
    expect(await engine.findFormFields(await load('report-no-form.pdf'), 0)).toEqual([]);
  });

  it('does not find the same places twice', async () => {
    const doc = await load('printed-form.pdf');
    engine.createFormFields(doc, 0, await engine.findFormFields(doc, 0));
    expect(await engine.findFormFields(doc, 0)).toEqual([]);
  });

  it('puts fields in the right place when the page has a shifted crop box', async () => {
    const pdf = await PDFDocument.load(readFileSync(join(__dirname, 'fixtures/forms/printed-form.pdf')));
    const plain = await engine.findFormFields(await engine.parsePDF(await pdf.save()), 0);
    pdf.getPage(0).setCropBox(20, 30, 560, 800);
    const cropped = await engine.findFormFields(await engine.parsePDF(await pdf.save()), 0);
    const at = (list: typeof plain) => list.find(f => f.name === 'Email')!.rect;
    expect(at(cropped).x).toBeCloseTo(at(plain).x, 1);
    expect(at(cropped).y).toBeCloseTo(at(plain).y, 1);
  });
});

describe('creating fields', () => {
  it('makes every kind of field, readable by another library', async () => {
    const doc = await blank();
    engine.createFormFields(doc, 0, [
      { kind: 'text', name: 'Name', rect: rect(50, 700), required: true, tooltip: 'Your full name' },
      { kind: 'checkbox', name: 'Agree', rect: rect(50, 660, 14, 14) },
      { kind: 'radio', group: 'Size', choice: 'Small', rect: rect(50, 620, 14, 14) },
      { kind: 'radio', group: 'Size', choice: 'Extra large', rect: rect(90, 620, 14, 14) },
      { kind: 'dropdown', name: 'Country', options: ['India', 'Nepal'], rect: rect(50, 580) },
      { kind: 'list', name: 'Colour', options: ['Red', 'Green'], rect: rect(50, 500, 100, 60) },
      { kind: 'date', name: 'Start', rect: rect(50, 460) },
      { kind: 'signature', name: 'Sign', rect: rect(50, 400, 150, 40) },
      { kind: 'button', name: 'Go', caption: 'Clear', rect: rect(50, 360) },
    ]);
    const bytes = await engine.saveOptimized(doc);
    const form = (await PDFDocument.load(bytes)).getForm();
    expect(form.getFields().map(f => [f.constructor.name, f.getName()])).toEqual([
      ['PDFTextField', 'Name'], ['PDFCheckBox', 'Agree'], ['PDFRadioGroup', 'Size'], ['PDFDropdown', 'Country'],
      ['PDFOptionList', 'Colour'], ['PDFTextField', 'Start'], ['PDFSignature', 'Sign'], ['PDFButton', 'Go'],
    ]);
    expect(form.getTextField('Name').isRequired()).toBe(true);
    expect(form.getRadioGroup('Size').getOptions()).toEqual(['Small', 'Extra large']);
    expect(form.getDropdown('Country').getOptions()).toEqual(['India', 'Nepal']);

    const saved = await engine.parsePDF(bytes);
    expect(fields(saved).map(f => engine.kindOf(f))).toEqual(['text', 'checkbox', 'radio', 'radio', 'dropdown', 'list', 'date', 'signature', 'button']);
    expect(settings(saved, 'Name')).toMatchObject({ tooltip: 'Your full name', required: true });
    expect(settings(saved, 'Start').format).toEqual({ type: 'date', pattern: 'dd/mm/yyyy' });
    expect(settings(saved, 'Go')).toMatchObject({ caption: 'Clear', action: { type: 'reset' } });
    expect(drawing(saved, 'Go')).toContain('(Clear)');
  });

  it('keeps names unique and free of full stops', async () => {
    const doc = await blank();
    engine.createFormFields(doc, 0, [{ kind: 'text', name: 'City', rect: rect(50, 700) }, { kind: 'text', name: 'City', rect: rect(50, 600) }, { kind: 'text', name: 'No. 1', rect: rect(50, 500) }]);
    engine.createFormFields(doc, 1, [{ kind: 'text', name: 'City', rect: rect(50, 700) }]);
    expect(engine.listAllFormWidgets(doc).map(f => f.fieldName)).toEqual(['City', 'City 2', 'No 1', 'City 3']);
    expect(engine.updateFormField(doc, field(doc, 'City 2').ref, { name: 'City' })).toBe('City 2');
    expect(engine.updateFormField(doc, field(doc, 'City 2').ref, { name: 'Town' })).toBe('Town');
  });

  it('keeps names in other scripts', async () => {
    const doc = await blank();
    engine.createFormFields(doc, 0, [
      { kind: 'text', name: 'नाम', rect: rect(50, 700) },
      { kind: 'radio', group: 'लिंग', choice: 'पुरुष', rect: rect(50, 600, 14, 14) }, { kind: 'radio', group: 'लिंग', choice: 'महिला', rect: rect(90, 600, 14, 14) },
    ]);
    const women = fields(doc).find(f => f.exportValue === 'महिला')!;
    engine.setButtonFieldValue(doc, women, true);
    const bytes = await engine.saveOptimized(doc);
    const form = (await PDFDocument.load(bytes)).getForm();
    expect(form.getTextField('नाम')).toBeTruthy();
    expect(form.getRadioGroup('लिंग').getSelected()).toBe('महिला');
  });
});

describe('changing fields', () => {
  it('writes settings and draws the value again', async () => {
    const doc = await blank();
    engine.createFormFields(doc, 0, [{ kind: 'text', name: 'Amount', rect: rect(50, 700) }]);
    engine.setFormFieldValue(doc, field(doc, 'Amount'), '1234.5');
    engine.updateFormField(doc, field(doc, 'Amount').ref, {
      format: { type: 'number', decimals: 2, separators: 0, currency: '$', currencyFirst: true }, align: 2, fontSize: 9, color: [1, 0, 0], fill: [1, 1, 0], readOnly: true,
    });
    const saved = await reopen(doc);
    expect(settings(saved, 'Amount')).toMatchObject({ align: 2, fontSize: 9, color: [1, 0, 0], fill: [1, 1, 0], readOnly: true });
    // The plain number is stored; the page shows it written out.
    expect(field(saved, 'Amount').value).toBe('1234.5');
    expect(drawing(saved, 'Amount')).toContain('($1,234.50)');
    engine.updateFormField(saved, field(saved, 'Amount').ref, { format: { type: 'none' } });
    expect(field(saved, 'Amount').dict.has('AA')).toBe(false);
    expect(drawing(saved, 'Amount')).toContain('(1234.5)');
  });

  it('breaks long answers into lines that fit the box', async () => {
    const doc = await blank();
    engine.createFormFields(doc, 0, [{ kind: 'text', name: 'Notes', multiline: true, rect: rect(50, 600, 120, 60) }]);
    engine.setFormFieldValue(doc, field(doc, 'Notes'), 'one two three four five six seven eight nine ten eleven\nlast');
    const lines = [...drawing(doc, 'Notes').matchAll(/\((.*?)\) Tj/g)].map(m => m[1]);
    expect(lines.length).toBeGreaterThan(2);
    expect(lines.join(' ')).toBe('one two three four five six seven eight nine ten eleven last');
  });

  it('changes the options of a dropdown and forgets an answer that is gone', async () => {
    const doc = await blank();
    engine.createFormFields(doc, 0, [{ kind: 'dropdown', name: 'Fruit', options: ['Apple', 'Fig'], rect: rect(50, 700) }]);
    engine.setChoiceFieldValue(doc, field(doc, 'Fruit'), 'Fig');
    engine.updateFormField(doc, field(doc, 'Fruit').ref, { options: ['Pear', 'Fig'] });
    expect(field(doc, 'Fruit').value).toBe('Fig');
    engine.updateFormField(doc, field(doc, 'Fruit').ref, { options: ['Pear'] });
    expect(field(doc, 'Fruit').value).toBeNull();
  });

  it('stores an option\'s own value when the file pairs it with a label', async () => {
    const doc = await blank();
    engine.createFormFields(doc, 0, [{ kind: 'dropdown', name: 'State', options: ['x'], rect: rect(50, 700) }]);
    field(doc, 'State').dict.set('Opt', new PDFArray([['UP', 'Uttar Pradesh'], ['DL', 'Delhi']].map(p => new PDFArray(p.map(t => new PDFString(t))))));
    engine.setChoiceFieldValue(doc, field(doc, 'State'), 'Delhi');
    expect((field(doc, 'State').dict.get('V') as PDFString).value).toBe('DL');
    expect(field(doc, 'State').value).toBe('Delhi');
  });

  it('keeps the chosen answer when radio buttons are renamed, copied and deleted', async () => {
    const doc = await blank();
    engine.createFormFields(doc, 0, ['Yes', 'No', 'Maybe'].map((choice, i) => ({ kind: 'radio' as const, group: 'Coming', choice, rect: rect(50 + i * 40, 700, 14, 14) })));
    const pick = (label: string) => fields(doc).find(f => f.exportValue === label)!;
    engine.setButtonFieldValue(doc, pick('Maybe'), true);
    engine.updateFormField(doc, pick('Maybe').ref, { choice: 'Not sure yet' });
    expect(fields(doc).map(f => [f.exportValue, f.value])).toEqual([['Yes', false], ['No', false], ['Not sure yet', true]]);
    engine.deleteFormFields(doc, 0, [pick('Yes').ref]);
    expect(fields(doc).map(f => [f.exportValue, f.value])).toEqual([['No', false], ['Not sure yet', true]]);
    const [copy] = engine.duplicateFormFields(doc, 0, [pick('No').ref], 0, -30);
    expect(copy).toMatchObject({ fieldName: 'Coming', exportValue: 'Option 3', value: false });
    const form = (await PDFDocument.load(await engine.saveOptimized(doc))).getForm();
    expect(form.getRadioGroup('Coming').getSelected()).toBe('Not sure yet');
  });

  it('moves, resizes and deletes, leaving nothing behind', async () => {
    const doc = await blank();
    const [a, b] = engine.createFormFields(doc, 0, [{ kind: 'text', name: 'A', rect: rect(50, 700) }, { kind: 'checkbox', name: 'B', rect: rect(50, 600, 14, 14) }]);
    engine.setFieldRect(doc, a.ref, rect(60, 650, 200, 30));
    expect(field(doc, 'A').rect).toMatchObject(rect(60, 650, 200, 30));
    expect(drawing(doc, 'A')).toContain('199.25 29.25 re');
    engine.deleteFormFields(doc, 0, [a.ref, b.ref]);
    const form = (await PDFDocument.load(await engine.saveOptimized(doc))).getForm();
    expect(form.getFields()).toEqual([]);
    expect(doc.pages[0].dict.has('Annots')).toBe(false);
  });

  it('takes Tab through the page from top to bottom, or as told', async () => {
    const doc = await blank();
    const names = () => fields(doc).map(f => f.fieldName);
    engine.createFormFields(doc, 0, [{ kind: 'text', name: 'Third', rect: rect(50, 500) }, { kind: 'text', name: 'First', rect: rect(50, 700) }, { kind: 'text', name: 'Second', rect: rect(200, 702) }]);
    expect(names()).toEqual(['First', 'Second', 'Third']);
    engine.setTabOrder(doc, 0, ['Third', 'First', 'Second'].map(n => field(doc, n).ref));
    expect(fields(await reopen(doc)).map(f => f.fieldName)).toEqual(['Third', 'First', 'Second']);
    engine.sortTabOrder(doc, 0);
    expect(names()).toEqual(['First', 'Second', 'Third']);
  });

  it('undoes back to a page without a form', async () => {
    const doc = await blank();
    const snap = () => captureHistoryEntry(doc, 0, new Uint8Array(), { drawnPaths: [], floatingTexts: [], floatingImages: [], signatures: [] }, '');
    const restore = (e: ReturnType<typeof snap>) => { restoreHistoryResources(doc, e); restoreAnnotSnapshot(doc.pages[0].dict, doc.objects, e.annotSnapshot); };
    const before = snap();
    engine.createFormFields(doc, 0, [{ kind: 'radio', group: 'Q', choice: 'A', rect: rect(50, 700, 14, 14) }, { kind: 'signature', name: 'S', rect: rect(50, 600) }]);
    const one = snap();
    engine.createFormFields(doc, 0, [{ kind: 'radio', group: 'Q', choice: 'B b', rect: rect(90, 700, 14, 14) }]);
    const two = snap();
    restore(one);
    expect(fields(doc).map(f => f.exportValue ?? f.fieldName)).toEqual(['A', 'S']);
    restore(before);
    expect(fields(doc)).toEqual([]);
    expect((await PDFDocument.load(await engine.saveOptimized(doc))).getForm().getFields()).toEqual([]);
    restore(two);
    expect(fields(doc).map(f => f.exportValue ?? f.fieldName)).toEqual(['A', 'B b', 'S']);
  });
});

describe('totals', () => {
  const money = { type: 'number' as const, decimals: 2, separators: 0 as const, currency: '', currencyFirst: true };
  async function bill() {
    const doc = await blank();
    engine.createFormFields(doc, 0, [
      { kind: 'text', name: 'Total', rect: rect(50, 720), format: money, readOnly: true, calculation: { kind: 'sum', fields: ['Net', 'Tax'] } },
      { kind: 'text', name: 'Qty', rect: rect(50, 700) }, { kind: 'text', name: 'Price', rect: rect(50, 680) }, { kind: 'text', name: 'Tax', rect: rect(50, 660) },
      { kind: 'text', name: 'Net', rect: rect(50, 640), format: money, calculation: { kind: 'product', fields: ['Qty', 'Price'] } },
    ]);
    return doc;
  }

  it('works out totals that use other totals, whatever their order', async () => {
    const doc = await bill();
    for (const [n, v] of [['Qty', '3'], ['Price', '1,000.10'], ['Tax', '0.2']]) engine.setFormFieldValue(doc, field(doc, n), v);
    expect(engine.recalculateForm(doc)).toBe(true);
    expect(field(doc, 'Net').value).toBe('3000.3');
    expect(field(doc, 'Total').value).toBe('3000.5');
    expect(drawing(doc, 'Total')).toContain('(3,000.50)');
    expect(engine.recalculateForm(doc)).toBe(false);
  });

  it('writes them the way Acrobat reads them, and follows a renamed field', async () => {
    const doc = await bill();
    engine.recalculateForm(doc);
    engine.updateFormField(doc, field(doc, 'Tax').ref, { name: 'Sales "tax"' });
    const saved = await reopen(doc);
    expect(settings(saved, 'Total').calculation).toEqual({ kind: 'sum', fields: ['Net', 'Sales "tax"'] });
    const acro = resolveRef(saved.catalog.get('AcroForm')!, saved.objects) as PDFDict;
    const order = (resolveRef(acro.get('CO')!, saved.objects) as PDFArray).items.map(r => (r as PDFRef).toKey());
    expect(order).toEqual([field(saved, 'Net').ref.toKey(), field(saved, 'Total').ref.toKey()]);
  });

  it('waits for every number before multiplying, and remembers a total with nothing chosen yet', async () => {
    const doc = await bill();
    engine.setFormFieldValue(doc, field(doc, 'Price'), '1000');
    engine.recalculateForm(doc);
    expect(field(doc, 'Net').value ?? '').toBe('');
    engine.updateFormField(doc, field(doc, 'Net').ref, { calculation: { kind: 'max', fields: [] } });
    expect(settings(doc, 'Net').calculation).toEqual({ kind: 'max', fields: [] });
    engine.updateFormField(doc, field(doc, 'Net').ref, { calculation: null });
    expect(settings(doc, 'Net').calculation).toBeNull();
  });

  it('does not hang on a field that adds up itself', async () => {
    const doc = await blank();
    engine.createFormFields(doc, 0, [{ kind: 'text', name: 'A', rect: rect(50, 700), calculation: { kind: 'sum', fields: ['B', 'A'] } }, { kind: 'text', name: 'B', rect: rect(50, 600), calculation: { kind: 'sum', fields: ['A'] } }]);
    engine.setFormFieldValue(doc, field(doc, 'A'), '2');
    engine.recalculateForm(doc);
    expect(fields(doc)).toHaveLength(2);
  });
});

describe('dates and numbers', () => {
  it('reads and writes dates', () => {
    expect(engine.parseDate('31/12/2026', 'dd/mm/yyyy')).toBe('2026-12-31');
    expect(engine.parseDate('31/02/2026', 'dd/mm/yyyy')).toBeNull();
    expect(engine.parseDate('5 Mar 2026', 'd mmm yyyy')).toBe('2026-03-05');
    expect(engine.formatDate('2026-03-05', 'mmm d, yyyy')).toBe('Mar 5, 2026');
    expect(engine.formatDate('2026-03-05', 'dd.mm.yyyy')).toBe('05.03.2026');
  });
  it('reads numbers however they are grouped', () => {
    expect(engine.parseNumber('₹ 12,34,567.80')).toBe(1234567.8);
    expect(engine.parseNumber('1.234,5', 2)).toBe(1234.5);
    expect(engine.parseNumber('(12)')).toBe(-12);
    expect(engine.parseNumber('12 apples 3')).toBeNull();
    expect(engine.displayValue('-1234.5', { type: 'number', decimals: 1, separators: 2, currency: ' €', currencyFirst: false })).toBe('-1.234,5 €');
  });
});

describe('answers as files', () => {
  async function filled() {
    const doc = await blank();
    engine.createFormFields(doc, 0, [
      { kind: 'text', name: 'Name', rect: rect(50, 700) }, { kind: 'text', name: 'Notes', multiline: true, rect: rect(50, 600, 200, 60) },
      { kind: 'checkbox', name: 'Agree', rect: rect(50, 560, 14, 14) },
      { kind: 'radio', group: 'Size', choice: 'S', rect: rect(50, 520, 14, 14) }, { kind: 'radio', group: 'Size', choice: 'Very big', rect: rect(90, 520, 14, 14) },
      { kind: 'dropdown', name: 'Land', options: ['India', 'Nepal'], rect: rect(50, 480) },
    ]);
    return doc;
  }
  const answers = { Name: 'Asha "A" <b> & Søn, नाम', Notes: 'line 1\nline 2', Agree: 'Yes', Size: 'Very big', Land: 'Nepal' };

  it.each([['XFDF', engine.toXfdf], ['CSV', engine.toCsv]] as const)('goes out to %s and back in unchanged', async (_, write) => {
    const doc = await filled();
    expect(engine.applyFormData(doc, answers)).toEqual({ filled: 5, unknown: [] });
    expect(engine.readFormData(doc)).toEqual(answers);
    const file = write(engine.readFormData(doc));
    const other = await filled();
    engine.applyFormData(other, engine.parseFormFile(file));
    expect(engine.readFormData(await reopen(other))).toEqual(answers);
  });

  it('nests groups of fields in XFDF, and reads Acrobat\'s files', () => {
    expect(engine.toXfdf({ 'home.city': 'Pune', 'home.pin': '411001' })).toMatch(/<field name="home">\s*<field name="city"><value>Pune<\/value>/);
    expect(engine.fromXfdf('<?xml version="1.0"?><xfdf xmlns="http://ns.adobe.com/xfdf/"><f href="a.pdf"/><fields><field name="home"><field name="city"><value>Pune &#38; co</value></field><field name="x"/></field></fields></xfdf>'))
      .toEqual({ 'home.city': 'Pune & co' });
  });

  it('reports names it does not know, and stops spreadsheets running answers as formulas', async () => {
    const doc = await filled();
    expect(engine.applyFormData(doc, { Name: 'x', Other: 'y' })).toEqual({ filled: 1, unknown: ['Other'] });
    const csv = engine.toCsv({ Name: '=1+1', Phone: '+91 98', Less: '-5' });
    expect(csv).toContain("'=1+1");
    expect(engine.fromCsv(csv)).toEqual({ Name: '=1+1', Phone: '+91 98', Less: '-5' });
    expect(engine.fromCsv('a;b\r\n1;"x;y"\r\n')).toEqual({ a: '1', b: 'x;y' });
  });

  it('clears every answer', async () => {
    const doc = await filled();
    engine.applyFormData(doc, answers);
    engine.clearForm(doc);
    expect(engine.readFormData(doc)).toEqual({ Name: '', Notes: '', Agree: 'Off', Size: 'Off', Land: '' });
    expect(fields(doc).filter(f => f.fieldType === 'Btn').every(f => f.dict.getName('AS') === 'Off')).toBe(true);
  });
});

describe('forms from other programs', () => {
  it('reads types and settings from fields further up, once each', async () => {
    const doc = await blank();
    engine.createFormFields(doc, 0, [{ kind: 'text', name: 'city', rect: rect(50, 700) }]);
    // address > city, with the type, flags and length on "address"
    const child = field(doc, 'city');
    const parentRef = new PDFRef(900, 0);
    doc.objects.set(parentRef.toKey(), new PDFDict([['T', new PDFString('address')], ['FT', new PDFName('Tx')], ['Ff', new PDFNumber(2)], ['MaxLen', new PDFNumber(5)], ['Kids', new PDFArray([child.ref])]]));
    child.dict.set('Parent', parentRef);
    for (const key of ['FT', 'Ff']) child.dict.delete(key);
    (resolveRef(doc.catalog.get('AcroForm')!, doc.objects) as PDFDict).set('Fields', new PDFArray([parentRef]));
    expect(fields(doc)).toHaveLength(1);
    expect(fields(doc)[0]).toMatchObject({ fieldName: 'address.city', fieldType: 'Tx', required: true, maxLength: 5 });
  });

  it('shows one answer everywhere the same field appears', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([600, 800]);
    const name = pdf.getForm().createTextField('name');
    name.addToPage(page, { x: 50, y: 700, width: 100, height: 20 });
    name.addToPage(page, { x: 50, y: 600, width: 200, height: 20 });
    const doc = await engine.parsePDF(await pdf.save());
    engine.setFormFieldValue(doc, fields(doc)[0], 'Asha');
    expect(fields(doc).map(f => f.value)).toEqual(['Asha', 'Asha']);
    for (const f of fields(doc)) {
      const ap = resolveRef(f.dict.get('AP')!, doc.objects) as PDFDict;
      expect(new TextDecoder().decode((resolveRef(ap.get('N')!, doc.objects) as PDFStream).getBytes())).toContain('(Asha)');
    }
  });
});
