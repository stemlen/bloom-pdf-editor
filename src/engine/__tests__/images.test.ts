import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import * as engine from '../index';
import { decodeImage } from '../render/image-decoder';
import { setCodecReader } from '../render/image-codecs';
import { PDFDict, PDFStream, type PDFDocumentData } from '../types';

/**
 * fixtures/images.pdf holds one 183×121 drawing saved in every way a PDF can
 * hold an image, then four inline images. The names are in reading order.
 */
const NAMES = ['rgb8', 'gray1', 'gray4', 'gray2', 'rgb16', 'palette8', 'palette4', 'palette2', 'cmyk', 'jpeg', 'jpeg-gray', 'jpeg-cmyk',
  'jpeg2000', 'jpeg2000-gray', 'fax-g4', 'fax-g3', 'jpeg+softmask', 'mask', 'colorkey', 'stencil', 'stencil-inverted'];
let doc: PDFDocumentData;
const load = (name: string) => new Uint8Array(readFileSync(path.join(process.cwd(), 'tests/fixtures', name)));

async function pixels(name: string) {
  const xobjects = engine.resolveRef(doc.pages[0].resources.get('XObject')!, doc.objects) as PDFDict;
  const stream = engine.resolveRef(xobjects.get(NAMES.includes(name) ? `I${NAMES.indexOf(name)}` : name)!, doc.objects) as PDFStream;
  return (await decodeImage(stream, doc.objects))!;
}
const lum = (d: Uint8ClampedArray, i: number) => 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];

beforeAll(async () => {
  const wasm = path.join(process.cwd(), 'node_modules/pdfjs-dist/wasm');
  setCodecReader(async (file) => new Uint8Array(readFileSync(path.join(wasm, file))));
  doc = await engine.parsePDF(load('images.pdf'));
});

describe('image formats', () => {
  it.each([['rgb16', 1], ['palette8', 8], ['palette4', 40], ['cmyk', 3], ['jpeg', 8], ['jpeg-cmyk', 12], ['jpeg2000', 2]])(
    '%s shows the colours of the original', async (name, tolerance) => {
      const want = await pixels('rgb8');
      const got = await pixels(name);
      expect([got.width, got.height]).toEqual([183, 121]);
      let off = 0;
      for (let k = 0; k < want.data.length; k++) off += Math.abs(want.data[k] - got.data[k]);
      expect(off / want.data.length).toBeLessThan(tolerance);
    });

  it.each([['gray4', 10], ['jpeg-gray', 5], ['jpeg2000-gray', 3]])('%s shows the original in grey', async (name, tolerance) => {
    const want = await pixels('rgb8');
    const got = await pixels(name);
    let off = 0;
    for (let i = 0; i < 183 * 121; i++) off += Math.abs(lum(want.data, i) - got.data[i * 4]);
    expect(off / (183 * 121)).toBeLessThan(tolerance);
  });

  it('fax scans read the same as the plain one-bit image, row by row', async () => {
    const want = await pixels('gray1');
    for (const name of ['fax-g4', 'fax-g3', 'Inline1']) expect((await pixels(name)).data).toEqual(want.data);
  });

  it('applies soft masks, masks and colour keys', async () => {
    const soft = await pixels('jpeg+softmask');
    expect(soft.data[3]).toBeLessThan(10);
    expect(soft.data[182 * 4 + 3]).toBeGreaterThan(245);
    // White paper is transparent, the drawing isn't.
    const at = (x: number, y: number) => (y * 183 + x) * 4 + 3;
    const key = await pixels('colorkey');
    expect([key.data[at(5, 60)], key.data[at(45, 75)]]).toEqual([0, 255]);
    const [stencil, inverted] = [await pixels('stencil'), await pixels('stencil-inverted')];
    expect(stencil.data[at(45, 75)] + inverted.data[at(45, 75)]).toBe(255);
  });
});

describe('inline images', () => {
  it('become ordinary images, and survive an edit and a save', async () => {
    const page = doc.pages[0];
    const content = new TextDecoder('latin1').decode(engine.getPageContentBytes(page, doc.objects));
    expect(content).not.toMatch(/\bBI\b/);
    expect(content.match(/\/Inline\d Do/g)).toHaveLength(4);
    // Pixels that spell " EI " don't end the image early.
    expect(await pixels('Inline3')).toMatchObject({ width: 12, height: 8 });
    expect(content).toContain('Edit me: a line under the pictures');
    const again = await engine.parsePDF(await engine.saveOptimized(doc));
    const xobjects = engine.resolveRef(again.pages[0].resources.get('XObject')!, again.objects) as PDFDict;
    const image = engine.resolveRef(xobjects.get('Inline2')!, again.objects) as PDFStream;
    expect((await decodeImage(image, again.objects))!.data).toEqual((await pixels('Inline2')).data);
  });
});
