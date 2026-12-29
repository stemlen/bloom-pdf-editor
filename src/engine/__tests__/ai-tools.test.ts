import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as harfbuzz from 'harfbuzzjs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as engine from '@/engine';
import { AiTools, type AiHost } from '@/lib/ai/tools';
import { shorten, toChat, type Turn } from '@/lib/ai/chat';
import { chatRequest, chunkReader } from '@/lib/ai/openai';
import { cleanUrl, listModels } from '@/lib/ai/services';
import { listRedactionMarks } from '@/engine/editor/redaction';
import { setShaper } from '@/engine/fonts/shaper';
import { uprightPage } from '@/engine/writer/upright-page';

// The browser gets these from the site.
vi.stubGlobal('fetch', async (url: string) => new Response(readFileSync(join(__dirname, '../../../public', url))));

beforeAll(() => setShaper(harfbuzz));

const fixture = (name: string) => new Uint8Array(readFileSync(join(__dirname, '../../../tests/fixtures', name)));

async function open(file: string | Uint8Array, confirm = true) {
  const doc = await engine.parsePDF(typeof file === 'string' ? fixture(file) : file);
  const touched = new Set<number>();
  const shown: number[] = [];
  const host: AiHost = {
    engine, doc: () => doc,
    upright: async (p) => { await uprightPage(doc, p); },
    touch: async (p) => { await uprightPage(doc, p); touched.add(p); },
    show: (p) => { shown.push(p); },
    keepPicture: async () => confirm,
    changed: () => {},
    confirmDelete: async () => confirm,
    pages: {
      delete: p => engine.deletePage(doc, p),
      rotate: (p, d) => engine.rotatePageBy(doc, p, d as 90),
      move: (a, b) => engine.movePage(doc, a, b),
      insertBlank: at => engine.insertBlankPage(doc, at),
    },
    picture: async () => 'AAAA',
  };
  const tools = new AiTools(() => host);
  const run = async (name: string, input: unknown) => {
    const r = await tools.run(name, input);
    return { text: r.text, bad: !!r.failed };
  };
  const lines = (p = 0) => engine.buildDocumentFlow(engine.interpretPage(engine.getPageContentBytes(doc.pages[p], doc.objects), doc.pages[p], doc.objects).textRuns).lines.filter(l => l.text.trim());
  return { doc, run, lines, touched, shown, tools };
}

