/** Scan results, one entry per watermark instead of one per page. */

import type { DetectedWatermark } from '@/engine';

export interface WatermarkGroup {
  key: string;
  kind: 'text' | 'image' | 'pattern';
  text?: string;
  /** 0-based, in order. */
  pages: number[];
  /** Looks enough like a watermark to be ticked from the start. */
  sure: boolean;
  /** Part of the page content alone, so Undo brings it back. */
  undoable: boolean;
}

/** The same for one watermark on every page it is on; names inside the file can differ from page to page. */
export function watermarkKey(d: DetectedWatermark): string {
  const kind = d.metadata.patternName ? 'pattern' : d.detectionMethod === 'annotation' ? 'stamp' : d.type;
  if (d.text?.trim()) return `${kind}:${d.text.trim().replace(/\s+/g, ' ')}`;
  const size = (side: 'width' | 'height') => Math.round(Math.max(0, ...d.positions.map(p => p[side] ?? 0)) / 4) * 4;
  return `${kind}:${size('width')}x${size('height')}`;
}

/** What can be shown on the page and taken off it. Leftover settings without anything drawn are neither. */
export const isVisibleWatermark = (d: DetectedWatermark) => d.detectionMethod !== 'resource-analysis';

export function groupWatermarks(found: DetectedWatermark[]): WatermarkGroup[] {
  const groups = new Map<string, WatermarkGroup>();
  for (const d of found.filter(isVisibleWatermark)) {
    const key = watermarkKey(d);
    const own = /^(GS_wm_|ImWM_)/.test(String(d.metadata.gsName ?? d.metadata.imageName ?? ''));
    const sure = own || d.confidence >= 0.5;
    const undoable = d.detectionMethod === 'content-analysis';
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { key, kind: d.metadata.patternName ? 'pattern' : d.type === 'image' ? 'image' : 'text', text: d.text?.trim() || undefined, pages: [d.pageIndex], sure, undoable });
      continue;
    }
    if (!group.pages.includes(d.pageIndex)) group.pages.push(d.pageIndex);
    group.sure ||= sure;
    group.undoable &&= undoable;
  }
  return [...groups.values()].map(g => ({ ...g, pages: g.pages.sort((a, b) => a - b) }));
}

/** "Page 2", "Pages 1–3, 7", "All 3 pages". */
export function pagesLabel(pages: number[], total: number): string {
  if (total > 1 && pages.length === total) return total === 2 ? 'Both pages' : `All ${total} pages`;
  const spans: string[] = [];
  for (let i = 0; i < pages.length;) {
    let j = i;
    while (pages[j + 1] === pages[j] + 1) j++;
    spans.push(i === j ? `${pages[i] + 1}` : `${pages[i] + 1}–${pages[j] + 1}`);
    i = j + 1;
  }
  return `${pages.length === 1 ? 'Page' : 'Pages'} ${spans.join(', ')}`;
}
