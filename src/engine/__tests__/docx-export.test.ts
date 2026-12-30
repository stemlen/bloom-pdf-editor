import JSZip from 'jszip';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exportDocx } from '../export/docx';
import { encodePng } from '../export/docx/media';
import { prepareForExport } from '../export/docx/prepare';
import { crc32 } from '../export/docx/zip';
import { registerFallbackFace } from '../fonts/embedded-fallback';
import { charCodeToGlyphId, getGlyphWidth, parseTTF } from '../fonts/truetype-parser';
import { parsePDF } from '../parser/parser';
import { jpegComponents } from '../render/image-decoder';

// The app loads these from the site.
const FONTS = path.join(process.cwd(), 'public/fonts');
for (const f of readdirSync(FONTS).filter(n => /^(sans|serif|mono|devanagari).*\.ttf$/.test(n))) registerFallbackFace(f.slice(0, -4), new Uint8Array(readFileSync(path.join(FONTS, f))));

/** A PDF whose pages have the given content; fonts F1 (Helvetica), F2 (bold), F3 (Times). */
function makePdf(contents: string[], page = '', extra: string[] = []): Uint8Array {
  const first = 6 + extra.length;
  const kids = contents.map((_, i) => `${first + i * 2} 0 R`).join(' ');
  const font = (name: string) => `<</Type/Font/Subtype/Type1/BaseFont/${name}/Encoding/WinAnsiEncoding>>`;
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>', `<</Type/Pages/Kids[${kids}]/Count ${contents.length}>>`,
    font('Helvetica'), font('Helvetica-Bold'), font('Times-Roman'), ...extra,
    ...contents.flatMap((c, i) => [
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Resources<</Font<</F1 3 0 R/F2 4 0 R/F3 5 0 R>>${extra.length ? '/XObject<</X1 6 0 R>>' : ''}>>/Contents ${first + i * 2 + 1} 0 R${page}>>`,
      `<</Length ${c.length}>>stream\n${c}\nendstream`,
    ]),
  ];
  let out = '%PDF-1.4\n';
  const at = objects.map((o, i) => { const p = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return p; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map(p => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}

const text = (x: number, y: number, s: string, font = 'F1', size = 11) => `BT /${font} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${s}) Tj ET\n`;

async function convert(bytes: Uint8Array, pages?: number[]) {
  const doc = await parsePDF(bytes);
  await prepareForExport(doc, pages ?? doc.pages.map((_, i) => i));
  const zip = await JSZip.loadAsync(await exportDocx(doc, { pages, title: 'Test & more' }), { checkCRC32: true });
  const read = (name: string) => zip.file(name)?.async('string') ?? Promise.resolve('');
  return { zip, read, xml: await read('word/document.xml') };
}
const fixture = (name: string) => new Uint8Array(readFileSync(path.join(process.cwd(), 'tests/fixtures', name)));
const paragraphs = (xml: string) => [...xml.matchAll(/<w:p>.*?<\/w:p>/g)].map(m => ({ xml: m[0], text: [...m[0].matchAll(/<w:t[^>]*>([^<]*)</g)].map(t => t[1]).join('') }));

describe('Word export', () => {
  it('writes a package where every part is declared and every link resolves', async () => {
    const { zip, read, xml } = await convert(fixture('sample.pdf'));
    const types = await read('[Content_Types].xml');
    for (const name of Object.keys(zip.files).filter(n => n.startsWith('word/') && n.endsWith('.xml'))) expect(types).toContain(`PartName="/${name}"`);
    const rels = await read('word/_rels/document.xml.rels');
    for (const [, id] of xml.matchAll(/r:(?:id|embed)="([^"]+)"/g)) expect(rels).toContain(`Id="${id}"`);
    for (const [, target] of rels.matchAll(/Target="([^"]+)"\/>/g)) expect(zip.file(`word/${target}`)).toBeTruthy();
    // Drawing ids must be unique, or Word offers to repair the file.
    const ids = [...xml.matchAll(/<wp:docPr id="(\d+)"/g)].map(m => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(xml).toContain('Quarterly Garden Report');
    expect(xml).toContain('<pic:pic');
    expect(xml.match(/<w:pageBreakBefore\/>/g)).toHaveLength(2);
  });

  it('keeps page size, fonts, sizes, colours and joins wrapped lines', async () => {
    const { xml, read } = await convert(makePdf([
      text(60, 740, 'A Title', 'F2', 20)
      + '0.8 0 0 rg\n' + text(60, 700, 'This first line of the paragraph runs all the way to the right hand edge and', 'F3', 12)
      + text(60, 685, 'then goes on with a second line that is almost as long as the one above it is', 'F3', 12)
      + text(60, 670, 'before it ends here.', 'F3', 12),
    ]));
    expect(xml).toContain('<w:pgSz w:w="12000" w:h="16000"/>');
    const body = paragraphs(xml).filter(p => p.text.includes('This first'));
    expect(body).toHaveLength(1);
    expect(body[0].text).toMatch(/edge and.then goes on.*is before it ends here\.$/u);
    expect(body[0].xml).toContain('w:line="300" w:lineRule="exact"');
    expect(body[0].xml).toContain('<w:color w:val="CC0000"/>');
    expect(await read('word/styles.xml')).toContain('w:ascii="Times New Roman"');
    const title = paragraphs(xml).find(p => p.text === 'A Title')!;
    expect(title.xml).toContain('<w:pStyle w:val="Heading1"/>');
    expect(title.xml).toMatch(/w:ascii="Arial".*<w:b\/>.*<w:sz w:val="40"\/>/);
  });

  it('makes real lists and leaves numbered titles and initials alone', async () => {
    const { xml, read } = await convert(makePdf([
      text(60, 740, '4. Outlook', 'F2', 14)
      + text(60, 700, '1. Collect the figures') + text(60, 686, '2. Check them twice')
      + text(60, 650, '\\225') + text(78, 650, 'Office chair') + text(60, 636, '\\225') + text(78, 636, 'Desk')
      + text(60, 600, 'A. Mehta'),
    ]));
    const find = (t: string) => paragraphs(xml).find(p => p.text.includes(t))!;
    expect(find('Collect').text).toBe('Collect the figures');
    expect(find('Collect').xml).toContain('<w:numPr>');
    expect(find('Office').text).toBe('Office chair');
    expect(find('Office').xml).toContain('<w:numPr>');
    expect(find('Outlook').text).toBe('4. Outlook');
    expect(find('Mehta').text).toBe('A. Mehta');
    expect(await read('word/numbering.xml')).toContain('w:lvlText w:val="%1."');
  });

  it('turns ruled boxes into a table with merges, fills and borders', async () => {
    const line = (a: string) => `${a} S\n`;
    const { xml } = await convert(makePdf([
      '0.2 0.3 0.4 rg 60 680 400 20 re f\n1 1 1 rg\n' + text(66, 686, 'Item', 'F2') + text(266, 686, 'Price', 'F2') + '0 0 0 rg 0.5 w\n'
      + [700, 680, 660, 640].map(y => line(`60 ${y} m 460 ${y} l`)).join('')
      + line('60 700 m 60 640 l') + line('460 700 m 460 640 l') + line('260 700 m 260 660 l')
      + text(66, 666, 'Chair') + text(266, 666, '12.50') + text(66, 646, 'Total for the whole order'),
    ]));
    expect(xml.match(/<w:tbl>/g)).toHaveLength(1);
    expect(xml.match(/<w:tr>/g)).toHaveLength(3);
    expect(xml).toContain('<w:gridSpan w:val="2"/>');
    expect(xml).toContain('<w:shd w:val="clear" w:color="auto" w:fill="334D66"/>');
    expect(xml).toContain('<w:gridCol w:w="4000"/><w:gridCol w:w="4000"/>');
    expect(xml).toContain('<w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/>');
    // The lines are the table's now, not drawings as well.
    expect(xml).not.toContain('<wps:wsp>');
  });

  it('reads two columns one after the other', async () => {
    const col = (x: number, word: string) => Array.from({ length: 6 }, (_, i) => text(x, 700 - i * 14, `${word}${i} is set in lines that fill the column well`)).join('');
    const { xml } = await convert(makePdf([col(60, 'left') + col(320, 'right')]));
    expect(xml).toContain('<w:cols w:num="2"');
    const all = paragraphs(xml).map(p => p.text).join(' ');
    expect(all.indexOf('left5')).toBeLessThan(all.indexOf('right0'));
  });

  it('uses a right tab for text at the far edge of a line', async () => {
    const { xml } = await convert(makePdf([
      text(60, 700, 'Senior Engineer') + text(480, 700, 'Jan 2022') + text(60, 660, 'One long line of text that runs from the left margin right up to the other sid'),

    ]));
    const p = paragraphs(xml).find(x => x.text.includes('Senior'))!;
    expect(p.xml).toContain('<w:tab/>');
    expect(p.xml).toMatch(/<w:tab w:val="(left|right)" w:pos="\d+"\/>/);
  });

  it('moves repeated lines into header and footer with a live page number', async () => {
    const page = (n: number) => text(60, 770, 'Handbook') + text(60, 600, `Body of part ${'ABC'[n - 1]}`) + text(290, 30, `Page ${n}`);
    const { xml, read } = await convert(makePdf([page(1), page(2), page(3)]));
    expect(await read('word/header1.xml')).toContain('Handbook');
    expect(await read('word/footer1.xml')).toContain(' PAGE ');
    expect(xml).not.toContain('Handbook');
    expect(xml).toContain('<w:headerReference');
  });

  it('never drops a real space after a letter of unknown width', async () => {
    // Widths for "1 F" only: "4" is listed as zero wide.
    const pdf = new TextDecoder().decode(makePdf([text(60, 700, 'on 14 February')]))
      .replace('/BaseFont/Helvetica/Encoding', '/BaseFont/Custom/FirstChar 52/LastChar 52/Widths[0]/Encoding');
    const { xml } = await convert(new TextEncoder().encode(pdf));
    expect(paragraphs(xml).some(p => p.text === 'on 14 February')).toBe(true);
  });

  it('exports only the chosen pages', async () => {
    const { xml } = await convert(makePdf([text(60, 700, 'First'), text(60, 700, 'Second'), text(60, 700, 'Third')]), [1]);
    expect(paragraphs(xml).map(p => p.text).filter(Boolean)).toEqual(['Second']);
  });

  it('stands rotated pages upright', async () => {
    const { xml } = await convert(makePdf([`BT /F1 12 Tf 0 1 -1 0 80 60 Tm (Sideways page) Tj ET\n`], '/Rotate 90'));
    expect(xml).toContain('<w:pgSz w:w="16000" w:h="12000" w:orient="landscape"/>');
    expect(paragraphs(xml).some(p => p.text === 'Sideways page')).toBe(true);
    expect(xml).not.toContain('txbxContent');
  });

  it('keeps line widths and artwork placed through a form', async () => {
    const form = '0 0.5 0 rg 5 5 40 30 re f';
    const { xml } = await convert(makePdf([
      'q 0.1 0 0 0.1 0 0 cm 10 w 600 5000 m 3000 5000 l S Q\nq 1 0 0 1 100 300 cm /X1 Do Q\n' + text(60, 700, 'Logo below'),
    ], '', [`<</Type/XObject/Subtype/Form/BBox[0 0 50 50]/Length ${form.length}>>stream\n${form}\nendstream`]));
    expect(xml).toContain(`<wp:extent cx="${240 * 12700}" cy="12700"/>`);
    expect(xml).toContain(`<wp:extent cx="${40 * 12700}" cy="${30 * 12700}"/>`);
    expect(xml).toContain('<a:srgbClr val="008000">');
  });

  it('keeps OCR text in the file without painting it', async () => {
    const { xml } = await convert(makePdf(['3 Tr\n' + text(60, 700, 'Scanned words')]));
    expect(xml).toContain('Scanned words');
    expect(xml).toContain('<w14:alpha w14:val="100000"/>');
  });

  it('writes Hindi as readable text in a complex-script font', async () => {
    const { xml } = await convert(fixture('hindi-letter.pdf'));
    expect(xml).toContain('प्रधानाचार्य महोदय');
    expect(xml).toMatch(/w:cs="[^"]+"\/>.*?<w:szCs/);
    expect(xml).toContain('<w:lang w:bidi="hi-IN"/>');
  });
});

describe('Word export images', () => {
  it('writes PNGs with matching checksums and drops an unused alpha channel', () => {
    const png = encodePng(new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255]), 2, 1);
    expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(png[25]).toBe(2);
    const view = new DataView(png.buffer);
    expect(view.getUint32(29)).toBe(crc32(png.subarray(12, 29)));
  });

  it('tells CMYK JPEGs from colour ones', () => {
    const jpeg = (n: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 0, 1, 0, 1, n, 0, 0, 0]);
    expect(jpegComponents(jpeg(3))).toBe(3);
    expect(jpegComponents(jpeg(4))).toBe(4);
    expect(jpegComponents(new Uint8Array([1, 2, 3]))).toBe(0);
  });

  describe('small details of a form letter', () => {
    /** Words spread over `width`, the way a justified line is set. */
    const spread = (x: number, y: number, s: string, width: number, natural: number) =>
      `BT /F1 10 Tf ${((width - natural) / (s.split(' ').length - 1)).toFixed(4)} Tw 1 0 0 1 ${x} ${y} Tm (${s.replace(/[()]/g, '\\$&')}) Tj 0 Tw ET\n`;
    const font = parseTTF(new Uint8Array(readFileSync(path.join(FONTS, 'sans.ttf'))));
    const wide = (s: string) => [...s].reduce((w, c) => w + getGlyphWidth(font, charCodeToGlyphId(font, c.codePointAt(0)!)), 0) / font.unitsPerEm * 10;
    const full = (x: number, y: number, s: string) => spread(x, y, s, 540 - x, wide(s));

    it('justifies two-line items like the longer ones and keeps roman numbers in the list', async () => {
      const items = [
        ['The first item of the made-up list goes on for long enough to need a second line on', 'the page.'],
        ['Another item that is about as long as the first one was and therefore also needs a', 'second line.'],
        ['A third item with nothing much to say, only that it has to reach the right hand', 'side once more.'],
        ['The last of them, set just like the other three so that all four can be compared at', 'the end.'],
      ];
      const page = items.map(([a, b], i) => {
        const y = 700 - i * 40;
        const mark = `\\(${['i', 'ii', 'iii', 'iv'][i]}\\)`;
        return text(60, y, `${mark} `, 'F1', 10) + full(80, y, a) + text(80, y - 13, b, 'F1', 10);
      }).join('');
      const { xml, read } = await convert(makePdf([page]));
      const list = paragraphs(xml).filter(p => p.text.includes('the') || p.text.includes('side'));
      expect(list).toHaveLength(4);
      for (const p of list) {
        expect(p.xml).toContain('<w:numPr>');
        expect(p.xml).toContain('<w:jc w:val="both"/>');
      }
      expect(await read('word/numbering.xml')).toContain('w:numFmt w:val="lowerRoman"');
    });

    it("gives a list number its own look, not the last word's", async () => {
      const page = text(60, 700, 'a.') + text(80, 700, 'Press the button. ') + text(180, 700, 'It matters', 'F2') + text(60, 680, 'b.') + text(80, 680, 'Then wait.');
      const { xml } = await convert(makePdf([page]));
      const first = paragraphs(xml).find(p => p.text.includes('matters'))!.xml;
      expect(first).toContain('<w:numPr>');
      expect(/<w:pPr>.*?<\/w:pPr>/.exec(first)![0]).not.toContain('<w:b/>');
    });

    it('centres two title lines in a cell and keeps them apart', async () => {
      const cell = '0.5 w 50 600 500 80 re S 50 560 500 40 re S\n';
      const [a, b] = ['A MADE-UP TITLE FOR A MADE-UP TEST', 'Notice 12'];
      const page = cell + text(300 - wide(a) / 2, 650, a, 'F1', 10) + text(300 - wide(b) / 2, 636, b, 'F1', 10) + text(60, 575, 'Below', 'F1', 10);
      const { xml } = await convert(makePdf([page]));
      for (const t of [a, b]) expect(paragraphs(xml).find(p => p.text === t)?.xml).toContain('<w:jc w:val="center"/>');
    });

    it('ends the line of a box inside a cell at the box', async () => {
      // The box (353..547) ends at the same height as the row beside it, 3 pt short of the cell.
      const page = '0.5 w 50 600 300 40 re S 50 640 300 40 re S 50 557 500 40 re S 50 557 m 50 680 l S 550 557 m 550 680 l S 350 680 m 550 680 l S 353 600 194 77 re S\n'
        + text(60, 655, 'Row one') + text(60, 615, 'Row two') + text(380, 640, 'Inside') + text(60, 575, 'Below');
      const { xml } = await convert(makePdf([page]));
      const thin = [...xml.matchAll(/<w:tr>.*?<\/w:tr>/g)].map(m => m[0]).find(r => /w:trHeight w:val="60"/.test(r))!;
      expect(thin).toContain('<w:top w:val="nil"/>');
      // The box itself keeps all four sides.
      expect(xml).toContain(`<wp:extent cx="${194 * 12700}" cy="${77 * 12700}"/>`);
      expect(xml).toContain('Inside');
    });

    it('writes a frame as one box with square corners', async () => {
      const { xml } = await convert(makePdf([`0 0 0 rg 21 749 558 30 re f 0.6 w 20.5 20.5 559 759 re S 0 g ${text(60, 700, 'Text in a frame')}`]));
      expect(xml.match(/<wps:wsp>/g)).toHaveLength(2);
      expect(xml).toContain('<a:miter lim="800000"/>');
    });
  });

  it('sets syllables whose first glyph is a thin vowel sign without a gap', async () => {
    // As Chrome prints Hindi: the text on the first glyph, the rest of the syllable drawn after it without any.
    const hex = (t: string) => `FEFF${[...t].map(c => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}`;
    const glyph = (t: string, code: string) => `/Span <</ActualText <${hex(t)}>>> BDC (${code}) Tj EMC\n`;
    const { xml } = await convert(makePdf([`BT /F1 11 Tf 1 0 0 1 60 700 Tm\n/Span <</ActualText <${hex('लि')}>>> BDC (i) Tj /F2 11 Tf (W) Tj EMC\n${glyph('ए', 'm')}ET\n`]));
    expect(paragraphs(xml).map(p => p.text)).toContain('लिए');
    expect(xml).not.toContain('<w:tab/>');
  });

  it('sends a complete Hindi font along where the PDF uses one computers lack', async () => {
    const { xml, read } = await convert(fixture('hindi-letter.pdf'));
    const name = /<w:rFonts w:ascii="([^"]+)"[^>]*\/>(?:(?!<w:t).)*<w:t[^>]*>[^<]*[\u0900-\u097f]/.exec(xml)?.[1];
    expect(name).toBeTruthy();
    expect(await read('word/fontTable.xml')).toMatch(new RegExp(`<w:font w:name="${name}"><w:embedRegular r:id="rId\\d+" w:fontKey="\\{[0-9A-F-]{36}\\}"/>`));
  });

  it('keeps two centred title lines apart', async () => {
    const { xml } = await convert(makePdf([
      text(208, 700, 'Joint Summer School Examination - I', 'F1', 11) + text(180, 682, 'Combined Graduate Garden Examination, 2026', 'F1', 11) + text(60, 100, 'x') + text(530, 100, 'x'),
    ]));
    const lines = paragraphs(xml).map(p => p.text);
    expect(lines).toContain('Joint Summer School Examination - I');
    expect(lines).toContain('Combined Graduate Garden Examination, 2026');
  });

  it('puts the words of a small box inside it, and a picture into its table cell', async () => {
    const image = '<</Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Length 3>>stream\nabc\nendstream';
    const { xml } = await convert(makePdf([
      `0 0 0 rg 450 730 60 30 re f 1 1 1 rg ${text(465, 741, 'PAID', 'F2', 11)}0 0 0 rg ${text(60, 745, 'Garden club', 'F2', 14)}`
      + '0 0 0 RG 0.7 w 60 500 200 100 re S 260 500 200 100 re S 60 600 400 40 re S\n'
      + `${text(70, 615, 'Member')}${text(70, 550, 'Asha')}q 100 0 0 60 300 530 cm /X1 Do Q\n${text(330, 510, '4471')}`,
    ], '', [image]));
    const box = /<wps:txbx>.*?<\/wps:txbx>/.exec(xml)![0];
    expect(box).toContain('PAID');
    expect(xml.match(/PAID/g)).toHaveLength(1);
    // The picture is inline, in a cell, above the number under it.
    expect(xml).toMatch(/<w:tc>(?:(?!<\/w:tc>).)*<wp:inline(?:(?!<\/w:tc>).)*4471/);
  });

  it('writes a row of dashes as one dashed line, and numbers set apart as a list', async () => {
    const dashes = Array.from({ length: 60 }, (_, i) => `${60 + i * 5} 400 3 0.6 re f`).join('\n');
    const { xml } = await convert(makePdf([
      `${text(60, 700, '1.')}${text(77, 700, 'Bring your card to the garden gate on the day of the visit, please, and')}${text(77, 686, 'keep it with you.')}`
      + `${text(60, 660, '2.')}${text(77, 660, 'No bags.')}${dashes}\n`,
    ]));
    expect(xml.match(/<wp:anchor/g)).toHaveLength(1);
    expect(xml).toContain('<a:prstDash val="');
    expect(xml.match(/<w:numPr>/g)).toHaveLength(2);
    expect(paragraphs(xml).map(p => p.text)).toContain('No bags.');
  });
});
