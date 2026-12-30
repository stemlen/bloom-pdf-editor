import JSZip from 'jszip';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as engine from '../index';
import { exportDocx } from '../export/docx';
import { prepareForExport } from '../export/docx/prepare';
import { writeTrueType } from '../export/docx/truetype-writer';
import { cffOutline } from '../fonts/cff-outlines';
import { getGlyphOutline, parseTTF } from '../fonts/truetype-parser';

const FONTS = path.join(process.cwd(), 'public/fonts');
for (const f of readdirSync(FONTS).filter(n => /\.ttf$/.test(n))) engine.registerFallbackFace(f.slice(0, -4), new Uint8Array(readFileSync(path.join(FONTS, f))));

const enc = new TextEncoder();
/** A PDF from objects whose streams may be binary. Object 1 is the catalog, 2 the page list. */
function pdf(objects: Array<string | [string, Uint8Array]>): Uint8Array {
  const parts: Uint8Array[] = [enc.encode('%PDF-1.4\n')];
  let size = parts[0].length;
  const at: number[] = [];
  const put = (b: Uint8Array) => { parts.push(b); size += b.length; };
  objects.forEach((o, i) => {
    at.push(size);
    put(enc.encode(`${i + 1} 0 obj\n`));
    if (typeof o === 'string') put(enc.encode(o));
    else { put(enc.encode(`<<${o[0]}/Length ${o[1].length}>>stream\n`)); put(o[1]); put(enc.encode('\nendstream')); }
    put(enc.encode('\nendobj\n'));
  });
  const xref = size;
  put(enc.encode(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map(p => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`));
  const out = new Uint8Array(size);
  let p = 0;
  for (const b of parts) { out.set(b, p); p += b.length; }
  return out;
}

/** One page in embedded fonts F1, F2…, each given by its name and file. */
function withFonts(content: string, fonts: Array<[string, Uint8Array]>, box = '0 0 600 800'): Uint8Array {
  const first = 5;
  const widths = `[${Array.from({ length: 95 }, () => 556).join(' ')}]`;
  return pdf([
    '<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    `<</Type/Page/Parent 2 0 R/MediaBox[${box}]/Resources<</Font<<${fonts.map((_, i) => `/F${i + 1} ${first + i * 3} 0 R`).join('')}>>>>/Contents 4 0 R>>`,
    ['', enc.encode(content)],
    ...fonts.flatMap(([name, file], i): Array<string | [string, Uint8Array]> => [
      `<</Type/Font/Subtype/TrueType/BaseFont/${name}/Encoding/WinAnsiEncoding/FirstChar 32/LastChar 126/Widths${widths}/FontDescriptor ${first + i * 3 + 1} 0 R>>`,
      `<</Type/FontDescriptor/FontName/${name}/Flags 32/FontFile2 ${first + i * 3 + 2} 0 R>>`,
      ['', file],
    ]),
  ]);
}
const file = (name: string) => new Uint8Array(readFileSync(path.join(FONTS, name)));
const say = (font: string, x: number, y: number, s: string, size = 12) => `BT /${font} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${s}) Tj ET\n`;

async function convert(bytes: Uint8Array) {
  const doc = await engine.parsePDF(bytes);
  await prepareForExport(doc, doc.pages.map((_, i) => i));
  const zip = await JSZip.loadAsync(await exportDocx(doc));
  const read = (name: string) => zip.file(name)?.async('string') ?? Promise.resolve('');
  const table = await read('word/fontTable.xml');
  const rels = await read('word/_rels/fontTable.xml.rels');
  const fonts = new Map<string, ReturnType<typeof parseTTF>>();
  for (const [, name, body] of table.matchAll(/<w:font w:name="([^"]+)">(.*?)<\/w:font>/g)) {
    for (const [, slot, rel, key] of body.matchAll(/<w:embed(\w+) r:id="(\w+)" w:fontKey="\{([^}]+)\}"/g)) {
      const target = new RegExp(`Id="${rel}"[^>]*Target="([^"]+)"`).exec(rels)![1];
      const data = await zip.file(`word/${target}`)!.async('uint8array');
      const k = key.replace(/-/g, '').match(/../g)!.map(h => parseInt(h, 16));
      for (let i = 0; i < 32; i++) data[i] ^= k[15 - (i % 16)];
      fonts.set(`${name}/${slot}`, parseTTF(data));
    }
  }
  return { zip, read, table, fonts, xml: await read('word/document.xml') };
}