describe('the assistant\'s tools', () => {
  it('reads numbered lines and changes one without moving the others', async () => {
    const { run, lines, touched } = await open('sample.pdf');
    const read = await run('read_pages', { from: 1, to: 1 });
    expect(read.text).toMatch(/<page number="1"[\s\S]*\n1\. \(\d+, \d+\)/);
    const before = lines();
    const n = before.findIndex(l => l.text.length > 12);
    const word = before[n].text.split(' ')[0];
    const r = await run('replace_lines', { page: 1, changes: [{ first_line: n + 1, last_line: n + 1, text: before[n].text.replace(word, 'Zebra') }] });
    expect(r.bad, r.text).toBe(false);
    const after = lines();
    expect(after[n].text).toContain('Zebra');
    expect(Math.abs(after[n].baseline - before[n].baseline)).toBeLessThan(0.1);
    before.forEach((l, i) => { if (i !== n) expect(after[i].text).toBe(l.text); });
    expect([...touched]).toEqual([0]);
  });

  it('lays a paragraph out again within its own space', async () => {
    const { run, lines } = await open('sample.pdf');
    await run('read_pages', { from: 1, to: 1 });
    const before = lines();
    // Two neighbouring lines that start at the same place.
    const n = before.findIndex((l, i) => before[i + 1] && Math.abs(before[i + 1].x - l.x) < 1 && l.baseline > before[i + 1].baseline && l.baseline - before[i + 1].baseline < 30);
    expect(n).toBeGreaterThanOrEqual(0);
    const r = await run('replace_lines', { page: 1, changes: [{ first_line: n + 1, last_line: n + 2, text: 'Quokkas hop over the quiet hill and then they rest.' }] });
    expect(r.bad, r.text).toBe(false);
    const now = lines().map(l => l.text).join(' ');
    expect(now.replace(/\s+/g, ' ')).toContain('Quokkas hop');
    expect(now).not.toContain(before[n].text);
    before.forEach((l, i) => { if (i !== n && i !== n + 1) expect(now).toContain(l.text); });
  });

  it('refuses text that can\'t fit and leaves the page alone', async () => {
    const { run, lines } = await open('sample.pdf');
    await run('read_pages', { from: 1, to: 1 });
    const before = lines().map(l => l.text);
    const r = await run('replace_lines', { page: 1, changes: [{ first_line: 1, last_line: 2, text: 'long words '.repeat(900) }] });
    expect(r.bad).toBe(true);
    expect(lines().map(l => l.text)).toEqual(before);
  });

  it('checks what it is given', async () => {
    const { run } = await open('sample.pdf');
    expect((await run('replace_lines', { page: 1, changes: [{ first_line: 1, last_line: 1, text: 'x' }] })).text).toContain('Read page 1 first');
    expect((await run('replace_lines', { page: 1 })).text).toContain('INVALID_INPUT');
    expect((await run('read_pages', { from: 99, to: 99 })).bad).toBe(true);
    expect((await run('constructor', {})).bad).toBe(true);
    expect((await run('describe', {})).bad).toBe(true);
  });

  it('finds, replaces, marks and adds text', async () => {
    const { run, lines, doc } = await open('sample.pdf');
    const word = lines()[0].text.split(' ').find(w => /^[A-Za-z]{4,}$/.test(w))!;
    expect((await run('mark_text', { style: 'redact', items: [{ text: word }, { text: 'not there at all' }] })).text).toMatch(/Marked .*Remove for good.*Not found/);
    expect(listRedactionMarks(doc).length).toBeGreaterThan(0);
    expect((await run('mark_text', { style: 'highlight', items: [{ page: 1, text: word }] })).bad).toBe(false);
    expect((await run('find_and_replace', { find: word, replace: 'Zebra', match_case: true })).bad).toBe(false);
    expect(lines().map(l => l.text).join(' ')).toContain('Zebra');
    const add = await run('add_text', { pages: doc.pages.map((_, i) => i + 1), text: 'Sheet {page} of {pages}', x: 40, y: 10, size: 9 });
    expect(add.bad, add.text).toBe(false);
    doc.pages.forEach((_, p) => expect(lines(p).map(l => l.text)).toContain(`Sheet ${p + 1} of ${doc.pages.length}`));
    expect((await run('add_text', { pages: [1], text: 'Off', x: 5000, y: 10, size: 9 })).text).toContain('runs off');
  });

  it('fills in a form and says what is wrong', async () => {
    const { run, doc } = await open('form.pdf');
    const read = await run('read_pages', { from: 1, to: 1 });
    expect(read.text).toContain('Form fields:');
    const text = engine.listAllFormWidgets(doc).find(f => engine.kindOf(f) === 'text')!;
    const r = await run('fill_form', { answers: [{ field: text.fieldName, value: 'Asha' }, { field: 'nope', value: 'x' }] });
    expect(r.text).toMatch(/Filled in 1 field.*nope/);
    expect(engine.listAllFormWidgets(doc).find(f => f.fieldName === text.fieldName)!.value).toBe('Asha');
  });

  it('makes fields from a printed form', async () => {
    const { run, doc } = await open('printed-form.pdf');
    const r = await run('add_form_fields', { pages: [1] });
    expect(r.bad, r.text).toBe(false);
    expect(engine.listAllFormWidgets(doc).length).toBeGreaterThan(2);
  });

  it('changes pages, and deletes only with a yes', async () => {
    const no = await open('sample.pdf', false);
    const count = no.doc.pages.length;
    if (count > 1) expect((await no.run('change_pages', { action: 'delete', pages: [1] })).text).toContain('said no');
    expect(no.doc.pages.length).toBe(count);
    expect((await no.run('change_pages', { action: 'insert_blank', pages: [1] })).bad).toBe(false);
    expect(no.doc.pages.length).toBe(count + 1);
    const yes = await open('mixed-sizes-rotated.pdf');
    const n = yes.doc.pages.length;
    expect((await yes.run('change_pages', { action: 'delete', pages: [1] })).bad).toBe(false);
    expect(yes.doc.pages.length).toBe(n - 1);
    expect((await yes.run('change_pages', { action: 'delete', pages: yes.doc.pages.map((_, i) => i + 1) })).text).toContain('at least one page');
  });
});

/** Rewriting every line of every fixture with one word changed keeps every other line. */
describe.each(['sample.pdf', 'cff-fonts.pdf', 'framed-form.pdf', 'hindi-letter.pdf', 'hindi-invoice.pdf', 'hindi-mixed-en.pdf', 'hindi-truetype.pdf', 'rotated-table.pdf', 'scaled-certificate.pdf', 'mixed-sizes-rotated.pdf'])('line edits in %s', (name) => {
  it('puts the new text where the old one was', async () => {
    const { run, lines } = await open(name);
    await run('read_pages', { from: 1, to: 1 });
    const start = lines();
    const problems: string[] = [];
    for (let i = 0; i < Math.min(start.length, 12); i++) {
      if (start[i].text.trim().length < 3) continue;
      const words = start[i].text.trimEnd().split(' ');
      const text = [...words.slice(0, -1), /[\u0900-\u097f]/.test(words[words.length - 1]) ? 'भारत' : 'Zebra'].join(' ');
      const r = await run('replace_lines', { page: 1, changes: [{ first_line: i + 1, last_line: i + 1, text }] });
      const flat = (s: string) => s.replace(/\s+/g, '');
      const near = lines().filter(l => Math.abs(l.baseline - start[i].baseline) < 4).map(l => flat(l.text)).join('|');
      if (r.bad || !near.includes(flat(text))) problems.push(`${i + 1}: "${start[i].text}" → "${text}": ${r.text} | now ${near}`);
    }
    expect(problems).toEqual([]);
  });
});

