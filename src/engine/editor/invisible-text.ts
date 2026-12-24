/**
 * Invisible text layer — insert OCR words as Tr 3 (invisible) text for search/select.
 */

import {
  PDFDict,
  PDFName,
  PDFString,
  type PDFDocumentData,
} from '../types';
import { getPageContentBytes } from '../parser/parser';
import { updatePageContent, concatBytes, isolateGraphicsState } from './stream-compiler';
import { serializeToString } from './stream-compiler';
import { embedOnPage, encodeWinAnsi, fontDictOf, measureTextBoxString, pageResources, textBoxRuns, utf16Hex } from './text-box';

export interface InvisibleWord {
  text: string;
  bbox: { x: number; y: number; width: number; height: number };
  confidence?: number;
}

function ensureHelv(page: PDFDocumentData['pages'][0], objects: PDFDocumentData['objects']): void {
  const resources = pageResources(page, objects);
  let fontDict = fontDictOf(resources, objects);
  if (!fontDict) {
    fontDict = new PDFDict();
    resources.set('Font', fontDict);
  }
  if (!fontDict.has('Helv')) {
    const helvetica = new PDFDict();
    helvetica.set('Type', new PDFName('Font'));
    helvetica.set('Subtype', new PDFName('Type1'));
    helvetica.set('BaseFont', new PDFName('Helvetica'));
    helvetica.set('Encoding', new PDFName('WinAnsiEncoding'));
    fontDict.set('Helv', helvetica);
  }
}

/**
 * Insert an invisible text layer (render mode 3) aligned to word boxes.
 */
export async function insertInvisibleTextLayer(
  doc: PDFDocumentData,
  pageIndex: number,
  words: InvisibleWord[],
): Promise<void> {
  if (words.length === 0) return;
  const page = doc.pages[pageIndex];
  ensureHelv(page, doc.objects);

  const parts: string[] = ['\nq', 'BT', '3 Tr']; // Tr 3 = invisible
  for (const w of words) {
    if (!w.text.trim()) continue;
    const fontSize = Math.max(4, Math.min(72, w.bbox.height * 0.9));
    const word = w.text.slice(0, 200);
    // Stretch the word over its box so search highlights and selection line up.
    const natural = measureTextBoxString(word, 'Helvetica', fontSize);
    const stretch = natural > 0 && w.bbox.width > 0 ? Math.max(0.1, Math.min(10, w.bbox.width / natural)) : 1;
    let x = w.bbox.x;
    parts.push(`${(stretch * 100).toFixed(2)} Tz`);
    for (const run of textBoxRuns(word, 'Helvetica')) {
      if (run.glyphs) {
        // Hindi and other letters Helvetica lacks, in an embedded font.
        parts.push(`/Span <</ActualText <FEFF${utf16Hex(run.text)}>>> BDC`, `/${embedOnPage(page, doc.objects, run.face)} ${fontSize.toFixed(2)} Tf`);
        for (const g of run.glyphs) {
          parts.push(`1 0 0 1 ${(x + g.dx * fontSize * stretch).toFixed(2)} ${(w.bbox.y + g.dy * fontSize).toFixed(2)} Tm <${g.gid.toString(16).padStart(4, '0')}> Tj`);
        }
        parts.push('EMC');
        x += run.glyphs.reduce((sum, g) => sum + g.advance, 0) * fontSize * stretch;
      } else {
        // WinAnsi bytes (one per character), so accented words survive.
        parts.push(`/Helv ${fontSize.toFixed(2)} Tf`, `1 0 0 1 ${x.toFixed(2)} ${w.bbox.y.toFixed(2)} Tm`);
        parts.push(`${serializeToString(new PDFString(encodeWinAnsi(run.text)))} Tj`);
        x += measureTextBoxString(run.text, 'Helvetica', fontSize) * stretch;
      }
    }
  }
  parts.push('ET', 'Q\n');

  const existing = getPageContentBytes(page, doc.objects);
  const joined = parts.join('\n');
  const injection = new Uint8Array(joined.length);
  for (let i = 0; i < joined.length; i++) injection[i] = joined.charCodeAt(i) & 0xff;
  const merged = concatBytes(isolateGraphicsState(existing), injection);
  await updatePageContent(page.contentRefs, merged, doc.objects);
}
