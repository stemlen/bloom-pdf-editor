import { readFileSync } from 'node:fs';
import * as hb from 'harfbuzzjs';
import { beforeAll, describe, expect, it } from 'vitest';
import { interpretPage, type TextRun } from '../content/interpreter';
import { parseContentStream } from '../content/operator-lexer';
import { inlineDocumentForms, inlineTextForms } from '../editor/inline-forms';
import { diffKeep, rebuildLineEdit } from '../editor/line-rebuild';
import { buildDocumentFlow } from '../flow';
import { registerFallbackFace } from '../fonts/embedded-fallback';
import { setShaper } from '../fonts/shaper';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFObject, PDFRef, PDFStream, type PDFPageInfo } from '../types';

const nums = (...v: number[]) => new PDFArray(v.map(n => new PDFNumber(n)));
const enc = (s: string) => new TextEncoder().encode(s);

function makePage(content: string) {
  const font = new PDFDict([
    ['Type', new PDFName('Font')], ['Subtype', new PDFName('Type1')], ['BaseFont', new PDFName('Helvetica')],
    ['Encoding', new PDFName('WinAnsiEncoding')],
  ]);
  const resources = new PDFDict([['Font', new PDFDict([['F1', font]])]]);
  const bytes = enc(content);
  const objects = new Map<string, PDFObject>([['2_0', new PDFStream(new PDFDict(), bytes, bytes)]]);
  const box = { x: 0, y: 0, width: 612, height: 792 };
  const page: PDFPageInfo = {
    index: 0, dict: new PDFDict([['Resources', resources], ['MediaBox', nums(0, 0, 612, 792)]]),
    mediaBox: box, cropBox: box, rotate: 0, ref: new PDFRef(1, 0), resources, contentRefs: [new PDFRef(2, 0)],
  };
  return { page, objects, bytes };
}

function edit(content: string, find: string, text: string) {
  const { page, objects, bytes } = makePage(content);
  const before = interpretPage(bytes, page, objects).textRuns;
  const line = buildDocumentFlow(before).lines.find(l => l.text.includes(find))!;
  expect(line, `line "${find}"`).toBeTruthy();
  const result = rebuildLineEdit(bytes, page, objects, line, text)!;
  expect(result).not.toBeNull();
  const after = interpretPage(result.bytes, page, objects).textRuns;
  return {
    result, page, objects, before, after, line,
    out: new TextDecoder('latin1').decode(result.bytes),
    lines: buildDocumentFlow(after).lines,
  };
}

const at = (x: number, y: number, s: string, size = 12) => `BT /F1 ${size} Tf 1 0 0 1 ${x} ${y} Tm (${s}) Tj ET\n`;
const right = (runs: TextRun[]) => Math.max(...runs.map(r => r.x + r.width));

beforeAll(() => {
  for (const key of ['sans', 'devanagari']) {
    registerFallbackFace(key, new Uint8Array(readFileSync(`public/fonts/${key}.ttf`)));
  }
  setShaper(hb);
});

describe('diffKeep', () => {
  it('keeps the characters around a change', () => {
    expect([...diffKeep([...'one two three'], [...'one 2 three'])]).toEqual([0, 1, 2, 3, -1, 7, 8, 9, 10, 11, 12]);
  });
});

