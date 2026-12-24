'use client';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { AcroFormWidget, FieldKind, FieldSettings, NewField, PDFDocumentData } from '@/engine';
import { plural } from '@/lib/format';
import { confirmDialog, noticeDialog } from '../components/ConfirmDialog';

type Engine = typeof import('@/engine');
type Rect = AcroFormWidget['rect'];
export type FormMode = 'build' | 'fill';
export type AlignTo = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom' | 'width' | 'height' | 'spread-x' | 'spread-y';

interface Options {
  engineRef: RefObject<Engine | null>;
  doc: PDFDocumentData | null;
  currentPage: number;
  fileName: string;
  fields: AcroFormWidget[];
  setFields: (fields: AcroFormWidget[]) => void;
  /** Finish what is being typed before changing the form under it. */
  settle: () => Promise<void>;
  makeUpright: (doc: PDFDocumentData, page: number) => Promise<void>;
  ensureBaseline: (page: number) => void;
  record: (label: string, page: number, batchId?: string) => void;
  /** Something on the page changed: draw it again. */
  changed: () => void;
  onError: (what: string, err: unknown) => void;
}

/** Everything the Forms tool does to the document, one undo step at a time. */
export function useFormTools({ engineRef, doc, currentPage, fileName, fields, setFields, settle, makeUpright, ensureBaseline, record, changed, onError }: Options) {
  const [mode, setMode] = useState<FormMode>('build');
  const [selected, setSelected] = useState<string[]>([]);
  /** The kind of field the next click on the page adds. */
  const [armed, setArmed] = useState<FieldKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [showOrder, setShowOrder] = useState(false);
  /** Radio buttons added one after another belong to one question. */
  const groupRef = useRef<string | null>(null);
  const copiedRef = useRef<{ page: number; keys: string[]; times: number } | null>(null);
  // Each change starts from the one before it, however fast they come.
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());

  const [seen, setSeen] = useState({ doc, currentPage });
  if (seen.doc !== doc || seen.currentPage !== currentPage) {
    setSeen({ doc, currentPage });
    setSelected([]);
  }

  const refsOf = useCallback((keys: string[]) => fields.filter(f => keys.includes(f.ref.toKey())).map(f => f.ref), [fields]);

  const run = useCallback((label: string, change: (engine: Engine, doc: PDFDocumentData) => void | Promise<void>, pages = [currentPage]) => {
    const step = queueRef.current.then(async () => {
      const engine = engineRef.current;
      if (!doc || !engine) return;
      await settle();
      for (const p of pages) await makeUpright(doc, p);
      const batchId = pages.length > 1 ? `${label}-${Date.now()}` : undefined;
      for (const p of pages) ensureBaseline(p);
      await change(engine, doc);
      engine.recalculateForm(doc);
      for (const p of pages) record(label, p, batchId);
      setFields(engine.detectFormFieldsOnPage(doc, currentPage));
      changed();
    }).catch((err) => onError('Couldn\'t change the form', err));
    queueRef.current = step;
    return step;
  }, [engineRef, doc, currentPage, settle, makeUpright, ensureBaseline, record, changed, setFields, onError]);

  const arm = useCallback((kind: FieldKind | null) => {
    groupRef.current = null;
    setArmed(kind);
    setMessage(null);
    if (kind) setSelected([]);
  }, []);

  const changeMode = useCallback((next: FormMode) => {
    setMode(next);
    setMessage(null);
    arm(null);
    setSelected([]);
  }, [arm]);

  const create = useCallback((kind: FieldKind, rect: Rect) => run('add-field', (engine, d) => {
    const spec: NewField = { kind, rect };
    if (kind === 'radio' && groupRef.current) spec.group = groupRef.current;
    const [made] = engine.createFormFields(d, currentPage, [spec]);
    if (kind === 'radio') groupRef.current = made.fieldName;
    else setArmed(null);
    setSelected([made.ref.toKey()]);
  }), [run, currentPage]);

  /** Look for places to fill in, on this page or on every page. */
  const detect = useCallback(async (allPages: boolean) => {
    const engine = engineRef.current;
    if (!doc || !engine || busy) return;
    setBusy(true);
    setMessage(null);
    arm(null);
    try {
      await settle();
      const wanted = allPages ? doc.pages.map((_, i) => i) : [currentPage];
      const found = new Map<number, NewField[]>();
      for (const p of wanted) {
        // Turning a page upright moves its boxes, so that comes first.
        await makeUpright(doc, p);
        const specs = await engine.findFormFields(doc, p);
        if (specs.length) found.set(p, specs);
        // Let the page draw between long steps.
        await new Promise(r => setTimeout(r, 0));
      }
      const total = [...found.values()].reduce((n, f) => n + f.length, 0);
      if (!total) {
        setMessage(fields.length ? 'No more places to fill in were found.' : 'No lines or boxes to fill in were found. Pick a field below and click the page to add one.');
        return;
      }
      // The page on screen goes last, so undo comes back to it.
      const pages = [...found.keys()].sort((a, b) => Number(a === currentPage) - Number(b === currentPage));
      await run('detect-fields', (e, d) => { for (const [p, specs] of found) e.createFormFields(d, p, specs); }, pages);
      setMessage(`Added ${plural(total, 'field')}${pages.length > 1 ? ` on ${plural(pages.length, 'page')}` : ''}. Check them, and change any that look wrong.`);
    } catch (err) {
      onError('Couldn\'t look for fields', err);
    } finally {
      setBusy(false);
    }
  }, [engineRef, doc, busy, arm, settle, makeUpright, currentPage, run, fields.length, onError]);

  const setRects = useCallback((rects: Map<string, Rect>, label = 'move-field') => {
    if (!rects.size) return;
    void run(label, (engine, d) => {
      for (const f of engine.detectFormFieldsOnPage(d, currentPage)) {
        const rect = rects.get(f.ref.toKey());
        if (rect) engine.setFieldRect(d, f.ref, rect);
      }
    });
  }, [run, currentPage]);

  const update = useCallback((patch: Partial<Omit<FieldSettings, 'kind'>>) => {
    const refs = refsOf(selected);
    if (refs.length) void run('field-settings', (engine, d) => { for (const ref of refs) engine.updateFormField(d, ref, patch); });
  }, [run, refsOf, selected]);

  const remove = useCallback(() => {
    const refs = refsOf(selected);
    if (!refs.length) return;
    void run('delete-field', (engine, d) => engine.deleteFormFields(d, currentPage, refs));
    setSelected([]);
  }, [run, refsOf, selected, currentPage]);

  const duplicate = useCallback(() => {
    const refs = refsOf(selected);
    if (!refs.length) return;
    void run('duplicate-field', (engine, d) => {
      const lowest = Math.min(...fields.filter(f => selected.includes(f.ref.toKey())).map(f => f.rect.y));
      const highest = Math.max(...fields.filter(f => selected.includes(f.ref.toKey())).map(f => f.rect.y + f.rect.height));
      // Right below, unless that runs off the page.
      const step = highest - lowest + 6;
      const page = d.pages[currentPage].mediaBox;
      const dy = lowest - step > page.y ? -step : step;
      setSelected(engine.duplicateFormFields(d, currentPage, refs, 0, dy).map(w => w.ref.toKey()));
    });
  }, [run, refsOf, selected, fields, currentPage]);

  const copy = useCallback(() => {
    if (selected.length) copiedRef.current = { page: currentPage, keys: selected, times: 0 };
  }, [selected, currentPage]);

  /** Paste in the same place on another page, or a little to the side on this one. */
  const paste = useCallback(() => {
    const copied = copiedRef.current;
    if (!copied) return;
    void run('paste-field', (engine, d) => {
      const refs = engine.listAllFormWidgets(d).filter(w => copied.keys.includes(w.ref.toKey())).map(w => w.ref);
      const shift = copied.page === currentPage ? ++copied.times * 12 : 0;
      if (refs.length) setSelected(engine.duplicateFormFields(d, currentPage, refs, shift, -shift).map(w => w.ref.toKey()));
    });
  }, [run, currentPage]);

  const align = useCallback((to: AlignTo) => {
    const chosen = fields.filter(f => selected.includes(f.ref.toKey()));
    if (chosen.length < 2) return;
    // Everything lines up with the field picked first.
    const lead = chosen.find(f => f.ref.toKey() === selected[0])!.rect;
    const rects = new Map(chosen.map(f => [f.ref.toKey(), { ...f.rect }]));
    if (to === 'spread-x' || to === 'spread-y') {
      const [pos, size] = to === 'spread-x' ? ['x', 'width'] as const : ['y', 'height'] as const;
      const sorted = [...rects.values()].sort((a, b) => a[pos] - b[pos]);
      const last = sorted[sorted.length - 1];
      const room = last[pos] + last[size] - sorted[0][pos] - sorted.reduce((n, r) => n + r[size], 0);
      let at = sorted[0][pos];
      for (const r of sorted) { r[pos] = at; at += r[size] + room / (sorted.length - 1); }
    } else {
      for (const r of rects.values()) {
        if (to === 'left') r.x = lead.x;
        if (to === 'center') r.x = lead.x + (lead.width - r.width) / 2;
        if (to === 'right') r.x = lead.x + lead.width - r.width;
        if (to === 'bottom') r.y = lead.y;
        if (to === 'middle') r.y = lead.y + (lead.height - r.height) / 2;
        if (to === 'top') r.y = lead.y + lead.height - r.height;
        if (to === 'width') r.width = lead.width;
        if (to === 'height') { r.y += r.height - lead.height; r.height = lead.height; }
      }
    }
    setRects(rects, 'align-fields');
  }, [fields, selected, setRects]);

  const nudge = useCallback((dx: number, dy: number) => {
    setRects(new Map(fields.filter(f => selected.includes(f.ref.toKey())).map(f => [f.ref.toKey(), { ...f.rect, x: f.rect.x + dx, y: f.rect.y + dy }])));
  }, [fields, selected, setRects]);

  /** Move a field one place earlier or later in the Tab order. */
  const reorder = useCallback((key: string, by: -1 | 1) => {
    const order = fields.map(f => f.ref);
    const at = order.findIndex(r => r.toKey() === key);
    if (at < 0 || !order[at + by]) return;
    [order[at], order[at + by]] = [order[at + by], order[at]];
    void run('tab-order', (engine, d) => engine.setTabOrder(d, currentPage, order));
  }, [fields, run, currentPage]);

  const sortOrder = useCallback(() => {
    void run('tab-order', (engine, d) => engine.sortTabOrder(d, currentPage));
  }, [run, currentPage]);

  const pagesWithFields = useCallback((engine: Engine, d: PDFDocumentData) => {
    const pages = d.pages.flatMap((_, i) => (engine.detectFormFieldsOnPage(d, i).length ? [i] : []));
    return pages.sort((a, b) => Number(a === currentPage) - Number(b === currentPage));
  }, [currentPage]);

  const clear = useCallback(async () => {
    const engine = engineRef.current;
    if (!doc || !engine) return;
    const ok = await confirmDialog({ title: 'Clear the form?', description: 'Every answer is removed. The fields stay.', confirmLabel: 'Clear form', destructive: true });
    if (ok) await run('clear-form', (e, d) => e.clearForm(d), pagesWithFields(engine, doc));
  }, [engineRef, doc, run, pagesWithFields]);

  const flatten = useCallback(async () => {
    const engine = engineRef.current;
    if (!doc || !engine) return;
    const ok = await confirmDialog({
      title: 'Make the answers permanent?',
      description: 'The answers become part of the page and can no longer be changed in a PDF reader. Empty fields disappear.',
      confirmLabel: 'Make permanent',
    });
    if (!ok) return;
    const pages = pagesWithFields(engine, doc);
    await run('flatten-forms', async (e, d) => {
      // Signature fields stay, so the file can still be signed.
      for (const p of pages) await e.flattenFormFieldsOnPage(d, p, e.detectFormFieldsOnPage(d, p).filter(f => f.fieldType !== 'Sig'));
    }, pages);
    setSelected([]);
  }, [engineRef, doc, run, pagesWithFields]);

  const exportData = useCallback(async (type: 'xfdf' | 'csv') => {
    const engine = engineRef.current;
    if (!doc || !engine) return;
    await settle();
    const data = engine.readFormData(doc);
    const blob = new Blob([type === 'csv' ? engine.toCsv(data) : engine.toXfdf(data)], { type: type === 'csv' ? 'text/csv' : 'application/vnd.adobe.xfdf' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${(fileName || 'form').replace(/\.pdf$/i, '')}-answers.${type}`;
    a.click();
    URL.revokeObjectURL(a.href);
  }, [engineRef, doc, settle, fileName]);

  const importData = useCallback(async (file: File) => {
    const engine = engineRef.current;
    if (!doc || !engine) return;
    const data = engine.parseFormFile(await file.text());
    if (!Object.keys(data).length) {
      await noticeDialog({ title: 'No answers in that file', description: 'Choose an XFDF file, or a CSV file with the field names in the first row and the answers in the second.' });
      return;
    }
    let result = { filled: 0, unknown: [] as string[] };
    await run('import-data', (e, d) => { result = e.applyFormData(d, data); }, pagesWithFields(engine, doc));
    const missing = result.unknown.length;
    setMessage(`Filled in ${plural(result.filled, 'field')}.${missing ? ` ${missing} in the file ${missing === 1 ? 'has' : 'have'} no match in this form: ${result.unknown.slice(0, 4).join(', ')}${missing > 4 ? '…' : ''}` : ''}`);
  }, [engineRef, doc, run, pagesWithFields]);

  const shortcuts = useCallback((e: KeyboardEvent): boolean => {
    const command = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (key === 'escape' && (armed || selected.length)) { arm(null); setSelected([]); return true; }
    if (command && key === 'a' && fields.length) { setSelected(fields.map(f => f.ref.toKey())); return true; }
    if (command && key === 'v' && copiedRef.current) { paste(); return true; }
    if (!selected.length) return false;
    if (key === 'delete' || key === 'backspace') { remove(); return true; }
    if (command && key === 'd') { duplicate(); return true; }
    if (command && key === 'c') { copy(); return true; }
    const step = e.shiftKey ? 10 : 1;
    const move = ({ arrowleft: [-1, 0], arrowright: [1, 0], arrowup: [0, 1], arrowdown: [0, -1] } as Record<string, number[]>)[key];
    if (!move) return false;
    nudge(move[0] * step, move[1] * step);
    return true;
  }, [armed, selected, fields, arm, paste, remove, duplicate, copy, nudge]);

  return {
    mode, changeMode, selected, setSelected, armed, arm, busy, message, setMessage, showOrder, setShowOrder,
    create, detect, setRects, update, remove, duplicate, align, reorder, sortOrder, clear, flatten, exportData, importData, shortcuts,
  };
}

export type FormTools = ReturnType<typeof useFormTools>;

/** Keys for the Forms tool, ahead of the editor's own (arrows would turn the page). */
export function useFormShortcuts(active: boolean, shortcuts: FormTools['shortcuts']) {
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      // A tick box keeps the focus once clicked, but has no use for these keys.
      if (el?.closest?.('input:not([type="checkbox"]), textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"]')) return;
      if (!shortcuts(e)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [active, shortcuts]);
}
