import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as engine from '../index';
import { applyRedactions, listRedactionMarks, markRedaction, type Rect } from '../editor/redaction';
import { decodeImage } from '../render/image-decoder';
import { PDFDict, PDFStream, type PDFDocumentData } from '../types';
import { uprightPage } from '../writer/upright-page';

const FONT = '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>';
/** One page with the given content; `extra` objects are numbered from 5. */
function pdf(content: string, resources = '', page = '', extra: string[] = [], catalog = ''): Uint8Array {
  const objs = [`<</Type/Catalog/Pages 2 0 R${catalog}>>`, '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 300]/Contents 4 0 R/Resources<<${FONT}${resources}>>${page}>>`,
    `<</Length ${content.length}>>\nstream\n${content}\nendstream`, ...extra];
  let out = '%PDF-1.7\n';
  const at = objs.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return p; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return Uint8Array.from(out, (c) => c.charCodeAt(0));
}
const runs = (doc: PDFDocumentData) =>
  engine.interpretPage(engine.getPageContentBytes(doc.pages[0], doc.objects), doc.pages[0], doc.objects).textRuns;
const glyphs = (doc: PDFDocumentData) => runs(doc).flatMap((r) => r.glyphs).filter((g) => g.seq !== undefined && g.unicode.trim());
async function redact(bytes: Uint8Array, ...rects: Rect[]) {
  const doc = await engine.parsePDF(bytes);
  for (const { x, y, width: w, height: h } of rects) markRedaction(doc, 0, [x, y + h, x + w, y + h, x, y, x + w, y]);
  const result = await applyRedactions(doc, 0);
  const saved = await engine.saveOptimized(doc);
  return { doc: await engine.parsePDF(saved), saved, result };
}
/** Everything readable in the file, streams unpacked. */
const dump = (doc: PDFDocumentData) => [...doc.objects.values()].map((o) => (o instanceof PDFStream
  ? o.dict.toString() + new TextDecoder('latin1').decode(o.getBytes()) : String(o))).join('\n');

