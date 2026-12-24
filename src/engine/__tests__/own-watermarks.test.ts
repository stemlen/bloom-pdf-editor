import { describe, expect, it } from 'vitest';
import { listOwnWatermarks, withoutOwnWatermarks } from '../watermark/own-watermarks';

const bytes = (s: string) => new TextEncoder().encode(s);

describe('own watermarks', () => {
  const page = 'q\nBT /F1 12 Tf (a Q \\) in /GS_wm_x gs text) Tj ET\nQ\n';
  const words = 'q\n/GS_wm_ai-1 gs\nq 1 0 0 1 0 0 cm BT (Do \\(not\\) copy) Tj ET Q\nQ\n';
  const picture = 'q\n/GS_wm_ai-2 gs\nq 10 0 0 10 0 0 cm /ImWM_ai-2_tx Do Q\nQ\n';
  const solid = 'q\nq 10 0 0 10 0 0 cm /ImWM_ai-3 Do Q\nQ\n';

  it('finds text and picture watermarks and nothing in the text of the page', () => {
    expect(listOwnWatermarks(bytes(page))).toEqual([]);
    expect(listOwnWatermarks(bytes(page + words + picture + solid)).map(({ id, text }) => [id, text]))
      .toEqual([['ai-1', 'Do (not) copy'], ['ai-2', undefined], ['ai-3', undefined]]);
  });

  it('takes out just the ones asked for', () => {
    const all = bytes(page + words + picture);
    const [first] = listOwnWatermarks(all);
    const left = withoutOwnWatermarks(all, [first]);
    expect(new TextDecoder().decode(left)).toBe(page + ' '.repeat(words.length - 1) + '\n' + picture);
    expect(listOwnWatermarks(left).map(w => w.id)).toEqual(['ai-2']);
  });
});
