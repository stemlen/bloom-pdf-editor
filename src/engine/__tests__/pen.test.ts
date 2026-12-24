import { describe, expect, it } from 'vitest';
import { cannotWriteByHand, smoothStroke, strokeBounds, writeByHand } from '../pen/pen';

describe('pen', () => {
  it('never writes the same letter twice the same way, but the same words can be written again', async () => {
    const opts = { hand: 'joined', size: 40, seed: 5 } as const;
    const strokes = await writeByHand('nn', opts);
    const [a, b] = [strokes.slice(0, strokes.length / 2), strokes.slice(strokes.length / 2)];
    const shape = (s: number[][]) => s.flat().filter((_, i) => i % 2).map(v => v.toFixed(2)).join();
    expect(shape(a)).not.toBe(shape(b));
    expect(await writeByHand('nn', opts)).toEqual(strokes);
    expect(await writeByHand('nn', { ...opts, seed: 6 })).not.toEqual(strokes);
  });

  it('keeps to the size and wraps', async () => {
    for (const hand of ['joined', 'print'] as const) {
      const one = strokeBounds(await writeByHand('Hand written note', { hand, size: 20, seed: 1 }));
      const more = strokeBounds(await writeByHand('Hand written note', { hand, size: 20, seed: 1, width: 70 }));
      expect(one.height).toBeLessThan(30);
      expect(more.width).toBeLessThan(80);
      expect(more.height).toBeGreaterThan(one.height + 20);
    }
  });

  it('says which letters it cannot write', async () => {
    expect(await cannotWriteByHand("Asha's café, 12/05 (ok)", 'joined')).toEqual([]);
    expect(await cannotWriteByHand('Asha आ', 'print')).toEqual(['आ']);
  });

  it('closes round strokes smoothly', () => {
    const s = smoothStroke([0, 1, 1, 0, 0, -1, -1, 0, 0, 1]);
    for (let i = 0; i < s.length; i += 2) expect(Math.hypot(s[i], s[i + 1])).toBeGreaterThan(0.85);
  });
});