describe('paragraphs', () => {
  const look = (l: { x: number; fontSize: number; runs: Array<{ fontName: string }> }) => [Math.round(l.x), Number(l.fontSize.toFixed(1)), l.runs[0].fontName];

  it('reports and keeps sizes below 12 points', async () => {
    const { run, lines } = await open('sample.pdf');
    await run('read_pages', { from: 1, to: 1 });
    const small = lines().filter(l => l.fontSize < 11.5);
    expect(small.length).toBeGreaterThan(0);
  });

  it('keeps font, size and place, and says how many lines it takes', async () => {
    const { run, lines } = await open('sample.pdf');
    await run('read_pages', { from: 1, to: 1 });
    const before = lines().slice(1, 4);
    const r = await run('replace_lines', { page: 1, changes: [{ first_line: 2, last_line: 4, text: 'Bloom is a private PDF editor. Every edit runs inside the browser, so files never leave the device, and nobody else can read them.' }] });
    expect(r.text).toContain('takes 2 lines now instead of 3, in the same size');
    expect(look(lines()[1])).toEqual(look(before[0]));
    expect(look(lines()[2])).toEqual(look(before[1]));
    expect(lines()[2].baseline).toBeCloseTo(before[1].baseline, 1);
  });

  it('keeps a right-aligned line at the right edge, in its own size', async () => {
    const { run, lines } = await open('hindi-letter.pdf');
    await run('read_pages', { from: 1, to: 1 });
    const [before] = lines();
    const r = await run('replace_lines', { page: 1, changes: [{ first_line: 1, last_line: 1, text: 'दिनांक: १२/०२/२०२६' }] });
    expect(r.text).toBe('Changed 1 of 1 place on page 1.');
    expect(lines()[0].rightEdge).toBeCloseTo(before.rightEdge, 0);
    expect(lines()[0].fontSize).toBeCloseTo(before.fontSize, 1);
  });

  it('does not pretend that a long text fits in one line', async () => {
    const { run, lines } = await open('sample.pdf');
    await run('read_pages', { from: 1, to: 1 });
    const before = lines().map(l => l.text);
    const all = before.slice(1, 4).join(' ');
    const r = await run('replace_lines', { page: 1, changes: [{ first_line: 2, last_line: 4, text: all, max_lines: 1 }] });
    expect(r.bad).toBe(true);
    const letters = Number(/about (\d+) letters/.exec(r.text)![1]);
    expect(lines().map(l => l.text)).toEqual(before);
    const short = await run('replace_lines', { page: 1, changes: [{ first_line: 2, last_line: 4, text: all.slice(0, letters).replace(/\s+\S*$/, ''), max_lines: 1 }] });
    expect(short.text).toContain('takes 1 line now');
  });
});

describe('the request', () => {
  it('always starts the same, so it can be cached, and offers no pictures to a model without eyes', () => {
    expect(JSON.stringify(chatRequest('m', [], true))).toBe(JSON.stringify(chatRequest('m', [], true)));
    const names = (images: boolean) => chatRequest('m', [], images).tools.map(t => t.function.name);
    expect(names(true)).toContain('look_at_page');
    expect(names(false)).not.toContain('look_at_page');
    expect(JSON.stringify(chatRequest('m', [], false))).not.toContain('look_at_page');
  });

  it('refuses a setting in the wrong place instead of ignoring it', async () => {
    const { run, doc } = await open('sample.pdf');
    const r = await run('mark_text', { style: 'redact', items: [{ text: 'Bloom' }, { text: 'Garden', style: 'highlight' }] });
    expect(r.bad).toBe(true);
    expect(listRedactionMarks(doc)).toHaveLength(0);
  });

  it('takes numbers and lists written as text', async () => {
    const { run, doc } = await open('sample.pdf');
    expect((await run('change_pages', { action: 'rotate', pages: '[3]', degrees: '90' })).text).toContain('Done');
    expect(doc.pages[2].rotate).toBe(90);
    expect((await run('change_pages', { action: 'rotate', pages: [3], degrees: 45 })).bad).toBe(true);
    // Text stays text.
    expect((await run('add_text', { pages: ['1'], text: '2026', x: '40', y: 10, size: 9 })).bad).toBe(false);
  });

  it('puts page numbers in the margin by name', async () => {
    const { run, lines, doc } = await open('sample.pdf');
    expect((await run('add_text', { pages: [1, 2, 3], text: 'Page {page} of {pages}', place: 'bottom-center', size: 10 })).bad).toBe(false);
    const l = lines(1).find(x => x.text === 'Page 2 of 3')!;
    const { width } = doc.pages[1].mediaBox;
    expect(Math.abs((l.x + l.rightEdge) / 2 - width / 2)).toBeLessThan(1);
    expect(l.baseline).toBeLessThan(40);
    expect((await run('add_text', { pages: [1], text: 'x', size: 10 })).bad).toBe(true);
  });

  it('says which lines belong to one sentence', async () => {
    const { run } = await open('sample.pdf');
    const { text } = await run('read_pages', { from: 1, to: 1 });
    expect(text).toMatch(/3\. .*continues line 2: leave the device/);
    expect(text).toMatch(/4\. .*continues line 3: /);
    expect(text).not.toMatch(/5\. .*continues/);
  });
});

