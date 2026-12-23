import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getPageContentBytes, interpretPage, parsePDF } from '../index';

async function certificate() {
  const doc = await parsePDF(new Uint8Array(readFileSync('tests/fixtures/scaled-certificate.pdf')));
  const page = doc.pages[0];
  return interpretPage(getPageContentBytes(page, doc.objects), page, doc.objects);
}

describe('a page drawn in scaled units', () => {
  it('reports line widths in page units', async () => {
    const { displayList } = await certificate();
    const frame = displayList.find((i) => i.type === 'path' && i.paintType === 'stroke');
    expect(frame?.type).toBe('path');
    if (frame?.type !== 'path') return;
    // The frame is 22 units wide in a drawing scaled by 0.24 × 3.125.
    expect(frame.lineWidth).toBeCloseTo(16.5, 1);
  });

  it('gives every character of a composite font its own width', async () => {
    const { textRuns } = await certificate();
    const run = textRuns.find((r) => r.text.includes('14 February'))!;
    for (const g of run.glyphs) expect(g.width, g.unicode).toBeGreaterThan(1);
    const four = run.glyphs.findIndex((g) => g.unicode === '4');
    expect(run.glyphs[four].width).toBeCloseTo(run.glyphs[four - 1].width, 3);
  });
});
