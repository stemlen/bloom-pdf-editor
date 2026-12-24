import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument, PDFName as LibName, PDFRawStream, StandardFonts } from 'pdf-lib';
import { beforeAll, describe, expect, it } from 'vitest';
import { LocalEncoder, PdfCompressor, settingsAt, type CompressResult } from '../optimize/compress';
import { encodeJbig2 } from '../optimize/compress/jbig2';
import { encodeJpeg, setJpegEncoderReader, stripJpeg } from '../optimize/compress/jpeg';
import { inspectPixels, packLossless, shrink, type Pixels } from '../optimize/compress/pixels';
import { findPlacements } from '../optimize/compress/placement';
import { parsePDF } from '../parser/parser';
import { applyFilters } from '../parser/filters';
import { decodeJbig2, setCodecReader } from '../render/image-codecs';
import { decodeImage } from '../render/image-decoder';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFStream } from '../types';

const codecs = path.resolve(__dirname, '../../../public/codecs');
beforeAll(() => {
  setCodecReader(async (file) => new Uint8Array(readFileSync(path.join(codecs, file))));
  setJpegEncoderReader(async () => new Uint8Array(readFileSync(path.join(codecs, 'mozjpeg_enc.wasm'))));
});

let seed = 1;
const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

/** A made-up photo: soft shapes, edges and grain. */
function photo(width: number, height: number, shift = 0): Pixels {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 4) {
      const edge = Math.hypot(x - width * 0.6, y - height * 0.4) < height * 0.25 ? 60 : 0;
      const grain = random() * 14;
      data[i] = 110 + 70 * Math.sin((x + shift) / 37) + edge + grain;
      data[i + 1] = 120 + 60 * Math.cos((y - shift) / 29) + grain;
      data[i + 2] = 90 + 50 * Math.sin((x + y + shift) / 53) - edge + grain;
      data[i + 3] = 255;
    }
  }
  return { data, width, height };
}
/** Lines of little marks, like scanned text; 1 is ink. */
function writing(width: number, height: number): Uint8Array {
  const ink = new Uint8Array(width * height);
  for (let y = 20; y < height - 20; y++) {
    if (y % 24 > 13) continue;
    for (let x = 20; x < width - 20; x++) ink[y * width + x] = Math.sin(x * 0.9 + (y >> 4) * 5) * Math.cos(y * 0.7 + (x >> 4)) > 0.35 ? 1 : 0;
  }
  return ink;
}
const rgb = (p: Pixels) => p.data.filter((_, i) => i % 4 !== 3);
/** toEqual walks big arrays one by one; this doesn't. */
const same = (a: Uint8Array | Uint8ClampedArray, b: Uint8Array | Uint8ClampedArray) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
const difference = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
};

type Lib = PDFDocument;
const image = (lib: Lib, bytes: Uint8Array, dict: Record<string, unknown>) =>
  lib.context.register(lib.context.stream(bytes, { Type: 'XObject', Subtype: 'Image', BitsPerComponent: 8, ...dict } as never));
function draw(lib: Lib, name: string, ref: ReturnType<typeof image>, at: [number, number, number, number], page = lib.addPage([595, 842])) {
  page.node.setXObject(LibName.of(name), ref);
  const [x, y, w, h] = at;
  page.node.addContentStream(lib.context.register(lib.context.stream(`q ${w} 0 0 ${h} ${x} ${y} cm /${name} Do Q`)));
  return page;
}
/** Several pictures at once, finishing out of order, like the workers in the browser. */
class ParallelEncoder extends LocalEncoder {
  readonly width = 4;
  async store(...args: Parameters<LocalEncoder['store']>) {
    await new Promise((done) => setTimeout(done, random() * 5));
    return super.store(...args);
  }
}
async function open(bytes: Uint8Array) {
  return PdfCompressor.open(await parsePDF(bytes), new ParallelEncoder());
}
async function images(bytes: Uint8Array) {
  const doc = await parsePDF(bytes);
  return { doc, list: [...doc.objects.values()].filter((o): o is PDFStream => o instanceof PDFStream && o.dict.getName('Subtype') === 'Image') };
}
/** Three pages of photos with a line of text each. */
async function photoFile(width = 900, height = 600, count = 3) {
  const lib = await PDFDocument.create();
  const font = await lib.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < count; i++) {
    const jpeg = (await encodeJpeg(photo(width, height, i * 40), 92, false))!;
    const page = draw(lib, 'Im', image(lib, jpeg, { Width: width, Height: height, ColorSpace: 'DeviceRGB', Filter: 'DCTDecode' }), [50, 300, 432, 288]);
    page.drawText(`Holiday photo ${i + 1}`, { x: 50, y: 700, font });
  }
  return lib.save();
}

