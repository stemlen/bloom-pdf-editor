/** Deleted pages of the open PDF, and where each one goes back. */

import type { PageStructureChange } from '@/engine/editing/editor-history';

export interface BinnedPage<S = unknown> {
  id: string;
  /** The page's object in the document, which keeps it until another PDF is opened. */
  ref: { objNum: number; genNum: number };
  /** Its page number when it was deleted. */
  number: number;
  /** How many of the pages now in the document come before it. */
  slot: number;
  thumbnail?: string;
  /** Signatures placed on it: they lie over the page until download. */
  signatures: S[];
}

// The bin is in document order, so pages deleted side by side go back in the right order.

/** Follow a change to the document's pages. */
export function shiftBin<T extends { slot: number }>(bin: T[], change: PageStructureChange): T[] {
  const without = (slot: number, index: number) => (slot > index ? slot - 1 : slot);
  const withMore = (slot: number, index: number, count: number) => (slot > index ? slot + count : slot);
  return bin.map((item) => {
    const slot = change.kind === 'delete' ? without(item.slot, change.index)
      : change.kind === 'insert' ? withMore(item.slot, change.index, change.count)
        : withMore(without(item.slot, change.from), change.to, 1);
    return slot === item.slot ? item : { ...item, slot };
  });
}

/** Page `item.slot` was deleted: into the bin with it. */
export function addToBin<T extends { slot: number }>(bin: T[], item: T): T[] {
  const before = bin.filter(b => b.slot <= item.slot).length;
  const shifted = shiftBin(bin, { kind: 'delete', index: item.slot });
  return [...shifted.slice(0, before), item, ...shifted.slice(before)];
}

/** The page is back in the document, at its slot. */
export function takeFromBin<T extends { id: string; slot: number }>(bin: T[], id: string): T[] {
  const at = bin.findIndex(b => b.id === id);
  if (at < 0) return bin;
  return [...bin.slice(0, at), ...bin.slice(at + 1).map(b => ({ ...b, slot: b.slot + 1 }))];
}
