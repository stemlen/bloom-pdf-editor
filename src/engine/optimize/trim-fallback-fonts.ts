/**
 * Typed letters that a PDF's own font lacks come from a bundled font, which is
 * put into the open document whole so that anything can be typed next. A saved
 * file only needs the letters that are really used.
 */
import { WHOLE_FONT } from '../fonts/embedded-fallback';
import { parseTTF } from '../fonts/truetype-parser';
import { parseCMap } from '../fonts/cmap-parser';
import { flateEncode } from '../parser/filters';
import { resolveRef } from '../parser/parser';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, PDFStream, type PDFDocumentData, type PDFObject } from '../types';
import { buildSubsetFont, collectUsedGlyphs } from './font-subsetter';

/** All a reader needs when letters are picked by glyph number. */
const TABLES = ['head', 'hhea', 'maxp', 'cvt ', 'fpgm', 'prep', 'loca', 'glyf', 'hmtx', 'OS/2'] as const;

/** A copy of the document for saving; the open one keeps its whole fonts. */
export async function trimFallbackFonts(doc: PDFDocumentData): Promise<PDFDocumentData> {
  const whole: Array<[string, PDFDict]> = [];
  for (const [key, obj] of doc.objects) {
    if (obj instanceof PDFDict && obj.getName('Subtype') === 'Type0' && obj.getName('BaseFont')?.startsWith(WHOLE_FONT)) whole.push([key, obj]);
  }
  if (whole.length === 0) return doc;

  const used = collectUsedGlyphs(doc);
  const objects = new Map(doc.objects);
  const changed = (dict: PDFDict, entries: Record<string, PDFObject>) =>
    new PDFDict([...dict.entries()].filter(([k]) => !(k in entries)).concat(Object.entries(entries)));

  for (const [key, font] of whole) {
    const name = font.getName('BaseFont')!;
    const cidRef = (resolveRef(font.get('DescendantFonts') ?? null!, doc.objects) as PDFArray | undefined)?.items?.[0];
    const cid = cidRef && resolveRef(cidRef, doc.objects);
    if (!(cidRef instanceof PDFRef) || !(cid instanceof PDFDict)) continue;
    const aboutRef = cid.get('FontDescriptor');
    const about = aboutRef && resolveRef(aboutRef, doc.objects);
    const fileRef = about instanceof PDFDict ? about.get('FontFile2') : undefined;
    const textRef = font.get('ToUnicode');
    const text = textRef && resolveRef(textRef, doc.objects);
    if (!(aboutRef instanceof PDFRef) || !(about instanceof PDFDict) || !(fileRef instanceof PDFRef) || !(textRef instanceof PDFRef) || !(text instanceof PDFStream)) continue;
    const file0 = resolveRef(fileRef, doc.objects);
    if (!(file0 instanceof PDFStream)) continue;
    // An edit that was undone leaves its font behind, with nothing written in it.
    const { glyphIds, font: ttf } = used.get(fileRef.toKey()) ?? { glyphIds: new Set([0]), font: parseTTF(file0.getBytes()) };

    const file = buildSubsetFont(ttf, glyphIds, TABLES);
    const packed = await flateEncode(file);
    const glyphs = [...glyphIds].sort((a, b) => a - b);

    // Which letters are in it is part of its name, as with any cut-down font.
    let hash = glyphs.reduce((h, g) => (h * 31 + g + 7) % 308915776, 7);
    let tag = '';
    for (let i = 0; i < 6; i++) { tag += String.fromCharCode(65 + (hash % 26)); hash = Math.floor(hash / 26); }
    const base = new PDFName(name.replace(/^.*\+/, `${tag}+`));

    const widths: PDFObject[] = [];
    const oldWidths = (resolveRef(cid.get('W') ?? null!, doc.objects) as PDFArray | undefined)?.items?.[1];
    if (!(oldWidths instanceof PDFArray)) continue;
    for (let i = 0; i < glyphs.length;) {
      let j = i;
      const row: PDFObject[] = [];
      while (j < glyphs.length && glyphs[j] === glyphs[i] + (j - i)) row.push(oldWidths.items[glyphs[j++]] ?? new PDFNumber(0));
      widths.push(new PDFNumber(glyphs[i]), new PDFArray(row));
      i = j;
    }

    const hex = (s: string) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16).padStart(4, '0')).join('').toUpperCase();
    const rows = [...parseCMap(text.getBytes()).toUnicode].filter(([g]) => glyphIds.has(g))
      .map(([g, t]) => `<${g.toString(16).padStart(4, '0').toUpperCase()}> <${hex(t)}>`);
    const source = new TextDecoder('latin1').decode(text.getBytes());
    const from = source.search(/\d+ beginbfchar/);
    const to = source.lastIndexOf('endbfchar') + 'endbfchar'.length;
    if (from < 0 || to < from) continue;
    const blocks: string[] = [];
    for (let i = 0; i < rows.length; i += 100) blocks.push(`${Math.min(100, rows.length - i)} beginbfchar\n${rows.slice(i, i + 100).join('\n')}\nendbfchar`);
    const cmap = new TextEncoder().encode(source.slice(0, from) + blocks.join('\n') + source.slice(to));

    objects.set(key, changed(font, { BaseFont: base }));
    objects.set(cidRef.toKey(), changed(cid, { BaseFont: base, W: new PDFArray(widths) }));
    objects.set(aboutRef.toKey(), changed(about, { FontName: base }));
    objects.set(fileRef.toKey(), new PDFStream(new PDFDict([
      ['Length', new PDFNumber(packed.length)], ['Length1', new PDFNumber(file.length)], ['Filter', new PDFName('FlateDecode')],
    ]), packed, file));
    objects.set(textRef.toKey(), new PDFStream(new PDFDict([['Length', new PDFNumber(cmap.length)]]), cmap, cmap));
  }
  return { ...doc, objects };
}
