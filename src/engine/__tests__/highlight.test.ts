import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as engine from '../index';
import { PDFArray, PDFDict, PDFNumber, PDFStream } from '../types';

async function open() {
  const doc = await engine.parsePDF(new Uint8Array(readFileSync(join(__dirname, 'fixtures/editor/b-mixed-5pages.pdf'))));
  const page = doc.pages[0];
  const { lines } = engine.buildDocumentFlow(engine.interpretPage(engine.getPageContentBytes(page, doc.objects), page, doc.objects).textRuns);
  return { doc, page, lines };
}

describe('highlighter', () => {
  it('is see-through ink in the saved mark itself', async () => {
    const { doc, page, lines } = await open();
    const ref = engine.addHighlightFromLineSelection(doc, 0, lines[2], 0, 10, [1, 1, 0])!;
    const mark = doc.objects.get(ref.toKey()) as PDFDict;
    const ap = engine.resolveRef((engine.resolveRef(mark.get('AP')!, doc.objects) as PDFDict).get('N')!, doc.objects) as PDFStream;
    const state = ((ap.dict.get('Resources') as PDFDict).get('ExtGState') as PDFDict).get('GS0') as PDFDict;
    expect((state.get('ca') as PDFNumber).value).toBeCloseTo(0.4);
    expect(state.getName('BM')).toBe('Multiply');
    expect(new TextDecoder().decode(ap.getBytes())).toMatch(/^\/GS0 gs/);
    expect((page.dict.get('Annots') as PDFArray).length).toBeGreaterThan(0);
  });

  it('marks whole words when drawn along a line', async () => {
    const { lines } = await open();
    const line = lines.find(l => l.text.split(' ').length > 5)!;
    const words = line.text.split(' ');
    const from = words[0].length + 1;
    const to = from + words[1].length + 1 + words[2].length;
    const x = (i: number) => engine.lineXFromCaretIndex(line, i);
    const y = line.baseline + 3;
    // From inside the second word to inside the third, a little shaky.
    const quads = engine.strokeToTextQuads([{ x: x(from + 1) + 0.5, y }, { x: x(from + 3), y: y + 2 }, { x: x(to - 1), y: y - 1 }], lines)!;
    expect(quads).toHaveLength(8);
    expect(quads[0]).toBeCloseTo(x(from), 1);
    expect(quads[2]).toBeCloseTo(x(to), 1);
  });

  it('marks everything between two lines, whichever way it is drawn', async () => {
    const { lines } = await open();
    const i = lines.findIndex((l, n) => n + 2 < lines.length && Math.abs(l.x - lines[n + 2].x) < 1 && lines[n + 2].width > 100 && l.width > 100 && Math.abs(l.x - lines[n + 1].x) < 1);
    const [a, b] = [{ x: lines[i].x + 60, y: lines[i].baseline + 3 }, { x: lines[i + 2].x + 60, y: lines[i + 2].baseline + 3 }];
    const down = engine.strokeToTextQuads([a, b], lines)!;
    expect(down).toHaveLength(24);
    expect(engine.strokeToTextQuads([b, a], lines)).toEqual(down);
  });

  it('stays a stroke away from text', async () => {
    const { lines } = await open();
    expect(engine.strokeToTextQuads([{ x: 20, y: 8 }, { x: 300, y: 8 }], lines)).toBeNull();
  });
});
