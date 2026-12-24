import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as harfbuzz from 'harfbuzzjs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as engine from '@/engine';
import { AiTools, type AiHost } from '@/lib/ai/tools';
import { buildRequest, costOf, TOOLS } from '@/lib/ai/request';
import { listRedactionMarks } from '@/engine/editor/redaction';
import { setShaper } from '@/engine/fonts/shaper';
import { uprightPage } from '@/engine/writer/upright-page';

// The browser gets these from the site.
vi.stubGlobal('fetch', async (url: string) => new Response(readFileSync(join(__dirname, '../../../public', url))));

beforeAll(() => setShaper(harfbuzz));

const fixture = (name: string) => new Uint8Array(readFileSync(join(__dirname, '../../../tests/fixtures', name)));

async function open(name: string, confirm = true) {
  const doc = await engine.parsePDF(fixture(name));
  const touched = new Set<number>();
  const host: AiHost = {
    engine, doc: () => doc,
    upright: async (p) => { await uprightPage(doc, p); },
    touch: async (p) => { await uprightPage(doc, p); touched.add(p); },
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
    return { text: typeof r.content === 'string' ? r.content : JSON.stringify(r.content), bad: !!r.is_error };
  };
  const lines = (p = 0) => engine.buildDocumentFlow(engine.interpretPage(engine.getPageContentBytes(doc.pages[p], doc.objects), doc.pages[p], doc.objects).textRuns).lines.filter(l => l.text.trim());
  return { doc, run, lines, touched };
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

describe('the request', () => {
  it('always starts the same, so it can be cached', () => {
    const a = buildRequest([]); const b = buildRequest([]);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    for (const t of TOOLS) expect(t.input_schema.type).toBe('object');
  });
  it('knows what a reply costs', () => {
    expect(costOf({ input_tokens: 1e6, output_tokens: 1e6 })).toBe(24);
    expect(costOf({ cache_read_input_tokens: 1e6, cache_creation_input_tokens: 1e6 })).toBeCloseTo(5.2);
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
