/** Legal but unusual ways to write a PDF, each found in a real file. */
import { describe, expect, it } from 'vitest';
import * as engine from '../index';

const enc = new TextEncoder();
function pdf(objects: string[]): Uint8Array {
  let out = '%PDF-1.4\n';
  const at = objects.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return p; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map(p => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return enc.encode(out);
}
const stream = (s: string) => `<</Length ${s.length}>>stream\n${s}\nendstream`;
async function runs(objects: string[]) {
  const doc = await engine.parsePDF(pdf(['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', ...objects]));
  const page = doc.pages[0];
  return engine.interpretPage(engine.getPageContentBytes(page, doc.objects), page, doc.objects).textRuns;
}
const page = (font: string, contents = '4 0 R') => `<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Resources<</Font<</F1 ${font}>>>>/Contents ${contents}>>`;

describe('unusual files', () => {
  it('shows a page whose list of streams is an object of its own', async () => {
    const found = await runs([
      page('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'), '[5 0 R 6 0 R]',
      stream('BT /F1 12 Tf 60 700 Td (First half) Tj ET'), stream('BT /F1 12 Tf 60 600 Td (second half) Tj ET'),
    ]);
    expect(found.map(r => r.text)).toEqual(['First half', 'second half']);
  });

  it('finds letter widths in lists that are objects of their own', async () => {
    const [run] = await runs([
      page('5 0 R'), stream('BT /F1 10 Tf 60 700 Td <00410042> Tj ET'),
      '<</Type/Font/Subtype/Type0/BaseFont/Odd/Encoding/Identity-H/DescendantFonts 6 0 R>>', '[7 0 R]',
      '<</Type/Font/Subtype/CIDFontType2/BaseFont/Odd/DW 1000/W[65 8 0 R]>>', '[600 600]',
    ]);
    expect(run.glyphs[1].tRm.e - run.glyphs[0].tRm.e).toBeCloseTo(6, 3);
  });

  it('measures Type 3 letters in the units of their font, and reads names like "a65"', async () => {
    const [run] = await runs([
      page('5 0 R'), stream('BT /F1 10 Tf 60 700 Td (AB) Tj ET'),
      '<</Type/Font/Subtype/Type3/FontMatrix[0.01 0 0 0.01 0 0]/FontBBox[0 0 60 60]/FirstChar 65/LastChar 66/Widths[50 70]/CharProcs<</a65 6 0 R/a66 6 0 R>>/Encoding<</Differences[65/a65/a66]>>>>',
      stream('50 0 0 0 50 50 d1 0 0 50 50 re f'),
    ]);
    expect(run.text).toBe('AB');
    expect(run.glyphs[1].tRm.e - run.glyphs[0].tRm.e).toBeCloseTo(5, 3);
  });

  it('keeps lines apart that are written large on a page made small', async () => {
    const found = await runs([
      page('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'),
      stream('0.05 0 0 0.05 0 0 cm BT /F1 360 Tf 1200 14000 Td (Title of it) Tj ET BT /F1 320 Tf 1300 13400 Td (Line below) Tj ET'),
    ]);
    expect(engine.buildDocumentFlow(found).lines.map(l => l.text)).toEqual(['Title of it', 'Line below']);
  });
});