describe('rebuildLineEdit', () => {
  it('leaves every other byte of the content stream alone', () => {
    const head = '.23999999 0 0 .23999999 0 0 cm\n0.10000001 w 1 2 m 3 4 l S\nq\n4.16666675 0 0 4.16666675 0 0 cm\n';
    const tail = 'Q\n% tail comment\n5 6 7 8.00000001 re f\n';
    const { out } = edit(`${head}${at(72, 700, 'Hello world')}${tail}`, 'Hello', 'Hello there world');
    expect(out.startsWith(head)).toBe(true);
    expect(out.endsWith(tail)).toBe(true);
  });

  it('keeps kerning and colour of the letters that stay', () => {
    const { after } = edit('1 0 0 rg BT /F1 12 Tf 72 700 Td [(He) 80 (llo) -500 (you)] TJ ET', 'Hello', 'Hello you!');
    const glyphs = after.flatMap(r => r.glyphs);
    expect(glyphs[2].tRm.e).toBeCloseTo(72 + (0.722 + 0.556 - 0.08) * 12, 2);
    expect(after.every(r => r.fillColor?.join() === '1,0,0')).toBe(true);
  });

  it('keeps right-aligned amounts on their right edge', () => {
    const { before, after } = edit(
      at(300, 700, 'Amount') + at(303.32, 680, '400.00') + at(296.65, 660, '1400.00') + '290 640 60 0 re S\n',
      '1400', '91400.00');
    const amount = (runs: TextRun[]) => runs.filter(r => r.y < 665);
    expect(right(amount(after))).toBeCloseTo(right(amount(before)), 1);
  });

  it('keeps a centred title centred', () => {
    const { before, after } = edit(at(261, 740, 'Annual Report', 14) + at(72, 700, 'Body text starts here.'), 'Annual', 'Annual Report 2026');
    const mid = (runs: TextRun[]) => { const t = runs.filter(r => r.y > 720); return (Math.min(...t.map(r => r.x)) + right(t)) / 2; };
    expect(mid(after)).toBeCloseTo(mid(before), 0);
  });

  it('wraps words onto the next line of the paragraph', () => {
    const { result, lines } = edit(
      at(72, 700, 'The committee reviewed the annual accounts and found that revenue had grown steadily') +
      at(72, 685, 'across every region. Costs were held in check by careful planning although freight was') +
      at(72, 670, 'expensive.') + at(72, 640, 'Another paragraph.'),
      'committee', 'The whole committee reviewed the annual accounts and found that revenue had grown steadily');
    expect(result.wrapped).toBe(true);
    const text = lines.map(l => l.text.trim());
    expect(text.join(' ')).toContain('grown steadily across every region. Costs were');
    expect(text.at(-1)).toBe('Another paragraph.');
    expect(Math.max(...lines.map(l => l.rightEdge))).toBeLessThan(612 - 60);
    expect(lines.find(l => l.text.includes('Another'))!.baseline).toBeCloseTo(640, 3);
  });

  it('does not pour a list item into the heading below it', () => {
    const { lines } = edit(
      at(72, 700, '-') + at(90, 700, 'Cut page load time by thirty eight percent through careful caching and profiling work') +
      at(72, 684, 'Software Engineer'),
      'Cut page', 'We Cut page load time by thirty eight percent through careful caching and profiling work');
    expect(lines.find(l => Math.abs(l.baseline - 684) < 1)!.text.trim()).toBe('Software Engineer');
  });

  it('moves an underline with its word but leaves table rules alone', () => {
    const { result } = edit(
      at(72, 700, 'Name') + '72 698 29.35 0.6 re f\n60 690 400 0.6 re f\n', 'Name', 'Full Name');
    const rects = parseContentStream(result.bytes).filter(i => i.operator === 're').map(i => (i.operands as PDFNumber[]).map(o => o.value));
    expect(rects[0][0] + rects[0][2]).toBeGreaterThan(110);
    expect(rects[1]).toEqual([60, 690, 400, 0.6]);
  });

  it('keeps text drawn after the edited operator where it was', () => {
    const { before, after } = edit('BT /F1 12 Tf 72 700 Td (First) Tj 0 -14 Td (Second) Tj 14 TL T* (Third) Tj ET', 'First', 'First line');
    for (const word of ['Second', 'Third']) {
      const [a, b] = [before, after].map(runs => runs.find(r => r.text.includes(word))!);
      expect([b.x, b.y]).toEqual([a.x, a.y]);
    }
  });

  it('embeds a matching font for letters the document cannot draw', () => {
    const { result, after } = edit(at(72, 700, 'Price'), 'Price', 'Price Łódź');
    expect(result.missing).toEqual([]);
    expect(after.map(r => r.text).join('')).toBe('Price Łódź');
  });

  it('shapes typed Hindi and records its text', () => {
    const { result, out, after } = edit(at(72, 700, 'Name:'), 'Name', 'Name: क्षेत्र');
    expect(result.missing).toEqual([]);
    expect(out).toContain('/ActualText');
    expect(after.map(r => r.text).join('')).toBe('Name: क्षेत्र');
    // The conjunct joins: fewer glyphs than code points.
    const shaped = after.flatMap(r => r.glyphs).filter(g => g.actualText);
    expect(shaped.length).toBeLessThan([...'क्षेत्र'].length);
  });

  it('empties the line when all text is deleted', () => {
    const { after } = edit(at(72, 700, 'Remove me') + at(72, 680, 'Keep me'), 'Remove', '');
    expect(after.map(r => r.text).join('')).toBe('Keep me');
  });
});