describe('encoders', () => {
  it.each([[1, 1], [7, 5], [64, 3], [333, 211], [1000, 700]])('JBIG2 %i×%i decodes to the same pixels', async (w, h) => {
    for (const ink of [writing(w, h), Uint8Array.from({ length: w * h }, () => (random() < 0.5 ? 1 : 0)), new Uint8Array(w * h), new Uint8Array(w * h).fill(1)]) {
      const rows = await decodeJbig2(encodeJbig2(ink, w, h), w, h, null);
      const stride = Math.ceil(w / 8);
      const back = ink.map((_, i) => 1 - ((rows[Math.floor(i / w) * stride + ((i % w) >> 3)] >> (7 - ((i % w) & 7))) & 1));
      expect(same(back, ink)).toBe(true);
    }
  });

  it('lossless pixels come back exactly, with a palette or predicted', async () => {
    const few = photo(61, 40);
    for (let i = 0; i < few.data.length; i++) if (i % 4 !== 3) few.data[i] &= 0xc0;
    for (const px of [photo(61, 40), few]) {
      const facts = inspectPixels(px);
      const packed = packLossless(px, facts, false);
      expect(!!packed.palette).toBe(px === few);
      const parms = new PDFDict();
      if (packed.predicted) for (const [k, v] of [['Predictor', 15], ['Colors', 3], ['Columns', 61]] as const) parms.set(k, new PDFNumber(v));
      const raw = await applyFilters(packed.bytes, ['FlateDecode'], [packed.predicted ? parms : null]);
      const stride = Math.ceil((61 * packed.bits) / 8);
      const back = packed.palette
        ? Uint8ClampedArray.from({ length: 61 * 40 * 3 }, (_, i) => {
          const p = Math.floor(i / 3), x = (p % 61) * packed.bits;
          const v = (raw[Math.floor(p / 61) * stride + (x >> 3)] >> (8 - packed.bits - (x & 7))) & ((1 << packed.bits) - 1);
          return packed.palette![v * 3 + (i % 3)];
        })
        : new Uint8ClampedArray(raw);
      expect(back).toEqual(rgb(px));
    }
  });

  it('shrinking keeps flat colour flat and the picture in place', () => {
    const flat = shrink({ data: new Uint8ClampedArray(300 * 200 * 4).fill(180), width: 300, height: 200 }, 97, 61);
    expect(new Set(rgb(flat))).toEqual(new Set([180]));
    const ramp = photo(400, 10);
    for (let i = 0; i < 4000; i++) ramp.data.fill((i % 400) * 0.6, i * 4, i * 4 + 3);
    for (const w of [390, 211, 133, 100, 37]) {
      const small = shrink(ramp, w, Math.max(1, Math.round(w / 40)));
      for (let x = 4; x < w - 4; x++) expect(Math.abs(small.data[x * 4] - (((x + 0.5) * 400) / w - 0.5) * 0.6)).toBeLessThan(2.5);
    }
  });

  it('removes camera data from a JPEG and nothing else', async () => {
    const jpeg = (await encodeJpeg(photo(80, 60), 80, false))!;
    const extra = new Uint8Array([0xff, 0xe1, 0x03, 0xea, ...new Array(1000).fill(7)]);
    const heavy = new Uint8Array([...jpeg.slice(0, 2), ...extra, ...jpeg.slice(2), 1, 2, 3]);
    expect(stripJpeg(heavy)).toEqual(jpeg);
    expect(stripJpeg(heavy.slice(0, 900))).toEqual(heavy.slice(0, 900));
  });

  it('levels go down evenly in both resolution and quality', () => {
    for (let l = 1; l <= 100; l++) {
      expect(settingsAt(l).dpi).toBeGreaterThan(settingsAt(l - 1).dpi);
      expect(settingsAt(l).quality).toBeGreaterThanOrEqual(settingsAt(l - 1).quality);
    }
  });
});

