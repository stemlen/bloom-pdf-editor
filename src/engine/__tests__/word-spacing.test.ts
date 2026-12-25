import { describe, expect, it } from 'vitest';
import { spaceSupplementalTJ } from '../editor/text-editor';
import type { FontData } from '../fonts/font-parser';

const font = (spaceCode: number, width: number | undefined, isComposite = true) => ({
  isComposite, defaultWidth: 1000, differences: new Map(),
  toUnicode: new Map([[spaceCode, ' '], [40, 'a']]),
  widths: new Map<number, number>(width === undefined ? [] : [[spaceCode, width]]),
}) as unknown as FontData;

describe('the space between edited words', () => {
  it('is the font\'s own, whatever code the space has', () => {
    expect(spaceSupplementalTJ(font(461, 252), false)).toBe(0);
    expect(spaceSupplementalTJ(font(32, 220, false), false)).toBe(0);
    expect(spaceSupplementalTJ(font(461, undefined), false)).toBe(0);
  });
  it('is made up when the font has none', () => {
    expect(spaceSupplementalTJ(font(461, 0), false)).toBe(280);
    expect(spaceSupplementalTJ(font(32, 20, false), false)).toBe(260);
  });
});