describe('fonts in the Word file', () => {
  it('carries the letters of a font other computers lack', async () => {
    const { fonts, xml, read } = await convert(withFonts(say('F1', 60, 700, 'Marigold Studio'), [['ABCDEF+Gardenia-Regular', file('serif.ttf')]]));
    expect([...fonts.keys()]).toEqual(['Gardenia/Regular']);
    expect(xml + await read('word/styles.xml')).toContain('w:ascii="Gardenia"');
    expect(await read('word/settings.xml')).toContain('<w:embedTrueTypeFonts/>');
    expect(await read('[Content_Types].xml')).toContain('Extension="odttf"');
    const font = fonts.get('Gardenia/Regular')!;
    for (const ch of 'Marigold Studio') expect(font.cmapEntries.has(ch.charCodeAt(0))).toBe(true);
    // Its letters are as wide as the PDF sets them.
    const gid = font.cmapEntries.get(77)!;
    expect(font.advanceWidths[gid] / font.unitsPerEm).toBeCloseTo(0.556, 2);
    expect(getGlyphOutline(font, gid)!.commands.length).toBeGreaterThan(8);
  });

  it('tells the weights of a web font apart when they share one name', async () => {
    const { fonts, xml } = await convert(withFonts(
      say('F1', 60, 700, 'Plain words here') + say('F2', 60, 660, 'Heavy words here'),
      [['AAAAAA+Bloomy-Regular', file('sans.ttf')], ['BAAAAA+Bloomy-Regular', file('sans-bold.ttf')]],
    ));
    expect([...fonts.keys()].sort()).toEqual(['Bloomy/Bold', 'Bloomy/Regular']);
    expect(/<w:r>(?:(?!<\/w:r>).)*Heavy words/.exec(xml)![0]).toContain('<w:b/>');
    expect(/<w:r>(?:(?!<\/w:r>).)*Plain words/.exec(xml)![0]).not.toContain('<w:b/>');
  });

  it('leaves fonts of Word itself out, and never takes their names', async () => {
    const { fonts, xml } = await convert(withFonts(
      say('F1', 60, 700, 'Known to all') + say('F2', 60, 660, 'From a paper'),
      [['ArialMT', file('sans.ttf')], ['CMR10', file('serif.ttf')]],
    ));
    expect([...fonts.keys()]).toEqual(['CMR10/Regular']);
    expect(xml).toContain('CMR10');
  });

  it('does not carry a font whose maker forbids it', async () => {
    const locked = file('serif.ttf');
    const os2 = parseTTF(locked).tables.get('OS/2')!;
    new DataView(locked.buffer).setUint16(os2.offset + 8, 2);
    const { fonts, xml, read } = await convert(withFonts(say('F1', 60, 700, 'Not for passing on'), [['ABCDEF+Lockedia', locked]]));
    expect(fonts.size).toBe(0);
    // A font everybody has stands in.
    expect(xml + await read('word/styles.xml')).toMatch(/w:ascii="(Arial|Times New Roman|Calibri|Cambria|Courier New)"/);
  });

  it('writes fonts that read back with the same shapes', () => {
    const square = { width: 0.6, path: [{ type: 'M' as const, args: [0.1, 0] }, { type: 'C' as const, args: [0.3, 0, 0.5, 0.2, 0.5, 0.5] }, { type: 'L' as const, args: [0.1, 0.5] }, { type: 'Z' as const, args: [] }] };
    const font = parseTTF(writeTrueType(new Map([[65, square], [0x416, square]]), { family: 'Test', bold: false, italic: false, permission: 8 }));
    const [a, zhe] = [65, 0x416].map(c => font.cmapEntries.get(c)!);
    expect(a).toBe(zhe);
    expect(getGlyphOutline(font, a)!.bbox.map(v => v / font.unitsPerEm)).toEqual([0.1, 0, 0.5, 0.5].map(v => expect.closeTo(v, 2)));
  });

  it('draws nothing for a glyph a CFF font does not have', () => {
    expect(cffOutline(new Uint8Array(20), 3)).toBeNull();
  });
});

describe('pages Word cannot flow', () => {
  it('places every block where it is, in text that can still be edited', async () => {
    // Labels a few points above and below each other, as on a poster.
    const labels = ['Doors open', 'at seven', 'in the old hall', 'Bring a friend', 'and a coat', 'Free tea', 'Music by Asha', 'until late', 'Tram four', 'Rain or shine'];
    const content = labels.map((l, i) => say('F1', 60 + (i % 3) * 90, 700 - i * 6, l, 14)).join('');
    const { xml } = await convert(withFonts(content, [['ABCDEF+Gardenia-Regular', file('serif.ttf')]]));
    const all = [...xml.matchAll(/<w:t[^>]*>([^<]*)</g)].map(m => m[1]).join(' ');
    for (const label of labels) expect(all).toContain(label);
    // Word's own page offsets, in the text boxes: the label stands where the PDF has it.
    const box = [...xml.matchAll(/<wp:anchor(?:(?!<\/wp:anchor>).)*<\/wp:anchor>/g)].map(m => m[0]).find(b => b.includes('in the old hall'));
    expect(box).toBeDefined();
    expect(Number(/<wp:positionH[^>]*><wp:posOffset>(\d+)/.exec(box!)![1]) / 12700).toBeCloseTo(240, 0);
  });

  it('makes a poster small enough for Word', async () => {
    const { xml } = await convert(withFonts(say('F1', 100, 3000, 'Poster', 200), [['ABCDEF+Gardenia-Regular', file('serif.ttf')]], '0 0 2400 3200'));
    expect(Number(/<w:pgSz w:w="(\d+)"/.exec(xml)![1])).toBeCloseTo(23745, -2);
    expect(Number(/<w:sz w:val="(\d+)"/.exec(xml)?.[1] ?? 0)).toBeLessThan(400);
  });
});
