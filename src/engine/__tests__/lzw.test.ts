import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { applyFilters } from '../parser/filters';

// Compressed by libtiff, whose LZW is the PDF one. Long enough to use every code length and refill the table.
it('decodes long LZW data', async () => {
  const [width, height] = [160, 150];
  const expected = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) expected[y * width + x] = (x * x * 7 + y * y * 13 + x * y * 5) >> 5;
  }
  const out = await applyFilters(new Uint8Array(readFileSync('tests/fixtures/pattern.lzw')), ['LZWDecode'], [null]);
  expect(out.length).toBe(expected.length);
  expect(Buffer.from(out).equals(Buffer.from(expected))).toBe(true);
});