describe('a chosen size', () => {
  it('is met closely from below, at every size, and quality rises with size', async () => {
    const file = await photoFile();
    const c = await open(file);
    let last: CompressResult | null = null;
    for (const share of [0.04, 0.1, 0.25, 0.5, 0.8]) {
      const maxBytes = Math.round(file.length * share);
      const r = await c.compress({ maxBytes });
      expect(r.fits).toBe(true);
      expect(r.bytes.length).toBeLessThanOrEqual(maxBytes);
      expect(r.bytes.length).toBeGreaterThan(maxBytes * 0.9);
      expect(r.level!).toBeGreaterThan(last?.level ?? -1);
      const { doc, list } = await images(r.bytes);
      expect(doc.pages).toHaveLength(3);
      expect(list).toHaveLength(3);
      // The same for every picture.
      expect(new Set(list.map((i) => i.dict.getNumber('Width'))).size).toBe(1);
      last = r;
    }
  }, 60_000);

  it('is right when several sizes are asked for at once', async () => {
    const lib = await PDFDocument.create();
    for (let i = 0; i < 2; i++) draw(lib, 'P', image(lib, new Uint8Array(rgb(photo(400, 300, i * 50))), { Width: 400, Height: 300, ColorSpace: 'DeviceRGB' }), [0, 0, 144, 108]);
    const file = await lib.save();
    const levels = [80, 58, 24];
    const [together, c] = [await open(file), await open(file)];
    const sizes = (await Promise.all(levels.map((level) => together.compress({ level })))).map((r) => r.bytes.length);
    for (const [i, level] of levels.entries()) expect(sizes[i]).toBe((await c.compress({ level })).bytes.length);
  });

  it('costs no quality when the limit is already met', async () => {
    const file = await photoFile(300, 200, 1);
    const r = await (await open(file)).compress({ maxBytes: file.length * 2 });
    expect(r).toMatchObject({ fits: true, level: null });
  });

  it('says so when it is impossible, and gives the smallest file', async () => {
    const r = await (await open(await photoFile(300, 200, 1))).compress({ maxBytes: 300 });
    expect(r.fits).toBe(false);
    expect((await images(r.bytes)).doc.pages).toHaveLength(1);
  });

  it('estimates are close to the real sizes', async () => {
    const c = await open(await photoFile());
    const { presets, smallest } = await c.estimate();
    expect(smallest).toBeLessThan(presets.small);
    expect(presets.small).toBeLessThan(presets.balanced);
    expect(presets.balanced).toBeLessThan(presets.high);
    const real = (await c.compress({ level: 58 })).bytes.length;
    expect(Math.abs(presets.balanced - real) / real).toBeLessThan(0.03);
  });
});

