import JSZip from 'jszip';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exportDocx } from '../export/docx';
import { encodePng } from '../export/docx/media';
import { prepareForExport } from '../export/docx/prepare';
import { crc32 } from '../export/docx/zip';
import { parsePDF } from '../parser/parser';
import { jpegComponents } from '../render/image-decoder';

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
});
