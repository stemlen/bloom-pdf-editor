import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeHistory, encodeHistory } from '@/lib/historyStorage';
import { saveDocumentBytes } from '@/workers/pdf/core';
import * as engine from '../index';
import { captureHistoryEntry, EditorHistory, restoreAnnotSnapshot, restoreHistoryResources } from '../editing/editor-history';

const none = { drawnPaths: [], floatingTexts: [], floatingImages: [], signatures: [] };
const text = (doc: engine.PDFDocumentData) => {
  const page = doc.pages[0];
  return engine.interpretPage(engine.getPageContentBytes(page, doc.objects), page, doc.objects).textRuns.map(r => r.text).join(' ');
};

async function edited() {
  engine.registerFallbackFace('sans', new Uint8Array(readFileSync('public/fonts/sans.ttf')));
  const doc = await engine.parsePDF(new Uint8Array(readFileSync('src/engine/__tests__/fixtures/editor/a-simple-1page.pdf')));
  const page = doc.pages[0];
  const history = new EditorHistory();
  const snap = (label: string, overlays: Parameters<typeof captureHistoryEntry>[3] = none) =>
    captureHistoryEntry(doc, 0, engine.getPageContentBytes(page, doc.objects), overlays, label);
  history.seed(snap('initial'));
  const before = text(doc);
  const word = before.match(/[A-Za-z]{5,}/)![0];
  // A letter from the bundled font: the font is only there because of the edit.
  const { newContentBytes } = engine.findAndReplace(engine.getPageContentBytes(page, doc.objects), page, doc.objects, word, 'Ωmega');
  await engine.updatePageContent(page.contentRefs, newContentBytes, doc.objects);
  history.push(snap('replace'));
  const { lines } = engine.buildDocumentFlow(engine.interpretPage(newContentBytes, page, doc.objects).textRuns);
  engine.addHighlightFromLineSelection(doc, 0, lines[1], 0, 4);
  history.push(snap('highlight', { ...none, drawnPaths: [{ id: 'p', points: [{ x: 1, y: 2 }] }], scale: 1.5 }));
  return { doc, history, before, after: text(doc) };
}

/** Out of the tab and back, as a refresh does it. */
async function refresh(doc: engine.PDFDocumentData, history: EditorHistory, maxBytes?: number) {
  const stored = structuredClone(encodeHistory(history.stacks(), doc, maxBytes));
  const again = await engine.parsePDF(await saveDocumentBytes(doc, 'session'));
  const back = new EditorHistory();
  const steps = decodeHistory(stored, again);
  if (steps) back.restore(steps);
  return { again, back, stored };
}

async function apply(doc: engine.PDFDocumentData, entries: ReturnType<EditorHistory['undoStep']>) {
  for (const e of entries!) {
    const page = doc.pages[e.pageIndex];
    await engine.updatePageContent(page.contentRefs, e.contentBytes, doc.objects);
    restoreHistoryResources(doc, e);
    restoreAnnotSnapshot(page.dict, doc.objects, e.annotSnapshot);
  }
}
const ALREADY = 1; // a link of the file's own
const annots = (doc: engine.PDFDocumentData) => ((doc.pages[0].dict.get('Annots') as { length: number } | undefined)?.length ?? 0) - ALREADY;

describe('undo after a refresh', () => {
  it('takes back every step, and redo brings it on again', async () => {
    const { doc, history, before, after } = await edited();
    const { again, back } = await refresh(doc, history);
    expect(text(again)).toBe(after);
    expect(annots(again)).toBe(1);

    await apply(again, back.undoStep());
    expect(annots(again)).toBe(0);
    await apply(again, back.undoStep());
    expect(text(again)).toBe(before);
    expect(back.canUndo()).toBe(false);

    // Refreshed once more while steps are undone: their letters and fonts are still there.
    const second = await refresh(again, back);
    await apply(second.again, second.back.redoStep());
    expect(text(second.again)).toBe(after);
    await apply(second.again, second.back.redoStep());
    expect(annots(second.again)).toBe(1);
  });

  it('remembers the zoom drawings were made at', async () => {
    const { doc, history } = await edited();
    const { back } = await refresh(doc, history);
    expect(back.peek()!.overlays.scale).toBe(1.5);
    expect(JSON.parse(back.peek()!.overlays.drawnPathsJson)[0].id).toBe('p');
  });

  it('stores what steps share once, and lets the oldest go when space runs out', async () => {
    const { doc, history } = await edited();
    for (let i = 0; i < 20; i++) history.push({ ...history.peek()!, label: `step ${i}` });
    const { stored } = await refresh(doc, history);
    expect(stored.entries).toHaveLength(23);
    expect(stored.contents).toHaveLength(2);
    const small = await refresh(doc, history, 1);
    expect(small.back.canUndo()).toBe(true);
    expect(small.back.peek()!.label).toBe('step 19');
    expect(small.stored.entries.length).toBeLessThan(23);
  });

  it('starts afresh when the steps do not fit the document', async () => {
    const { doc, history } = await edited();
    const stored = encodeHistory(history.stacks(), doc);
    stored.entries[0].pageIndex = 7;
    expect(decodeHistory(stored, doc)).toBeNull();
    expect(decodeHistory(undefined, doc)).toBeNull();
  });
});