describe('redaction takes out exactly what is covered', () => {
  it.each([
    ['Tj', 'BT /F1 12 Tf 2 Tc 3 Tw 50 200 Td (Pay 9876 now please) Tj 0 -40 Td (Next line) Tj ET'],
    ['TJ', 'BT /F1 12 Tf 50 200 Td [(Pa) 40 (y 98) -20 (76 now) -300 ( please)] TJ 0 -40 Td (Next line) Tj ET'],
    ['quotes', 'BT /F1 12 Tf 14 TL 50 214 Td 3 2 (Pay 9876 now please) " 26 TL (Next line) \' ET'],
    ['scaled', 'q 2 0 0 2 0 0 cm BT /F1 6 Tf 80 Tz 25 100 Td (Pay 9876 now please) Tj 0 -20 Td (Next line) Tj ET Q'],
  ])('part of a line, shown with %s: the other letters do not move', async (_, content) => {
    const bytes = pdf(content);
    const before = glyphs(await engine.parsePDF(bytes));
    const digits = before.filter((g) => /\d/.test(g.unicode));
    const x = digits[0].x;
    const last = digits[digits.length - 1];
    const { doc } = await redact(bytes, { x, y: digits[0].y - 2, width: last.x + last.width - x, height: 12 });
    const key = (g: (typeof before)[number]) => `${g.unicode} ${g.x.toFixed(1)} ${g.y.toFixed(1)}`;
    expect(glyphs(doc).map(key)).toEqual(before.filter((g) => !/\d/.test(g.unicode)).map(key));
    expect(glyphs(doc).map((g) => g.unicode).join('')).toBe('PaynowpleaseNextline');
  });

  it('text inside nested forms, without touching other uses of the form', async () => {
    const inner = 'BT /F1 12 Tf 0 0 Td (Secret kept) Tj ET';
    const outer = 'q 1 0 0 1 10 10 cm /In Do Q';
    const bytes = pdf('q 1 0 0 1 50 200 cm /Out Do Q q 1 0 0 1 50 100 cm /Out Do Q', '/XObject<</Out 5 0 R>>', '', [
      `<</Type/XObject/Subtype/Form/BBox[0 0 300 60]/Resources<</XObject<</In 6 0 R>>>>/Length ${outer.length}>>\nstream\n${outer}\nendstream`,
      `<</Type/XObject/Subtype/Form/BBox[-5 -5 300 60]/Resources<<${FONT}>>/Length ${inner.length}>>\nstream\n${inner}\nendstream`,
    ]);
    const box = { x: 55, y: 206, width: 40, height: 14 };
    expect(dump((await redact(bytes, box)).doc).match(/Secret/g)).toHaveLength(1);
    const all = dump((await redact(bytes, box, { ...box, y: 106 })).doc);
    expect(all).not.toContain('Secret');
    expect(all.toLowerCase()).toContain('6b657074'); // "kept"
  });

  it('spelled-out copies of the text, form fields and their values', async () => {
    const bytes = pdf('/Span<</ActualText(Secret)>>BDC BT /F1 12 Tf 50 200 Td (Secret) Tj ET EMC', '', '/Annots[5 0 R 6 0 R]', [
      '<</Type/Annot/Subtype/Widget/FT/Tx/T(name)/V(Hidden value)/Rect[50 100 150 120]>>',
      '<</Type/Annot/Subtype/Widget/FT/Tx/T(other)/V(Stays)/Rect[50 50 150 70]>>',
    ], '/AcroForm<</Fields[5 0 R 6 0 R]>>');
    const { doc } = await redact(bytes, { x: 40, y: 190, width: 100, height: 25 }, { x: 40, y: 95, width: 120, height: 30 });
    const text = dump(doc);
    expect(text).not.toMatch(/Secret|536563726574|Hidden value/i);
    expect(text).toContain('Stays');
    expect(listRedactionMarks(doc)).toEqual([]);
  });

  it('pixels of a picture, leaving the rest of it as it was', async () => {
    const bytes = new Uint8Array(readFileSync(path.join(process.cwd(), 'tests/fixtures/images.pdf')));
    // The left half of the first image (20,528 – 130,600).
    const { doc } = await redact(bytes, { x: 10, y: 520, width: 65, height: 100 });
    const page = doc.pages[0];
    const xobjects = engine.resolveRef(page.resources.get('XObject')!, doc.objects) as PDFDict;
    const image = (await decodeImage(engine.resolveRef(xobjects.get('Redacted1')!, doc.objects) as PDFStream, doc.objects))!;
    const source = await engine.parsePDF(bytes);
    const all = engine.resolveRef(source.pages[0].resources.get('XObject')!, source.objects) as PDFDict;
    const original = (await decodeImage(engine.resolveRef(all.get('I0')!, source.objects) as PDFStream, source.objects))!;
    for (let y = 0; y < 121; y += 7) {
      const at = (x: number) => (y * 183 + x) * 4;
      expect([...image.data.slice(at(0), at(90))].every((v, i) => (i % 4 === 3 ? v === 255 : v === 0))).toBe(true);
      expect(image.data.slice(at(95), at(183))).toEqual(original.data.slice(at(95), at(183)));
    }
  });
});

describe('uprightPage', () => {
  it.each([90, 180, 270])('a page turned by %i° looks the same with /Rotate 0', async (rotate) => {
    const doc = await engine.parsePDF(pdf('BT /F1 12 Tf 50 200 Td (Turned) Tj ET', '', `/Rotate ${rotate}/Annots[<</Type/Annot/Subtype/Link/Rect[50 198 90 212]>>]`));
    const where = () => { const [g] = glyphs(doc); return { x: g.x, y: g.y, up: [g.tRm.c, g.tRm.d] }; };
    const b = where();
    await uprightPage(doc, 0);
    const a = where();
    const page = doc.pages[0];
    const expected = rotate === 90 ? { x: b.y, y: 400 - b.x } : rotate === 180 ? { x: 400 - b.x, y: 300 - b.y } : { x: 300 - b.y, y: b.x };
    expect(page.rotate).toBe(0);
    expect([page.mediaBox.width, page.mediaBox.height]).toEqual(rotate === 180 ? [400, 300] : [300, 400]);
    expect(a.x).toBeCloseTo(expected.x, 2);
    expect(a.y).toBeCloseTo(expected.y, 2);
    expect(await uprightPage(doc, 0)).toBeNull();
  });
});
