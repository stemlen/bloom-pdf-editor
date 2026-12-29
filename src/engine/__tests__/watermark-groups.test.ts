import { describe, expect, it } from 'vitest';
import type { DetectedWatermark } from '@/engine';
import { groupWatermarks, pagesLabel } from '@/lib/watermarkGroups';

const mark = (pageIndex: number, more: Partial<DetectedWatermark>): DetectedWatermark => ({
  id: `d${pageIndex}`, type: 'text', confidence: 0.8, isTiled: false, positions: [{ x: 0, y: 0, width: 100, height: 40 }], pageIndex,
  detectionMethod: 'content-analysis', metadata: {}, ...more,
});

describe('watermark scan results', () => {
  it('lists a watermark once, however many pages it is on', () => {
    const groups = groupWatermarks([
      mark(2, { text: 'DRAFT' }), mark(0, { text: 'DRAFT ' }),
      mark(0, { type: 'pattern', metadata: { patternName: 'P7' } }), mark(1, { type: 'pattern', metadata: { patternName: 'P8' } }),
      mark(1, { detectionMethod: 'resource-analysis', positions: [] }),
    ]);
    expect(groups.map(g => [g.kind, g.text, g.pages])).toEqual([['text', 'DRAFT', [0, 2]], ['pattern', undefined, [0, 1]]]);
  });

  it('leaves doubtful finds unticked, except those Bloom added, and knows what Undo cannot restore', () => {
    const [doubtful, own, stamp] = groupWatermarks([
      mark(0, { text: 'Chapter', confidence: 0.42 }), mark(0, { text: 'mine', confidence: 0.42, metadata: { gsName: 'GS_wm_abc' } }),
      mark(0, { text: 'stamp', detectionMethod: 'annotation' }),
    ]);
    expect([doubtful.sure, own.sure, stamp.sure]).toEqual([false, true, true]);
    expect([doubtful.undoable, stamp.undoable]).toEqual([true, false]);
  });

  it('names pages in words', () => {
    expect(pagesLabel([1], 5)).toBe('Page 2');
    expect(pagesLabel([0, 1, 2, 6], 9)).toBe('Pages 1–3, 7');
    expect(pagesLabel([0, 1, 2], 3)).toBe('All 3 pages');
    expect(pagesLabel([0], 1)).toBe('Page 1');
  });
});
