import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import * as engine from '../index';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, PDFStream, type PDFDocumentData } from '../types';

const sans = new Uint8Array(readFileSync('public/fonts/sans.ttf'));
beforeAll(() => {
  for (const key of ['sans', 'sans-bold', 'serif', 'serif-bold']) engine.registerFallbackFace(key, new Uint8Array(readFileSync(`public/fonts/${key}.ttf`)));
});

const open = (bytes?: Uint8Array) => engine.parsePDF(bytes ?? new Uint8Array(readFileSync(join(__dirname, 'fixtures/editor/a-simple-1page.pdf'))));
const text = (doc: PDFDocumentData) => {
  const page = doc.pages[0];
  return engine.buildDocumentFlow(engine.interpretPage(engine.getPageContentBytes(page, doc.objects), page, doc.objects).textRuns).lines.map(l => l.text).join('\n');
};
const replace = async (doc: PDFDocumentData, find: string, by: string) => {
  const page = doc.pages[0];
  const r = engine.findAndReplace(engine.getPageContentBytes(page, doc.objects), page, doc.objects, find, by);
  await engine.updatePageContent(page.contentRefs, r.newContentBytes, doc.objects);
  return r;
};
const wordIn = (t: string) => t.match(/[a-z]{5,}/)![0];
const fontFiles = (doc: PDFDocumentData) => [...doc.objects.values()].filter((o): o is PDFDict => o instanceof PDFDict && o.has('FontFile2'))
  .map(o => engine.resolveRef(o.get('FontFile2')!, doc.objects) as PDFStream);

describe('replace with letters the PDF has no font for', () => {
  it('borrows them, everywhere the word is, and saves only those letters', async () => {
    const doc = await open();
    const word = wordIn(text(doc));
    const times = text(doc).toLowerCase().split(word).length - 1;
    const r = await replace(doc, word, 'Ωμέγα');
    expect(r.missingCharCodes).toEqual([]);
    expect(text(doc).split('Ωμέγα').length - 1).toBe(times);

    const saved = await engine.saveOptimized(doc);
    const again = await open(saved);
    expect(text(again).split('Ωμέγα').length - 1).toBe(times);
    const files = fontFiles(again);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) expect(f.rawBytes.length).toBeLessThan(sans.length / 8);
    // The open document still has the whole font to type with.
    expect(fontFiles(doc).some(f => f.getBytes().length > sans.length / 2)).toBe(true);

    // A cut-down font isn't used for new letters later.
    await replace(again, 'Ωμέγα', 'Жук');
    expect(text(again)).toContain('Жук');
    expect(text(await open(await engine.saveOptimized(again)))).toContain('Жук');
  });

  it('keeps standard fonts it adds as objects of their own', async () => {
    const doc = await open();
    const page = doc.pages[0];
    engine.ensureFallbackFont(page, doc.objects, { bold: true, italic: false });
    const fonts = engine.resolveRef(page.resources.get('Font')!, doc.objects) as PDFDict;
    expect(fonts.get('HelvAugBold')).toBeInstanceOf(PDFRef);
  });
});

describe('saving', () => {
  it('writes every font as an object of its own, the same one once', async () => {
    const doc = await open();
    const page = doc.pages[0];
    const font = () => new PDFDict([['Type', new PDFName('Font')], ['Subtype', new PDFName('Type1')], ['BaseFont', new PDFName('Courier')]]);
    const fonts = engine.resolveRef(page.resources.get('Font')!, doc.objects) as PDFDict;
    fonts.set('X1', font());
    fonts.set('X2', font());
    const again = await open(await engine.saveOptimized(doc));
    const saved = engine.resolveRef(again.pages[0].resources.get('Font')!, again.objects) as PDFDict;
    expect(saved.get('X1')).toBeInstanceOf(PDFRef);
    expect(saved.get('X2')).toEqual(saved.get('X1'));
    expect(fonts.get('X1')).toBeInstanceOf(PDFDict); // the open document is left as it was
  });
});

describe('colour and weight', () => {
  it('change the chosen words only', async () => {
    const doc = await open();
    const page = doc.pages[0];
    const bytes = engine.getPageContentBytes(page, doc.objects);
    const runs = (b: Uint8Array) => engine.interpretPage(b, page, doc.objects).textRuns;
    const { lines } = engine.buildDocumentFlow(runs(bytes));
    const line = lines.find(l => l.text.split(' ').length > 4)!;
    const start = line.text.indexOf(' ') + 1;
    const end = line.text.indexOf(' ', start);
    const { newContentBytes } = engine.applyStyleToSelection(bytes, page, doc.objects, line, start, end, { color: [1, 0, 0], bold: true });
    const after = runs(newContentBytes);
    const red = after.filter(r => r.fillColor.join() === '1,0,0');
    expect(red.map(r => r.text).join('').trim()).toBe(line.text.slice(start, end));
    const { fonts } = engine.interpretPage(newContentBytes, page, doc.objects);
    expect(red.map(r => fonts.get(r.fontName)?.baseFont)).toEqual(red.map(() => expect.stringMatching(/Bold/)));
    expect(after.map(r => r.text).join('').replace(/\s/g, '')).toBe(runs(bytes).map(r => r.text).join('').replace(/\s/g, ''));
  });

  it('write a ligature letter by letter when the bold cut has none', async () => {
    const doc = await open();
    const page = doc.pages[0];
    const font = new PDFDict([['Type', new PDFName('Font')], ['Subtype', new PDFName('Type1')], ['BaseFont', new PDFName('Times-Roman')],
      ['Encoding', new PDFDict([['Differences', new PDFArray([new PDFNumber(2), new PDFName('ffi')])]])]]);
    (engine.resolveRef(page.resources.get('Font')!, doc.objects) as PDFDict).set('Lig', font);
    const bytes = new TextEncoder().encode('BT /Lig 12 Tf 1 0 0 1 72 700 Tm <6469026375 6c74> Tj ET');
    const lines = (b: Uint8Array) => engine.buildDocumentFlow(engine.interpretPage(b, page, doc.objects).textRuns).lines;
    const line = lines(bytes)[0];
    expect(line.text).toBe('difficult');
    const { newContentBytes } = engine.applyStyleToSelection(bytes, page, doc.objects, line, 0, line.text.length, { bold: true });
    expect(lines(newContentBytes)[0].text).toBe('difficult');
    expect(lines(newContentBytes)[0].runs.every(r => r.fontName !== 'Lig')).toBe(true);
  });
});
