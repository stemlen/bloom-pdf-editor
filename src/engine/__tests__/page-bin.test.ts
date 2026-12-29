import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deletePage, insertBlankPage, restorePage, takeDeletedPages, withDeletedPages } from '../writer/page-operations';
import { getPageContentBytes, parsePDF } from '../parser/parser';
import { saveOptimized } from '../writer/save-pipeline';
import { PDFArray, PDFDict, PDFRef, type PDFDocumentData } from '../types';
import { addToBin, shiftBin, takeFromBin } from '@/lib/pageBin';

const open = (name: string) => parsePDF(new Uint8Array(readFileSync(join(__dirname, '../../../tests/fixtures', name))));
const content = (doc: PDFDocumentData, i: number) => new TextDecoder('latin1').decode(getPageContentBytes(doc.pages[i], doc.objects));

describe('page recycle bin', () => {
  it('puts pages back where they were, whatever order they left and return in', () => {
    // Every way to delete three of five pages and put them back.
    const orders = (n: number[]): number[][] => (n.length < 2 ? [n] : n.flatMap((x, i) => orders(n.filter((_, j) => j !== i)).map(r => [x, ...r])));
    for (const gone of orders([1, 2, 3])) for (const back of orders([1, 2, 3])) {
      const pages = [0, 1, 2, 3, 4];
      let bin: { id: string; slot: number }[] = [];
      for (const p of gone) {
        const slot = pages.indexOf(p);
        pages.splice(slot, 1);
        bin = addToBin(bin, { id: String(p), slot });
      }
      for (const p of back) {
        pages.splice(bin.find(b => b.id === String(p))!.slot, 0, p);
        bin = takeFromBin(bin, String(p));
      }
      expect(pages, `${gone} then ${back}`).toEqual([0, 1, 2, 3, 4]);
      expect(bin).toEqual([]);
    }
  });

  it('follows pages that are added, moved and deleted', () => {
    const bin = [{ id: 'a', slot: 2 }];
    expect(shiftBin(bin, { kind: 'insert', index: 0, count: 3 })[0].slot).toBe(5);
    expect(shiftBin(bin, { kind: 'insert', index: 4, count: 3 })[0].slot).toBe(2);
    expect(shiftBin(bin, { kind: 'move', from: 0, to: 4 })[0].slot).toBe(1);
    expect(shiftBin(bin, { kind: 'delete', index: 0 })[0].slot).toBe(1);
  });

  it('brings a page back unchanged after the document was saved and opened again', async () => {
    const doc = await open('sample.pdf');
    const before = [0, 1, 2].map(i => content(doc, i));
    const { mediaBox } = doc.pages[1];
    const { ref } = doc.pages[1];
    deletePage(doc, 1);
    const copy = await parsePDF(await saveOptimized(withDeletedPages(doc, [ref])));
    expect(copy.pages).toHaveLength(2);
    const [kept] = takeDeletedPages(copy);
    expect(takeDeletedPages(copy)).toEqual([]);
    restorePage(copy, kept, 1);
    const again = await parsePDF(await saveOptimized(copy));
    expect([0, 1, 2].map(i => content(again, i))).toEqual(before);
    expect(again.pages[1].mediaBox).toEqual(mediaBox);
    expect(() => restorePage(copy, kept, 0)).toThrow();
  });

  it('keeps the fields of a form page working', async () => {
    const doc = await open('form.pdf');
    insertBlankPage(doc, 1);
    const { ref, dict } = doc.pages[0];
    const widgets = (dict.get('Annots') instanceof PDFRef ? doc.objects.get((dict.get('Annots') as PDFRef).toKey()) : dict.get('Annots')) as PDFArray;
    deletePage(doc, 0);
    restorePage(doc, ref, 0);
    const fields = (doc.objects.get(doc.catalog.getRef('AcroForm')?.toKey() ?? '') ?? doc.catalog.get('AcroForm')) as PDFDict;
    const listed = (fields.get('Fields') as PDFArray).items.map(f => (f as PDFRef).toKey());
    /** The field at the top of the one a box on the page belongs to. */
    const top = (key: string): string => {
      const parent = (doc.objects.get(key) as PDFDict).get('Parent');
      return parent instanceof PDFRef ? top(parent.toKey()) : key;
    };
    expect(widgets.items.length).toBeGreaterThan(0);
    for (const w of widgets.items) expect(listed).toContain(top((w as PDFRef).toKey()));
    // Also after the copy the browser keeps was opened again.
    deletePage(doc, 0);
    const copy = await parsePDF(await saveOptimized(withDeletedPages(doc, [ref])));
    restorePage(copy, takeDeletedPages(copy)[0], 0);
    const again = await parsePDF(await saveOptimized(copy));
    const form = again.objects.get(again.catalog.getRef('AcroForm')?.toKey() ?? '') ?? again.catalog.get('AcroForm');
    expect(((form as PDFDict).get('Fields') as PDFArray).items).toHaveLength(listed.length);
  });

  it('leaves deleted pages out of the file people download', async () => {
    for (const name of ['sample.pdf', 'form.pdf']) {
      const doc = await open(name);
      if (doc.pages.length < 2) insertBlankPage(doc, 1);
      const { ref, contentRefs } = doc.pages[0];
      deletePage(doc, 0);
      const file = await parsePDF(await saveOptimized(doc));
      expect(file.objects.has(ref.toKey()), `${name}: page`).toBe(false);
      for (const c of contentRefs) expect(file.objects.has(c.toKey()), `${name}: content`).toBe(false);
    }
  });
});