describe('pictures', () => {
  it('are judged by their size on the page, not their pixels', async () => {
    const lib = await PDFDocument.create();
    const jpeg = (await encodeJpeg(photo(600, 400), 92, false))!;
    const dict = { Width: 600, Height: 400, ColorSpace: 'DeviceRGB', Filter: 'DCTDecode' };
    draw(lib, 'Big', image(lib, jpeg, dict), [0, 0, 576, 384]);
    draw(lib, 'Small', image(lib, (await encodeJpeg(photo(600, 400, 9), 92, false))!, dict), [0, 0, 72, 48]);
    const { list } = await images((await (await open(await lib.save())).compress({ level: 60 })).bytes);
    // 75 dpi is already below the limit; 600 dpi comes down to 150.
    expect(list.map((i) => i.dict.getNumber('Width')).sort()).toEqual([150, 600]);
  });

  it('placement is found inside forms, patterns and annotations', async () => {
    const lib = await PDFDocument.create();
    const ref = image(lib, (await encodeJpeg(photo(40, 40), 90, false))!, { Width: 40, Height: 40, ColorSpace: 'DeviceRGB', Filter: 'DCTDecode' });
    const form = lib.context.register(lib.context.stream('50 0 0 30 0 0 cm /Im Do', {
      Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 100, 100], Matrix: [2, 0, 0, 2, 0, 0], Resources: { XObject: { Im: ref } },
    }));
    draw(lib, 'Fm', form, [0, 0, 3, 3]);
    const { doc, list } = await images(await lib.save());
    expect(findPlacements(doc).sizes.get(list[0])).toEqual({ width: 300, height: 180 });
  });

  it('transparency masks stay grey masks, and solid ones go', async () => {
    const lib = await PDFDocument.create();
    const px = photo(400, 300);
    const soft = new Uint8Array(400 * 300).map((_, i) => Math.min(255, (i % 400) * 0.7 + random() * 3));
    const mask = image(lib, soft, { Width: 400, Height: 300, ColorSpace: 'DeviceGray' });
    const solid = image(lib, new Uint8Array(400 * 300).fill(255), { Width: 400, Height: 300, ColorSpace: 'DeviceGray' });
    const color = { Width: 400, Height: 300, ColorSpace: 'DeviceRGB' };
    draw(lib, 'A', image(lib, new Uint8Array(rgb(px)), { ...color, SMask: mask }), [0, 0, 100, 75]);
    draw(lib, 'B', image(lib, new Uint8Array(rgb(photo(400, 300, 5))), { ...color, SMask: solid }), [0, 0, 100, 75]);
    const { doc, list } = await images((await (await open(await lib.save())).compress({ level: 40 })).bytes);
    expect(list).toHaveLength(3);
    const owner = list.find((i) => i.dict.has('SMask'))!;
    const kept = doc.objects.get(owner.dict.getRef('SMask')!.toKey()) as PDFStream;
    expect(kept.dict.getName('ColorSpace')).toBe('DeviceGray');
    const out = (await decodeImage(owner, doc.objects))!;
    for (const x of [0.1, 0.5, 0.9]) {
      const i = (Math.floor(out.height / 2) * out.width + Math.floor(out.width * x)) * 4;
      expect(Math.abs(out.data[i + 3] - Math.min(255, 400 * x * 0.7))).toBeLessThan(12);
    }
  });

  it('black-and-white scans stay black and white, without loss', async () => {
    const [w, h] = [1240, 1754];
    const ink = writing(w, h);
    const rows = new Uint8Array(Math.ceil(w / 8) * h);
    ink.forEach((v, i) => { if (!v) rows[Math.floor(i / w) * Math.ceil(w / 8) + ((i % w) >> 3)] |= 0x80 >> ((i % w) & 7); });
    const lib = await PDFDocument.create();
    const plain = { Width: w, Height: h, BitsPerComponent: 1 };
    draw(lib, 'S', image(lib, rows, { ...plain, ColorSpace: 'DeviceGray' }), [0, 0, 595, 842]);
    draw(lib, 'M', image(lib, rows.map((v) => v ^ 0xa5), { ...plain, ImageMask: true }), [0, 0, 595, 842]);
    const before = await images(await lib.save());
    const { bytes, level } = await (await open(await lib.save())).compress({ level: 80 });
    const after = await images(bytes);
    expect(level).toBeNull();
    expect(bytes.length).toBeLessThan(rows.length);
    for (const [i, img] of after.list.entries()) {
      expect(img.getFilters()).toEqual(['JBIG2Decode']);
      expect(same((await decodeImage(img, after.doc.objects))!.data, (await decodeImage(before.list[i], before.doc.objects))!.data)).toBe(true);
    }
  });

  it('screenshots are kept sharp with a palette', async () => {
    const lib = await PDFDocument.create();
    const px = new Uint8Array(800 * 500 * 3);
    for (let i = 0; i < 800 * 500; i++) px.set(Math.floor(i / 800 / 20) % 2 ? [240, 244, 255] : i % 23 < 2 ? [20, 40, 90] : [255, 255, 255], i * 3);
    draw(lib, 'Shot', image(lib, px, { Width: 800, Height: 500, ColorSpace: 'DeviceRGB' }), [0, 0, 400, 250]);
    const { bytes, level } = await (await open(await lib.save())).compress({ level: 58 });
    const { doc, list } = await images(bytes);
    expect(level).toBeNull();
    expect(list[0].dict.get('ColorSpace')).toBeInstanceOf(PDFArray);
    expect(difference(rgb((await decodeImage(list[0], doc.objects))! as Pixels), px)).toBe(0);
  });

  it.each(['DeviceGray', 'Lab', 'Inverted'])('%s keeps its colours', async (space) => {
    const lib = await PDFDocument.create();
    const n = space === 'DeviceGray' ? 1 : 3;
    const px = photo(300, 200);
    const samples = new Uint8Array(300 * 200 * n);
    for (let i = 0; i < 60_000; i++) for (let c = 0; c < n; c++) samples[i * n + c] = px.data[i * 4 + c];
    draw(lib, 'P', image(lib, samples, {
      Width: 300, Height: 200, ColorSpace: space === 'Lab' ? ['Lab', { WhitePoint: [0.95, 1, 1.09], Range: [-100, 100, -100, 100] }] : space === 'Inverted' ? 'DeviceRGB' : space,
      ...(space === 'Inverted' ? { Decode: [1, 0, 1, 0, 1, 0] } : {}),
    }), [0, 0, 144, 96]);
    const file = await lib.save();
    const before = await images(file);
    const after = await images((await (await open(file)).compress({ level: 75 })).bytes);
    expect(after.list[0].getFilters()).toEqual(['DCTDecode']);
    const a = (await decodeImage(before.list[0], before.doc.objects))!;
    const b = (await decodeImage(after.list[0], after.doc.objects))!;
    expect(difference(rgb(a as Pixels), rgb(b as Pixels))).toBeLessThan(6);
  });

  it('ink colours become what Acrobat shows for them, spot colours are left alone', async () => {
    const lib = await PDFDocument.create();
    const fill = (inks: number[]) => Uint8Array.from({ length: 200 * 200 * inks.length }, (_, i) => inks[i % inks.length] + (i % 7 ? 0 : 1));
    const size = { Width: 200, Height: 200 };
    draw(lib, 'Red', image(lib, fill([0, 254, 254, 0]), { ...size, ColorSpace: 'DeviceCMYK' }), [0, 0, 96, 96]);
    const tint = lib.context.register(lib.context.stream('{ pop dup dup 0 }', { FunctionType: 4, Domain: [0, 1, 0, 1], Range: [0, 1, 0, 1, 0, 1, 0, 1] }));
    const spot = fill([90, 200]);
    draw(lib, 'Spot', image(lib, spot, { ...size, ColorSpace: ['DeviceN', ['Gold', 'Black'], 'DeviceCMYK', tint] }), [0, 0, 96, 96]);
    const { doc, list } = await images((await (await open(await lib.save())).compress({ level: 80 })).bytes);
    const red = (await decodeImage(list[0], doc.objects))!;
    // Adobe's red. The fit is within 20 levels; simple subtraction (255, 0, 0) is 36 off.
    [237, 28, 36].forEach((v, c) => expect(Math.abs(red.data[c] - v)).toBeLessThan(20));
    const first = (i: PDFStream) => { const cs = i.dict.get('ColorSpace'); return cs instanceof PDFArray ? cs.get(0) : null; };
    expect(same(list.find((i) => { const n = first(i); return n instanceof PDFName && n.name === 'DeviceN'; })!.getBytes(), spot)).toBe(true);
  });

  it('accessibility tags are kept unless the size needs them gone', async () => {
    const lib = await PDFDocument.create();
    lib.addPage().drawText('Tagged', { font: await lib.embedFont(StandardFonts.Helvetica) });
    const tags = lib.context.register(lib.context.obj({ Type: 'StructTreeRoot', Junk: Array.from({ length: 3000 }, () => Math.floor(random() * 1e6)) }));
    lib.catalog.set(LibName.of('StructTreeRoot'), tags);
    const c = await open(await lib.save());
    const tagged = async (r: CompressResult) => (await parsePDF(r.bytes)).catalog.has('StructTreeRoot');
    expect(await tagged(await c.compress({ level: 24 }))).toBe(true);
    const tight = await c.compress({ maxBytes: 3000 });
    expect(tight.fits).toBe(true);
    expect(await tagged(tight)).toBe(false);
    expect(await tagged(await c.compress({ level: 24 }))).toBe(true);
  });

  it('colour-key transparency is left alone', async () => {
    const lib = await PDFDocument.create();
    const px = new Uint8Array(rgb(photo(200, 200)));
    draw(lib, 'K', image(lib, px, { Width: 200, Height: 200, ColorSpace: 'DeviceRGB', Mask: [0, 60, 0, 60, 0, 60] }), [0, 0, 50, 50]);
    const { list } = await images((await (await open(await lib.save())).compress({ level: 10 })).bytes);
    expect(same(list[0].getBytes(), px)).toBe(true);
  });

  it('that are never drawn are removed, also from shared resources', async () => {
    const lib = await PDFDocument.create();
    const dict = { Width: 500, Height: 300, ColorSpace: 'DeviceRGB', Filter: 'DCTDecode' };
    const one = image(lib, (await encodeJpeg(photo(500, 300), 90, false))!, dict);
    const two = image(lib, (await encodeJpeg(photo(500, 300, 77), 90, false))!, dict);
    const page = draw(lib, 'One', one, [0, 0, 100, 60]);
    page.node.setXObject(LibName.of('Two'), two);
    expect((await images((await (await open(await lib.save())).compress({ level: 100 })).bytes)).list).toHaveLength(1);
  });
});

it('old filters are replaced without changing the contents', async () => {
  const lib = await PDFDocument.create();
  const page = lib.addPage();
  const text = '0 0 m 10 10 l S\n'.repeat(400);
  const hex = Array.from(new TextEncoder().encode(text), (v) => v.toString(16).padStart(2, '0')).join('') + '>';
  page.node.set(LibName.of('Contents'), lib.context.register(PDFRawStream.of(
    lib.context.obj({ Filter: 'ASCIIHexDecode' }), new TextEncoder().encode(hex))));
  const doc = await parsePDF((await (await open(await lib.save())).compress({ level: 80 })).bytes);
  const stream = doc.objects.get(doc.pages[0].contentRefs[0].toKey()) as PDFStream;
  expect(stream.dict.get('Filter')).toEqual(new PDFName('FlateDecode'));
  expect(new TextDecoder().decode(stream.getBytes())).toBe(text);
});

