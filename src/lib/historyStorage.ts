/**
 * Undo and redo steps in a form that can be stored, so they are still there
 * after a refresh. They go with a copy of the document in which every object
 * keeps its number, because the steps refer to objects by number.
 */

import { formOf, type EditorHistoryEntry, type PageAnnotSnapshot } from '@/engine/editing/editor-history';
import type { PDFDict, PDFDocumentData, PDFObject } from '@/engine/types';
import { objectDecoder, objectEncoder, type Wire } from '@/workers/pdf/docCodec';

/** 'live': what the document itself has, not a copy of it. */
type Kept = 'live' | { wire: Wire } | null;

interface StoredEntry {
  label: string;
  timestamp: number;
  pageIndex: number;
  batchId?: string;
  /** Places in `contents` and `texts`; most steps share them with the one before. */
  content: number;
  overlays: { paths: number; texts: number; images: number; signatures: number; scale?: number };
  annotRefKeys: string[];
  annots: Array<[string, Wire]>;
  resources: Kept;
  formFields: Kept;
}

export interface StoredHistory {
  version: 1;
  entries: StoredEntry[];
  /** How many of the entries are undo steps; the others are redo steps. */
  undo: number;
  contents: Uint8Array[];
  texts: string[];
}

/** Beyond this, the oldest steps are left out. */
const MAX_BYTES = 40_000_000;

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function encodeHistory(stacks: { undo: EditorHistoryEntry[]; redo: EditorHistoryEntry[] }, doc: PDFDocumentData, maxBytes = MAX_BYTES): StoredHistory {
  // Newest steps first in line for the space there is.
  let size = 0;
  const texts = new Map<string, number>();
  const contents: Uint8Array[] = [];
  const costOf = (e: EditorHistoryEntry): number => {
    let cost = 0;
    if (!contents.some(c => c === e.contentBytes || same(c, e.contentBytes))) { contents.push(e.contentBytes); cost += e.contentBytes.length; }
    for (const t of [e.overlays.drawnPathsJson, e.overlays.floatingTextsJson, e.overlays.floatingImagesJson, e.overlays.signaturesJson]) {
      if (!texts.has(t)) { texts.set(t, texts.size); cost += t.length * 2; }
    }
    return cost;
  };
  const undo: EditorHistoryEntry[] = [];
  for (let i = stacks.undo.length - 1; i >= 0; i--) {
    size += costOf(stacks.undo[i]);
    if (undo.length > 1 && size > maxBytes) break;
    undo.unshift(stacks.undo[i]);
  }
  const redo: EditorHistoryEntry[] = [];
  for (let i = stacks.redo.length - 1; i >= 0; i--) {
    size += costOf(stacks.redo[i]);
    if (size > maxBytes) break;
    redo.unshift(stacks.redo[i]);
  }

  texts.clear();
  contents.length = 0;
  // A view into a larger buffer would take all of that buffer along.
  const enc = objectEncoder(b => (b.byteLength === b.buffer.byteLength ? b : b.slice()));
  const text = (t: string) => { let at = texts.get(t); if (at === undefined) texts.set(t, at = texts.size); return at; };
  const content = (b: Uint8Array) => {
    let at = contents.findIndex(c => c === b || same(c, b));
    if (at < 0) at = contents.push(b) - 1;
    return at;
  };
  const fieldsNow = formOf(doc)?.get('Fields');
  const keep = (obj: PDFObject | undefined, live: PDFObject | undefined): Kept => (!obj ? null : obj === live ? 'live' : { wire: enc(obj) });
  const entries = [...undo, ...redo].map((e): StoredEntry => ({
    label: e.label, timestamp: e.timestamp, pageIndex: e.pageIndex, ...(e.batchId ? { batchId: e.batchId } : {}),
    content: content(e.contentBytes),
    overlays: {
      paths: text(e.overlays.drawnPathsJson), texts: text(e.overlays.floatingTextsJson),
      images: text(e.overlays.floatingImagesJson), signatures: text(e.overlays.signaturesJson), scale: e.overlays.scale,
    },
    annotRefKeys: e.annotSnapshot.annotRefKeys,
    annots: [...e.annotSnapshot.objects].map(([k, o]) => [k, enc(o)]),
    resources: keep(e.resources, doc.pages[e.pageIndex]?.resources),
    formFields: keep(e.formFields, fieldsNow),
  }));
  return { version: 1, entries, undo: undo.length, contents, texts: [...texts.keys()] };
}

/** Null when it can't be used; the document then starts without steps to undo. */
export function decodeHistory(stored: StoredHistory | undefined, doc: PDFDocumentData): { undo: EditorHistoryEntry[]; redo: EditorHistoryEntry[] } | null {
  if (stored?.version !== 1 || stored.undo < 1) return null;
  try {
    const dec = objectDecoder();
    const fieldsNow = formOf(doc)?.get('Fields');
    const back = (kept: Kept, live: PDFObject | undefined) => (kept === null ? undefined : kept === 'live' ? live : dec(kept.wire));
    const entries = stored.entries.map((e): EditorHistoryEntry => {
      if (!doc.pages[e.pageIndex]) throw new Error(`no page ${e.pageIndex}`);
      const objects: PageAnnotSnapshot['objects'] = new Map(e.annots.map(([k, w]) => [k, dec(w)]));
      return {
        label: e.label, timestamp: e.timestamp, pageIndex: e.pageIndex, ...(e.batchId ? { batchId: e.batchId } : {}),
        contentBytes: stored.contents[e.content],
        annotSnapshot: { annotRefKeys: e.annotRefKeys, objects },
        overlays: {
          drawnPathsJson: stored.texts[e.overlays.paths], floatingTextsJson: stored.texts[e.overlays.texts],
          floatingImagesJson: stored.texts[e.overlays.images], signaturesJson: stored.texts[e.overlays.signatures], scale: e.overlays.scale,
        },
        resources: back(e.resources, doc.pages[e.pageIndex].resources) as PDFDict | undefined,
        formFields: back(e.formFields, fieldsNow),
      };
    });
    return { undo: entries.slice(0, stored.undo), redo: entries.slice(stored.undo) };
  } catch (err) {
    console.warn('[Editor] The undo steps could not be brought back:', err);
    return null;
  }
}
