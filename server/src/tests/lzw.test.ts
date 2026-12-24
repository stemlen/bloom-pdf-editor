import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeStream } from '../engines/parser/filters.js';
import { PdfDict, PdfName } from '../engines/parser/pdf-objects.js';

describe('LZW streams', () => {
  it('decodes long data compressed by libtiff', async () => {
    const [width, height] = [160, 150];
    const expected = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) expected[y * width + x] = (x * x * 7 + y * y * 13 + x * y * 5) >> 5;
    }
    const dict = new PdfDict();
    dict.set('Filter', new PdfName('LZWDecode'));
    const file = new URL('../../../tests/fixtures/pattern.lzw', import.meta.url);
    const out = await decodeStream(new Uint8Array(readFileSync(file)), dict);
    expect(Buffer.from(out).equals(Buffer.from(expected))).toBe(true);
  });
});
