import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { interpretPage } from '../content/interpreter';
import { assembleSfnt } from '../fonts/cff-wrapper';
import type { FontData } from '../fonts/font-parser';
import { simpleGlyphId, webFontBytes } from '../fonts/font-repair';
import { parseTTF } from '../fonts/truetype-parser';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFObject, PDFRef, PDFStream, type PDFPageInfo } from '../types';

/** Sub-table (1,0) format 6: codes 1..n, the way LibreOffice embeds subsets. */
function macCmap(glyphs: number[]): Uint8Array {
  const out = new Uint8Array(12 + 10 + glyphs.length * 2);
  const v = new DataView(out.buffer);
  v.setUint16(2, 1); v.setUint16(4, 1); v.setUint32(8, 12);
  v.setUint16(12, 6); v.setUint16(14, 10 + glyphs.length * 2);
  v.setUint16(18, 1); v.setUint16(20, glyphs.length);
  glyphs.forEach((g, i) => v.setUint16(22 + i * 2, g));
  return out;
}

function strippedFont(text: string): { font: FontData; gids: number[] } {
  const full = parseTTF(new Uint8Array(readFileSync('public/fonts/sans.ttf')));
  const gids = [...text].map(c => full.cmapEntries.get(c.codePointAt(0)!)!);
  const tables = ['glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp'].map(tag => {
    const t = full.tables.get(tag)!;
    return { tag, data: full.rawData.slice(t.offset, t.offset + t.length) };
  });
  const fontBytes = assembleSfnt(0x00010000, [{ tag: 'cmap', data: macCmap(gids) }, ...tables]);
  const font = {
    name: 'F1', baseFont: 'BAAAAA+Test-Regular', subtype: 'TrueType', isComposite: false, encoding: 'StandardEncoding',
    differences: new Map(), widths: new Map(), defaultWidth: 1000, flags: 4, fontBytes, ttfFont: parseTTF(fontBytes),
    toUnicode: new Map([...text].map((c, i) => [i + 1, c])),
  } as unknown as FontData;
  return { font, gids };
}

describe('embedded fonts without the tables browsers require', () => {
  it('finds glyphs through the Mac cmap of a symbolic subset', () => {
    const { font, gids } = strippedFont('Reno');
    expect([1, 2, 3, 4].map(c => simpleGlyphId(font, c))).toEqual(gids);
    expect(simpleGlyphId(font, 9)).toBe(0);
  });

  it('completes the file and maps real characters to the same glyphs', () => {
    const { font, gids } = strippedFont('Reno');
    const fixed = parseTTF(webFontBytes(font)!);
    for (const tag of ['OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post']) {
      expect(fixed.tables.has(tag), tag).toBe(true);
    }
    expect([...'Reno'].map(c => fixed.cmapEntries.get(c.codePointAt(0)!))).toEqual(gids);
  });
});

describe('neighbouring text runs', () => {
  it('keep their own colours', () => {
    const font = new PDFDict([['Type', new PDFName('Font')], ['Subtype', new PDFName('Type1')], ['BaseFont', new PDFName('Helvetica')]]);
    const resources = new PDFDict([['Font', new PDFDict([['F1', font]])]]);
    const bytes = new TextEncoder().encode('BT /F1 12 Tf 72 700 Td (see ) Tj 0 0 1 rg (our site) Tj 0 g ( today) Tj ET');
    const objects = new Map<string, PDFObject>([['2_0', new PDFStream(new PDFDict(), bytes, bytes)]]);
    const box = { x: 0, y: 0, width: 612, height: 792 };
    const page: PDFPageInfo = {
      index: 0, dict: new PDFDict([['MediaBox', new PDFArray([0, 0, 612, 792].map(n => new PDFNumber(n)))]]),
      mediaBox: box, cropBox: box, rotate: 0, ref: new PDFRef(1, 0), resources, contentRefs: [new PDFRef(2, 0)],
    };
    expect(interpretPage(bytes, page, objects).textRuns.map(r => [r.text, r.fillColor[2]]))
      .toEqual([['see ', 0], ['our site', 1], [' today', 0]]);
  });
});