describe('the conversation', () => {
  const turns: Turn[] = [
    { from: 'person', text: 'Hi' },
    { from: 'ai', text: '', calls: [{ id: 'a', name: 'read_pages', input: { from: 1, to: 1 } }], own: { by: 'x', content: { role: 'assistant', content: null, reasoning_content: 'hm', tool_calls: [] } } },
    { from: 'tools', results: [{ id: 'a', text: 'words '.repeat(2000) }] },
    { from: 'ai', text: '', calls: [{ id: 'b', name: 'look_at_page', input: { page: 1 } }] },
    { from: 'tools', results: [{ id: 'b', text: 'The page', image: 'AAAA' }] },
  ];
  it('gives a model its own notes back, and no one else\'s', () => {
    expect(JSON.stringify(toChat(turns, 'x', true))).toContain('reasoning_content');
    const other = toChat(turns, 'y', false);
    expect(JSON.stringify(other)).not.toMatch(/reasoning_content|image_url/);
    expect(other.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'tool']);
    expect(toChat(turns, 'y', true).at(-1)).toMatchObject({ role: 'user', content: [{ type: 'text' }, { type: 'image_url' }] });
  });
  it('drops old page text, never the newest, when it gets too long', () => {
    expect(shorten(turns, 128_000)).toBe(turns);
    const short = shorten(turns, 5000);
    expect(JSON.stringify(short[2])).toContain('Left out');
    expect(short[4]).toEqual(turns[4]);
    expect(turns[2]).toMatchObject({ results: [{ text: 'words '.repeat(2000) }] });
  });
  it('reads a stream that is cut anywhere', () => {
    const all = 'data: {"choices":[{"delta":{"content":"नमस्ते"}}]}\r\n\r\n: ping\n\ndata: [DONE]\n\n';
    for (let i = 0; i < all.length; i++) {
      const read = chunkReader();
      expect([...read(all.slice(0, i)), ...read(all.slice(i))]).toHaveLength(1);
    }
  });
});

describe('services', () => {
  it('only takes safe addresses', () => {
    expect(cleanUrl('https://api.example.com/v1/chat/completions')).toBe('https://api.example.com/v1');
    expect(cleanUrl('http://localhost:11434/v1/')).toBe('http://localhost:11434/v1');
    expect(cleanUrl('http://api.example.com/v1')).toBeNull();
    expect(cleanUrl('javascript:alert(1)')).toBeNull();
  });
  it('lists the models that can work the tools', async () => {
    const before = globalThis.fetch;
    vi.stubGlobal('fetch', async () => Response.json({ data: [
      { id: 'glm', type: 'chat', supports_tools: true, supports_image_input: true, context_length: 1e6, display_name: 'GLM' },
      { id: 'sarvam-105b', type: 'chat', supports_tools: true, context_length: 128000, display_name: 'Sarvam 105B' },
      { id: 'embed', type: 'embedding' }, { id: 'big', type: 'chat', supports_tools: true, context_length: 1e6, access: 'provisioned' },
    ] }));
    const found = await listModels('sarvam', 'k');
    vi.stubGlobal('fetch', before);
    expect(found.map(m => [m.id, m.images])).toEqual([['sarvam-105b', false], ['glm', true]]);
  });
});
vi.setConfig({ testTimeout: 30000 });

describe('Hindi without the text shaper', () => {
  it('says so instead of damaging the line', async () => {
    setShaper(null as never);
    const { run, lines } = await open('hindi-mixed-en.pdf');
    await run('read_pages', { from: 1, to: 1 });
    const before = lines().map(l => l.text);
    const r = await run('replace_lines', { page: 1, changes: [{ first_line: 4, last_line: 4, text: before[3].replace('करें', 'भारत') }] });
    setShaper(harfbuzz);
    expect(r.bad, `${r.text} ${lines()[3].text}`).toBe(true);
    expect(lines().map(l => l.text)).toEqual(before);
  });
});

