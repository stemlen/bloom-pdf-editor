import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { interpretPage, getPageContentBytes, parsePDF } from '../index';
import { loadPageFonts } from '../fonts/font-parser';
import { cffGlyphId, GLYPH_CHARS, webFontBytes } from '../fonts/font-repair';
import { charCodeToGlyphId, parseTTF } from '../fonts/truetype-parser';

it('maps codes to glyphs in embedded CFF fonts: by encoding, by name and by number', async () => {
  const doc = await parsePDF(new Uint8Array(readFileSync('tests/fixtures/cff-fonts.pdf')));
  const page = doc.pages[0];
  const fonts = loadPageFonts(page.resources, doc.objects);
  const { textRuns } = interpretPage(getPageContentBytes(page, doc.objects), page, doc.objects);
  expect(textRuns.length).toBeGreaterThanOrEqual(3);
  for (const run of textRuns) {
    const font = fonts.get(run.fontName)!;
    const web = parseTTF(webFontBytes(font)!);
    expect(web.unitsPerEm).toBe(2048);
    for (const g of run.glyphs) {
      const gid = cffGlyphId(font, g.charCode);
      expect(gid, `${font.baseFont} ${g.unicode}`).toBeGreaterThan(0);
      // The browser finds the same glyph by its letter and by its private character.
      expect(charCodeToGlyphId(web, g.unicode.codePointAt(0)!)).toBe(gid);
      expect(charCodeToGlyphId(web, GLYPH_CHARS + gid)).toBe(gid);
    }
  }
});
