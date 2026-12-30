import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as hb from 'harfbuzzjs';
import { beforeAll, expect, it } from 'vitest';
import * as engine from '../index';
import { setShaper } from '../fonts/shaper';

beforeAll(() => {
  engine.registerFallbackFace('devanagari', new Uint8Array(readFileSync('public/fonts/devanagari.ttf')));
  engine.registerFallbackFace('sans', new Uint8Array(readFileSync('public/fonts/sans.ttf')));
  setShaper(hb);
});

it('Hindi written in the bundled font is Hindi for readers that go by the letters alone', async () => {
  const doc = await engine.parsePDF(new Uint8Array(readFileSync(join(__dirname, 'fixtures/editor/a-simple-1page.pdf'))));
  const page = doc.pages[0];
  const bytes = () => engine.getPageContentBytes(page, doc.objects);
  const line = engine.buildDocumentFlow(engine.interpretPage(bytes(), page, doc.objects).textRuns).lines[2];
  const words = 'हिंदुस्तान सिंह नहीं में हैं बच्चों वर्ष धर्म मूर्ति गर्मी चिंता शिक्षा विद्यालय क्षेत्र ज्ञान राष्ट्र हिन्दी';
  const r = engine.rebuildLineEdit(bytes(), page, doc.objects, line, words)!;
  await engine.updatePageContent(page.contentRefs, r.bytes, doc.objects);

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const saved = await pdfjs.getDocument({ data: await engine.saveOptimized(doc), verbosity: 0 }).promise;
  const text = (await (await saved.getPage(1)).getTextContent()).items.map(i => ('str' in i ? i.str : '')).join('');
  // Nothing but Hindi and plain letters: no stray signs in place of a joined shape.
  expect(text.replace(/[\u0900-\u097f\u0020-\u007e\u2010-\u2022\s]/g, '')).toBe('');
});