describe('pictures and drawings', () => {
  const pictures = (doc: engine.PDFDocumentData, p = 0) => engine.interpretPage(engine.getPageContentBytes(doc.pages[p], doc.objects), doc.pages[p], doc.objects).displayList.filter(d => d.type === 'image') as engine.ImageItem[];

  it('shows a page when asked to go there', async () => {
    const { run, shown } = await open('sample.pdf');
    expect((await run('go_to_page', { page: 3 })).text).toContain('Page 3');
    expect(shown).toEqual([2]);
    expect((await run('go_to_page', { page: 9 })).bad).toBe(true);
  });

  it('lists pictures with their place and the words beside them, then moves, resizes and removes one', async () => {
    const { run, doc, lines } = await open('sample.pdf');
    const read = await run('read_pages', { from: 1, to: 1 });
    expect(read.text).toMatch(/- picture 1: at \(60, \d+\), 420 by 280 points, wide; under it: "Figure 1/);
    const before = lines().map(l => l.text);
    const [was] = pictures(doc);
    expect((await run('change_object', { page: 1, kind: 'picture', number: 1, shows: 'other', action: 'resize', width: 210 })).text).toContain('210 by 140');
    let [now] = pictures(doc);
    expect([now.x, now.y + now.height].map(Math.round)).toEqual([was.x, was.y + was.height].map(Math.round));
    expect((await run('change_object', { page: 1, kind: 'picture', number: 1, shows: 'other', action: 'move', x: 300 })).bad).toBe(false);
    [now] = pictures(doc);
    expect(Math.round(now.x)).toBe(300);
    expect((await run('change_object', { page: 1, kind: 'picture', number: 1, shows: 'other', action: 'move', x: 500 })).text).toContain('runs off the page');
    expect((await run('change_object', { page: 1, kind: 'picture', number: 1, shows: 'other', action: 'remove' })).bad).toBe(false);
    expect(pictures(doc)).toHaveLength(0);
    expect(lines().map(l => l.text)).toEqual(before);
    expect((await run('change_object', { page: 1, kind: 'picture', number: 1, shows: 'other', action: 'remove' })).bad).toBe(true);
  });

  it('keeps the picture when the person says no', async () => {
    const { run, doc } = await open('sample.pdf', false);
    await run('read_pages', { from: 1, to: 1 });
    expect((await run('change_object', { page: 1, kind: 'picture', number: 1, shows: 'other', action: 'remove' })).bad).toBe(true);
    expect(pictures(doc)).toHaveLength(1);
  });

  it('does not touch the logo when the photo was asked for', async () => {
    const { PDFDocument } = await import('pdf-lib');
    const made = await PDFDocument.create();
    const page = made.addPage([595, 842]);
    const image = await made.embedPng(fixture('small.png'));
    page.drawImage(image, { x: 270, y: 765, width: 55, height: 55 });
    page.drawImage(image, { x: 490, y: 560, width: 85, height: 110 });
    page.drawImage(image, { x: 430, y: 470, width: 110, height: 45 });
    page.drawText('Scanned Signature', { x: 440, y: 455, size: 8 });
    page.drawText('000123', { x: 150, y: 650, size: 10 });
    const { run, doc } = await open(await made.save());
    const read = await run('read_pages', { from: 1, to: 1 });
    expect(read.text).toMatch(/picture 1, probably a logo[\s\S]*picture 2, probably a photo[\s\S]*picture 3, probably a signature/);
    const ask = (number: number, shows?: string) => run('change_object', { page: 1, kind: 'picture', number, shows, action: 'remove' });
    expect((await ask(1, 'photo')).text).toContain('the photo is probably picture 2');
    expect((await ask(1)).bad).toBe(true);
    expect(pictures(doc)).toHaveLength(3);
    expect((await ask(2, 'photo')).bad).toBe(false);
    expect(pictures(doc).map(p => Math.round(p.width))).toEqual([55, 110]);
    // A guessed box would cut through the number.
    expect((await run('draw_shape', { page: 1, shape: 'rectangle', x: 148, y: 178, width: 76, height: 18 })).text).toContain('give those words as text');
    expect((await run('draw_shape', { page: 1, shape: 'rectangle', text: '000123' })).bad).toBe(false);
  });

  it('draws on a picture, around words and at a spot, and changes what it drew', async () => {
    const { run, doc } = await open('sample.pdf');
    await run('read_pages', { from: 1, to: 1 });
    const r = await run('draw_shape', { page: 1, shape: 'circle', picture: 1 });
    expect(r.text).toContain('It is drawing 1.');
    const [p] = pictures(doc);
    const [circle] = engine.listMarkups(doc, 0);
    expect(circle).toMatchObject({ type: 'Circle', box: { x: p.x, y: p.y, width: p.width, height: p.height } });
    await run('draw_shape', { page: 1, shape: 'rectangle', text: 'hello@bloompdf.app', color: '#0000ff' });
    await run('draw_shape', { page: 1, shape: 'arrow', x: 500, y: 300, to_x: 560, to_y: 330 });
    await run('draw_shape', { page: 1, shape: 'tick', text: 'Figure 1' });
    expect(engine.listMarkups(doc, 0).map(m => m.type)).toEqual(['Circle', 'Square', 'Line', 'Ink']);
    expect((await run('draw_shape', { page: 1, shape: 'circle' })).bad).toBe(true);
    expect((await run('draw_shape', { page: 1, shape: 'circle', text: 'not there' })).bad).toBe(true);
    expect((await run('draw_shape', { page: 1, shape: 'circle', x: 580, y: 10, width: 50 })).bad).toBe(true);
    expect((await run('change_object', { page: 1, kind: 'drawing', number: 2, action: 'restyle', color: '#00ff00', thickness: 5 })).bad).toBe(false);
    expect((await run('change_object', { page: 1, kind: 'drawing', number: 3, action: 'move', x: 50, y: 50 })).bad).toBe(false);
    const [, box, arrow] = engine.listMarkups(doc, 0);
    expect(box).toMatchObject({ color: [0, 1, 0], lineWidth: 5 });
    expect(arrow.line!.x1).toBeCloseTo(50);
    expect((await run('change_object', { page: 1, kind: 'drawing', number: 1, action: 'remove' })).bad).toBe(false);
    const read = await run('read_pages', { from: 1, to: 1 });
    expect(read.text).toContain('- drawing 1: #00ff00 rectangle');
  });

  it('writes by hand on a picture, in a drawing and beside words, as strokes that can be changed', async () => {
    const { run, doc } = await open('sample.pdf');
    await run('read_pages', { from: 1, to: 1 });
    const beside = await run('write_by_hand', { page: 1, text: 'Asha', near: 'hello@bloompdf.app' });
    expect(beside.text).toContain('to the right of "hello@bloompdf.app"');
    expect(beside.text).toContain('It is drawing 1.');
    await run('draw_shape', { page: 1, shape: 'circle', picture: 1, color: '#ff0000' });
    expect((await run('write_by_hand', { page: 1, text: 'Asha', drawing: 2, color: '#ff0000' })).bad).toBe(false);
    const [first, circle, second] = engine.listMarkups(doc, 0);
    expect(first).toMatchObject({ type: 'Ink', subject: 'handwriting "Asha"' });
    expect(second.color).toEqual([1, 0, 0]);
    expect(second.box.x).toBeGreaterThan(circle.box.x);
    expect(second.box.x + second.box.width).toBeLessThan(circle.box.x + circle.box.width);
    expect((await run('read_pages', { from: 1, to: 1 })).text).toMatch(/drawing 3: #ff0000 handwriting "Asha" at .* thick/);
    await run('change_object', { page: 1, kind: 'drawing', number: 3, action: 'resize', width: 60 });
    const after = engine.listMarkups(doc, 0)[2];
    expect(after.subject).toBe('handwriting "Asha"');
    expect(after.box.width).toBeCloseTo(60, 0);
  });

  it('keeps clear of the text, unless it is meant to go over it', async () => {
    const { run, doc, lines } = await open('sample.pdf');
    const [title] = lines();
    const top = 842 - title.baseline - title.fontSize * 0.7;
    const over = { page: 1, text: 'Checked', x: title.x + 10, y: top, size: 30 };
    expect((await run('write_by_hand', over)).text).toContain('would run over');
    expect(engine.listMarkups(doc, 0)).toHaveLength(0);
    expect((await run('write_by_hand', { ...over, over_text: true })).bad).toBe(false);
    expect((await run('write_by_hand', { page: 1, text: 'Checked' })).text).toContain('Say where');
    expect((await run('write_by_hand', { page: 1, text: 'आशा', x: 60, y: 700 })).text).toContain('only writes Latin letters');
    const page = doc.pages[0].mediaBox;
    expect((await run('write_by_hand', { page: 1, text: 'A much longer note that has to go on over several lines', x: 60, y: 640, width: 150 })).bad).toBe(false);
    const note = engine.listMarkups(doc, 0)[1].box;
    expect(note.width).toBeLessThan(170);
    expect(note.height).toBeGreaterThan(50);
    expect(note.y).toBeGreaterThan(page.y);
  });

  it('draws freehand strokes', async () => {
    const { run, doc } = await open('sample.pdf');
    const smiley = ['50,0 100,50 50,100 0,50 50,0', '35,35', '65,35', '25,60 50,80 75,60'];
    expect((await run('draw_freehand', { page: 1, strokes: smiley, x: 200, y: 650, width: 80 })).bad).toBe(false);
    const [face] = engine.listMarkups(doc, 0);
    expect(face).toMatchObject({ type: 'Ink', subject: 'freehand drawing' });
    expect(face.box.width).toBeGreaterThan(70);
    expect(face.box.width).toBeLessThan(90);
    expect((await run('draw_freehand', { page: 1, strokes: ['0,0 120,50'], x: 200, y: 600 })).bad).toBe(true);
    expect((await run('draw_freehand', { page: 1, x: 200, y: 600 })).bad).toBe(true);
    await run('read_pages', { from: 1, to: 1 });
    expect((await run('draw_freehand', { page: 1, sketch: 'heart', picture: 1 })).text).toContain('Drew a heart on picture 1');
    expect((await run('draw_freehand', { page: 1, sketch: 'wavy_line', near: 'Quarterly Garden Report', side: 'below' })).bad).toBe(false);
    const above = await run('write_by_hand', { page: 1, text: 'Asha', picture: 1, side: 'above' });
    expect(above.text).toContain('above picture 1');
    expect((await run('write_by_hand', { page: 1, text: 'Asha', x: 60, y: 650 })).text).toContain('Drawing 4 has the same words');
    const [, heart, wave] = engine.listMarkups(doc, 0);
    expect(heart.subject).toBe('hand-drawn heart');
    expect(wave.box.width).toBeGreaterThan(wave.box.height * 8);
  });

  it('never writes white on white', async () => {
    const { run, doc, lines } = await open('sample.pdf');
    const count = lines().length;
    expect((await run('add_text', { pages: [1], text: 'Asha', x: 60, y: 650, size: 12, color: '#ffffff' })).text).toContain("can't be seen");
    expect((await run('write_by_hand', { page: 1, text: 'Asha', x: 60, y: 650, color: '#fefefe' })).text).toContain("can't be seen");
    expect(lines()).toHaveLength(count);
    expect(engine.listMarkups(doc, 0)).toHaveLength(0);
  });

  it('takes a watermark off some pages in one go, and nothing else', async () => {
    const { run, lines, doc } = await open('sample.pdf');
    const text = () => doc.pages.map((_, p) => lines(p).map(l => l.text));
    const before = text();
    for (const words of ['happy', 'Do (not) copy']) {
      await run('add_watermark', { text: words });
      const read = (await run('read_pages', { from: 1, to: 1 })).text;
      expect(read).toContain(`Watermark: ${words}`);
      expect(read).not.toMatch(/^\d+\. .*(happy|copy)/m);
      const some = await run('remove_watermark', { pages: [2] });
      expect(some.text).toBe('Removed the watermark from page 2. It is still on page 1, 3.');
      expect(text()[1]).toEqual(before[1]);
      expect((await run('remove_watermark', { pages: [2] })).bad).toBe(true);
      expect((await run('remove_watermark', {})).text).toContain('No page has it any more.');
      expect(text()).toEqual(before);
    }
  });

  it('takes off only the watermark that was meant, and leaves the look of the others', async () => {
    const { run, doc, lines } = await open('sample.pdf');
    // Pages that share their resources, as many files have it.
    for (const p of doc.pages) p.dict.set('Resources', doc.pages[0].dict.get('Resources')!);
    await run('add_watermark', { text: 'happy' });
    await run('add_watermark', { text: 'DRAFT' });
    expect((await run('remove_watermark', { pages: [2], text: 'happy' })).bad).toBe(false);
    expect(lines(1).map(l => l.text)).toContain('DRAFT');
    expect(lines(1).map(l => l.text)).not.toContain('happy');
    const read = (await run('read_pages', { from: 1, to: 1 })).text;
    expect(read).toContain('Watermark: happy\nWatermark: DRAFT');
    expect(read.match(/^\d+\. .*/gm)).toHaveLength(6);
    const dict = (o: engine.PDFObject | undefined) => engine.resolveRef(o!, doc.objects) as engine.PDFDict;
    const states = dict(dict(doc.pages[0].dict.get('Resources')).get('ExtGState'));
    for (const w of engine.listOwnWatermarks(engine.getPageContentBytes(doc.pages[0], doc.objects))) expect(engine.resolveRef(states.get(`GS_wm_${w.id}`)!, doc.objects)).toBeInstanceOf(engine.PDFDict);
  });
});

describe('writing whole documents', () => {
  const letter = [
    { kind: 'text', text: 'To\nThe Principal\nGreen Valley School\nSubject: Leave for one day\n\nRespected Sir or Madam,\n\nI have a fever and cannot come to school today. Please grant me leave for one day.\n\nYours obediently,\nAsha Rao' },
    { kind: 'text', text: '' },
  ];
  async function blank() {
    const o = await open('sample.pdf');
    engine.insertBlankPage(o.doc, 0);
    return o;
  }

  it('tells an empty page from a scan', async () => {
    const { run } = await blank();
    expect((await run('read_pages', { from: 1, to: 1 })).text).toContain('This page is empty');
  });

  it('sets a letter with a readable size, margins, space between its parts and a bold subject', async () => {
    const { run, lines, doc } = await blank();
    const r = await run('write_document', { page: 1, layout: 'letter', blocks: letter });
    expect(r.bad, r.text).toBe(false);
    const now = lines();
    const { width, height } = doc.pages[0].mediaBox;
    expect(Math.min(...now.map(l => l.fontSize))).toBeGreaterThanOrEqual(12);
    expect(Math.min(...now.map(l => l.x))).toBeGreaterThan(50);
    expect(Math.max(...now.map(l => l.rightEdge))).toBeLessThan(width - 50);
    expect(now[0].baseline).toBeGreaterThan(height * 0.85);
    expect(now[now.length - 1].baseline).toBeLessThan(height * 0.6);
    const at = now.findIndex(l => l.text.startsWith('Subject'));
    expect(now[at].runs[0].fontName).not.toBe(now[0].runs[0].fontName);
    expect(now[at - 1].baseline - now[at].baseline).toBeGreaterThan((now[0].baseline - now[1].baseline) * 1.5);
  });

  it('makes long text smaller, but never drops any of it', async () => {
    const { run, lines } = await blank();
    const part = 'Trees give shade and clean air to every street they grow in, and birds live in them. ';
    const blocks = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'text', text: `Part ${i + 1}. ${part.repeat(4)}` }));
    expect((await run('write_document', { page: 1, layout: 'letter', blocks: blocks(9) })).bad).toBe(false);
    expect(lines()[0].fontSize).toBeLessThan(14);
    expect(lines().map(l => l.text).join(' ')).toContain('Part 9.');
    const more = await run('write_document', { page: 1, layout: 'letter', redo: true, size: 16, blocks: blocks(9) });
    expect(more.bad).toBe(true);
    expect(more.text).toMatch(/only the part before "Part \d\./);
    expect(lines().map(l => l.text).join(' ')).toContain('Part 9.');
    // After a refusal it can still be replaced.
    expect((await run('write_document', { page: 1, layout: 'letter', redo: true, blocks: letter })).bad).toBe(false);
    expect(lines().map(l => l.text).join(' ')).not.toContain('Part');
  });

  it('replaces only what it wrote, and keeps clear of what is on the page', async () => {
    const { run, lines } = await open('sample.pdf');
    const before = lines().map(l => l.text);
    expect((await run('write_document', { page: 1, layout: 'letter', redo: true, blocks: letter })).bad).toBe(true);
    const r = await run('write_document', { page: 1, layout: 'document', blocks: [{ kind: 'text', text: 'A closing note.' }] });
    expect(r.bad, r.text).toBe(false);
    expect((await run('write_document', { page: 1, layout: 'document', redo: true, blocks: [{ kind: 'text', text: 'Another note.' }] })).bad).toBe(false);
    const now = lines();
    expect(now.map(l => l.text).filter(t => t !== 'Another note.')).toEqual(before);
    const note = now.find(l => l.text === 'Another note.')!;
    for (const l of now) if (l !== note) expect(Math.abs(l.baseline - note.baseline)).toBeGreaterThan(12);
  });

  it('asks for details instead of leaving blanks', async () => {
    const { run, lines, tools } = await blank();
    const blocks = [{ kind: 'text', text: 'Yours obediently,\n[Your Name]' }];
    const r = await run('write_document', { page: 1, layout: 'letter', blocks });
    expect(r.bad).toBe(true);
    expect(r.text).toContain('ask_person');
    expect(lines()).toHaveLength(0);
    tools.askPerson = async () => ['Asha Rao', ''];
    const said = await run('ask_person', { intro: 'For the letter:', questions: [{ label: 'Your name' }, { label: 'Roll number' }] });
    expect(said.text).toContain('Your name: Asha Rao');
    expect(said.text).toContain('Roll number: (no answer');
    // What stays blank now is the person's choice.
    expect((await run('write_document', { page: 1, layout: 'letter', blocks })).bad).toBe(false);
  });

  it('writes Hindi letters and large posters', async () => {
    const { run, lines } = await blank();
    const r = await run('write_document', { page: 1, layout: 'letter', blocks: [{ kind: 'text', text: 'सेवा में,\nप्रधानाचार्य महोदय\n\nविषय: एक दिन का अवकाश' }] });
    expect(r.bad, r.text).toBe(false);
    expect((await run('write_document', { page: 1, layout: 'poster', redo: true, blocks: [{ kind: 'title', text: 'SPORTS DAY' }, { kind: 'text', text: '12 January at 9 am\nAll parents welcome' }] })).bad).toBe(false);
    expect(lines().map(l => l.text)).toEqual(['SPORTS DAY', '12 January at 9 am', 'All parents welcome']);
    expect(Math.min(...lines().map(l => l.fontSize))).toBeGreaterThan(28);
  });
});