describe('inlineTextForms', () => {
  it('moves form text into the page at the same place, renaming clashing fonts', async () => {
    const { page, objects } = makePage(`${at(72, 600, 'Body')}q 1 0 0 1 10 20 cm /Fm0 Do Q\n`);
    const bold = new PDFDict([['Type', new PDFName('Font')], ['Subtype', new PDFName('Type1')], ['BaseFont', new PDFName('Helvetica-Bold')]]);
    const content = enc(at(50, 700, 'Letterhead'));
    objects.set('9_0', new PDFStream(new PDFDict([
      ['Subtype', new PDFName('Form')], ['BBox', nums(0, 0, 612, 792)], ['Matrix', nums(1, 0, 0, 1, 5, 5)],
      ['Resources', new PDFDict([['Font', new PDFDict([['F1', bold]])]])],
    ]), content, content));
    page.resources.set('XObject', new PDFDict([['Fm0', new PDFRef(9, 0)]]));
    expect(await inlineTextForms(page, objects)).toBe(true);
    const bytes = (objects.get('2_0') as PDFStream).getBytes();
    const run = interpretPage(bytes, page, objects).textRuns.find(r => r.text === 'Letterhead')!;
    expect([run.x, run.y]).toEqual([65, 725]);
    expect(run.fontName).not.toBe('F1');
  });

  it('takes forms nothing draws any more off the list, and only those', async () => {
    const { page, objects } = makePage('/Fm0 Do /Pic Do\n');
    const form = (text: string) => { const c = enc(text); return new PDFStream(new PDFDict([['Subtype', new PDFName('Form')], ['BBox', nums(0, 0, 612, 792)], ['Resources', new PDFDict([['Font', page.resources.get('Font')!]])]]), c, c); };
    objects.set('9_0', form(at(50, 700, 'Chart label')));
    objects.set('10_0', form('0 0 10 10 re f'));
    const list = new PDFDict([['Fm0', new PDFRef(9, 0)], ['Pic', new PDFRef(10, 0)]]);
    page.resources.set('XObject', list);
    await inlineDocumentForms({ pages: [page], objects });
    expect([...list.entries()].map(([k]) => k)).toEqual(['Pic']);

    // Another form still draws it, so it stays.
    const other = makePage('/Fm0 Do\n');
    other.objects.set('9_0', form(at(50, 700, 'Chart label')));
    const shared = new PDFDict([['Fm0', new PDFRef(9, 0)]]);
    other.page.resources.set('XObject', shared);
    const user = enc('/Fm0 Do');
    other.objects.set('11_0', new PDFStream(new PDFDict([['Subtype', new PDFName('Form')], ['Resources', new PDFDict([['XObject', shared]])]]), user, user));
    await inlineDocumentForms({ pages: [other.page], objects: other.objects });
    expect(shared.has('Fm0')).toBe(true);
  });
});
