/**
 * Take the content under a set of rectangles out of a content stream: letters
 * (the rest of the line stays exactly where it was), pixels of images, vector
 * shapes, and everything nested in form XObjects.
 */

import { interpretPage, type GlyphPosition } from '../content/interpreter';
import { parseContentStream, type CSInstruction } from '../content/operator-lexer';
import { flateEncode } from '../parser/filters';
import { resolveRef } from '../parser/parser';
import { decodeImage } from '../render/image-decoder';
import {
  PDFArray, PDFBoolean, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRef, PDFStream, PDFString,
  type PDFObject, type PDFPageInfo,
} from '../types';
import type { Rect } from './redaction';
import { compileInstructions } from './text-editor';

type Matrix = { a: number; b: number; c: number; d: number; e: number; f: number };
const IDENTITY: Matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const mul = (m: Matrix, n: Matrix): Matrix => ({
  a: m.a * n.a + m.b * n.c, b: m.a * n.b + m.b * n.d,
  c: m.c * n.a + m.d * n.c, d: m.c * n.b + m.d * n.d,
  e: m.e * n.a + m.f * n.c + n.e, f: m.e * n.b + m.f * n.d + n.f,
});

/** Bounding box of the box (x0,y0)–(x1,y1) after `m`. */
function boxThrough(m: Matrix, x0: number, y0: number, x1: number, y1: number): Rect {
  const xs = [x0, x1, x0, x1].map((x, i) => m.a * x + m.c * (i < 2 ? y0 : y1) + m.e);
  const ys = [x0, x1, x0, x1].map((x, i) => m.b * x + m.d * (i < 2 ? y0 : y1) + m.f);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.min(a1, b1) - Math.max(a0, b0);

/** Covered for real, not just brushed by the edge of the box. */
const covers = (r: Rect, b: Rect) =>
  overlap(r.x, r.x + r.width, b.x, b.x + b.width) > b.width * 0.1
  && overlap(r.y, r.y + r.height, b.y, b.y + b.height) > b.height * 0.15;
const contains = (r: Rect, b: Rect) =>
  b.x >= r.x - 0.5 && b.y >= r.y - 0.5 && b.x + b.width <= r.x + r.width + 0.5 && b.y + b.height <= r.y + r.height + 0.5;

export interface RedactScope {
  page: PDFPageInfo;
  objects: Map<string, PDFObject>;
  /** Redacted areas in page space. */
  rects: Rect[];
  alloc: (o: PDFObject) => PDFRef;
  /** Marked-content ids whose text was touched (page level). */
  mcids: Set<number>;
}

export interface RedactResult {
  bytes: Uint8Array;
  resources: PDFDict;
  /** Letters, images and shapes taken out. */
  removed: number;
  /** Text-showing instructions changed. */
  textOps: number;
}

const PATH_OPS = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);

export async function redactContent(
  bytes: Uint8Array, resources: PDFDict, scope: RedactScope, outer: Matrix = IDENTITY, depth = 0,
): Promise<RedactResult> {
  const { objects, rects } = scope;
  const { displayList, textRuns, fonts } = interpretPage(bytes, { ...scope.page, resources }, objects);
  const ins = parseContentStream(bytes);
  const replace = new Map<number, CSInstruction[]>();
  let removed = 0;
  let textOps = 0;

  // ── Text ──
  const byOp = new Map<number, { font: string; glyphs: Map<number, GlyphPosition> }>();
  for (const run of textRuns) {
    for (const g of run.glyphs) {
      if (g.op === undefined || g.seq === undefined) continue;
      let entry = byOp.get(g.op);
      if (!entry) byOp.set(g.op, entry = { font: run.fontName, glyphs: new Map() });
      entry.glyphs.set(g.seq, g);
    }
  }
  const hidden = (g: GlyphPosition) => {
    const at = { ...g.tRm, e: g.originalE ?? g.tRm.e };
    const box = boxThrough(mul(at, outer), 0, -0.22, Math.max(g.textSpaceWidth, 0.05), 0.8);
    return rects.some((r) => covers(r, box));
  };
  // Letter spacing is needed to keep the remaining letters in place.
  let text = { size: 12, char: 0, word: 0 };
  const saved: (typeof text)[] = [];
  const spans: number[] = [];
  const touchedSpans = new Set<number>();
  const value = (o: PDFObject | undefined) => (o instanceof PDFNumber ? o.value : 0);
  ins.forEach(({ operator, operands }, i) => {
    if (operator === 'q') saved.push({ ...text });
    else if (operator === 'Q') text = saved.pop() ?? text;
    else if (operator === 'Tf') text.size = value(operands[1]);
    else if (operator === 'Tc') text.char = value(operands[0]);
    else if (operator === 'Tw') text.word = value(operands[0]);
    else if (operator === 'BMC' || operator === 'BDC') spans.push(i);
    else if (operator === 'EMC') spans.pop();
    else if (operator === '"') { text.word = value(operands[0]); text.char = value(operands[1]); }
    const shown = byOp.get(i);
    if (!shown) return;
    const glyphs = [...shown.glyphs].sort(([a], [b]) => a - b).map(([, g]) => g);
    const hide = glyphs.map(hidden);
    const count = hide.filter(Boolean).length;
    if (count === 0) return;
    removed += count;
    textOps++;
    spans.forEach((s) => touchedSpans.add(s));

    const before: CSInstruction[] = [];
    if (operator === '"') before.push({ operator: 'Tw', operands: [operands[0]], offset: 0 }, { operator: 'Tc', operands: [operands[1]], offset: 0 });
    if (operator === '"' || operator === "'") before.push({ operator: 'T*', operands: [], offset: 0 });
    const shownArg = operands[operands.length - 1];
    const items = shownArg instanceof PDFArray ? shownArg.items : [shownArg];
    const step = fonts.get(shown.font)?.isComposite ? 2 : 1;
    const codes = items.reduce((n, o) => n + (o instanceof PDFString || o instanceof PDFHexString ? Math.ceil(o.toBytes().length / step) : 0), 0);
    // If the letters can't be told apart, all of them go.
    const whole = codes !== glyphs.length;
    const out: PDFObject[] = [];
    let shift = 0;
    let k = 0;
    const flush = () => { if (shift) out.push(new PDFNumber(+shift.toFixed(3))); shift = 0; };
    for (const item of items) {
      if (item instanceof PDFNumber) { shift += item.value; continue; }
      if (!(item instanceof PDFString || item instanceof PDFHexString)) continue;
      const raw = item.toBytes();
      let kept = '';
      for (let b = 0; b < raw.length; b += step, k++) {
        const g = glyphs[k];
        if (!whole && !hide[k]) {
          if (!kept) flush();
          kept += [...raw.subarray(b, b + step)].map((v) => v.toString(16).padStart(2, '0')).join('');
          continue;
        }
        if (kept) { out.push(new PDFHexString(kept)); kept = ''; }
        const spacing = text.char + (step === 1 && raw[b] === 32 ? text.word : 0);
        shift -= (g?.textSpaceWidth ?? 0.5) * 1000 + (text.size ? (spacing * 1000) / text.size : 0);
      }
      if (kept) out.push(new PDFHexString(kept));
    }
    flush();
    replace.set(i, [...before, { operator: 'TJ', operands: [new PDFArray(out)], offset: 0 }]);
  });

  // The spelled-out copy that goes with a touched piece of text would give it away.
  for (const s of touchedSpans) {
    const { operator, operands } = ins[s];
    let props: PDFObject | null | undefined = operands[1];
    if (operator !== 'BDC') continue;
    if (props instanceof PDFName) {
      const named = resolveRef(resources.get('Properties') ?? null!, objects);
      props = named instanceof PDFDict ? named.get(props.name) : null;
    }
    props = resolveRef(props ?? null!, objects);
    if (!(props instanceof PDFDict)) continue;
    const mcid = props.getNumber('MCID');
    if (mcid != null && depth === 0) scope.mcids.add(mcid);
    if (!['ActualText', 'Alt', 'E'].some((key) => (props as PDFDict).has(key))) continue;
    const clean = new PDFDict([...props.entries()].filter(([key]) => !['ActualText', 'Alt', 'E'].includes(key)));
    replace.set(s, [{ ...ins[s], operands: [operands[0], clean] }]);
  }

  // ── Images, shapes, nested forms ──
  const oldXobjects = resolveRef(resources.get('XObject') ?? null!, objects);
  const xobjects = new PDFDict(oldXobjects instanceof PDFDict ? [...oldXobjects.entries()] : []);
  let serial = 0;
  const put = (obj: PDFObject): PDFName => {
    let name = `Redacted${++serial}`;
    while (xobjects.has(name)) name = `Redacted${++serial}`;
    xobjects.set(name, scope.alloc(obj));
    return new PDFName(name);
  };
  const dropped = new Set<string>();

  for (const item of displayList) {
    if (item.type === 'text' || item.type === 'shading' || item.sourceInstructionIndex === undefined) continue;
    const i = item.sourceInstructionIndex;
    if (item.type === 'path') {
      const box = boxThrough(outer, item.x, item.y, item.x + item.width, item.y + item.height);
      if (item.paintType === 'none' || !rects.some((r) => contains(r, box))) continue;
      let from = i;
      while (from > 0 && PATH_OPS.has(ins[from - 1].operator)) from--;
      if (/^W/.test(ins[from - 1]?.operator ?? '')) {
        replace.set(i, [{ operator: 'n', operands: [], offset: 0 }]);
      } else {
        for (let j = from; j <= i; j++) replace.set(j, []);
      }
      removed++;
      continue;
    }
    const target = resolveRef(xobjects.get(item.name) ?? null!, objects);
    if (!(target instanceof PDFStream)) continue;
    const ctm = mul(item.ctm, outer);
    if (item.type === 'image') {
      const det = ctm.a * ctm.d - ctm.b * ctm.c;
      if (Math.abs(det) < 1e-9) continue;
      const back: Matrix = {
        a: ctm.d / det, b: -ctm.b / det, c: -ctm.c / det, d: ctm.a / det,
        e: (ctm.c * ctm.f - ctm.d * ctm.e) / det, f: (ctm.b * ctm.e - ctm.a * ctm.f) / det,
      };
      const areas = rects.map((r) => boxThrough(back, r.x, r.y, r.x + r.width, r.y + r.height))
        .map((b) => [Math.max(0, b.x), Math.max(0, 1 - b.y - b.height), Math.min(1, b.x + b.width), Math.min(1, 1 - b.y)] as const)
        .filter(([x0, y0, x1, y1]) => x1 - x0 > 1e-3 && y1 - y0 > 1e-3);
      if (areas.length === 0) continue;
      const full = areas.some(([x0, y0, x1, y1]) => x0 <= 0.002 && y0 <= 0.002 && x1 >= 0.998 && y1 >= 0.998);
      const next = full ? null : await blankPixels(target, areas, objects, scope.alloc);
      replace.set(i, next ? [{ operator: 'Do', operands: [put(next)], offset: 0 }] : []);
      dropped.add(item.name);
      removed++;
    } else if (depth < 12) {
      const numbers = (key: string) => target.dict.getArray(key)?.asNumbers();
      const [a, b, c, d, e, f] = numbers('Matrix') ?? [1, 0, 0, 1, 0, 0];
      const inner = mul({ a, b, c, d, e, f }, ctm);
      const bbox = numbers('BBox');
      if (bbox?.length === 4) {
        const box = boxThrough(inner, bbox[0], bbox[1], bbox[2], bbox[3]);
        if (!rects.some((r) => overlap(r.x, r.x + r.width, box.x, box.x + box.width) > 0 && overlap(r.y, r.y + r.height, box.y, box.y + box.height) > 0)) continue;
      }
      const own = resolveRef(target.dict.get('Resources') ?? null!, objects);
      const result = await redactContent(target.getBytes(), own instanceof PDFDict ? own : resources, scope, inner, depth + 1);
      if (result.removed === 0) continue;
      const dict = new PDFDict([...target.dict.entries()].filter(([key]) => key !== 'Filter' && key !== 'DecodeParms'));
      dict.set('Length', new PDFNumber(result.bytes.length));
      dict.set('Resources', result.resources);
      replace.set(i, [{ operator: 'Do', operands: [put(new PDFStream(dict, result.bytes, result.bytes))], offset: 0 }]);
      dropped.add(item.name);
      removed += result.removed;
      textOps += result.textOps;
    }
  }

  if (replace.size === 0) return { bytes, resources, removed: 0, textOps: 0 };
  const next = ins.flatMap((instruction, i) => replace.get(i) ?? [instruction]);
  // The originals must not stay in the file: forget the names nothing draws any more.
  const drawn = new Set(next.filter((x) => x.operator === 'Do').map((x) => (x.operands[0] instanceof PDFName ? x.operands[0].name : '')));
  for (const name of dropped) if (!drawn.has(name)) xobjects.delete(name);
  const nextResources = new PDFDict([...resources.entries()]);
  if (serial || dropped.size) nextResources.set('XObject', xobjects);
  return { bytes: compileInstructions(next), resources: nextResources, removed, textOps };
}

/** A copy of the image with the areas (fractions of its size, from the top left) wiped. Null if it can't be read. */
async function blankPixels(
  image: PDFStream, areas: (readonly [number, number, number, number])[],
  objects: Map<string, PDFObject>, alloc: (o: PDFObject) => PDFRef,
): Promise<PDFStream | null> {
  const decoded = await decodeImage(image, objects);
  if (!decoded) return null;
  const { width, height, stencil } = decoded;
  const rgba = new Uint8ClampedArray(decoded.data);
  for (const [x0, y0, x1, y1] of areas) {
    for (let y = Math.floor(y0 * height); y < Math.ceil(y1 * height); y++) {
      const from = (y * width + Math.floor(x0 * width)) * 4;
      const to = (y * width + Math.ceil(x1 * width)) * 4;
      for (let k = from; k < to; k += 4) { rgba[k] = 0; rgba[k + 1] = 0; rgba[k + 2] = 0; rgba[k + 3] = stencil ? 0 : 255; }
    }
  }
  const total = width * height;
  const make = async (samples: Uint8Array, colors: string | null, bits: number) => {
    const data = await flateEncode(samples);
    const dict = new PDFDict([
      ['Type', new PDFName('XObject')], ['Subtype', new PDFName('Image')],
      ['Width', new PDFNumber(width)], ['Height', new PDFNumber(height)],
      ['BitsPerComponent', new PDFNumber(bits)], ['Filter', new PDFName('FlateDecode')], ['Length', new PDFNumber(data.length)],
    ]);
    if (colors) dict.set('ColorSpace', new PDFName(colors));
    return new PDFStream(dict, data, samples);
  };
  const onePerBit = (isSet: (i: number) => boolean) => {
    const stride = Math.ceil(width / 8);
    const out = new Uint8Array(stride * height);
    for (let i = 0; i < total; i++) if (isSet(i)) out[Math.floor(i / width) * stride + ((i % width) >> 3)] |= 0x80 >> ((i % width) & 7);
    return out;
  };
  if (stencil) {
    const out = await make(onePerBit((i) => rgba[i * 4 + 3] < 128), null, 1);
    out.dict.set('ImageMask', new PDFBoolean(true));
    return out;
  }

  let gray = true;
  let twoTone = true;
  let clear = false;
  for (let k = 0; k < rgba.length; k += 4) {
    if (rgba[k] !== rgba[k + 1] || rgba[k] !== rgba[k + 2]) gray = false;
    if (rgba[k] !== 0 && rgba[k] !== 255) twoTone = false;
    if (rgba[k + 3] !== 255) clear = true;
  }
  const alpha = clear ? await make(Uint8Array.from({ length: total }, (_, i) => rgba[i * 4 + 3]), 'DeviceGray', 8) : null;
  let out: PDFStream;
  if (gray && twoTone) {
    out = await make(onePerBit((i) => rgba[i * 4] === 255), 'DeviceGray', 1);
  } else {
    const jpeg = /^(DCT|JPX)/.test(image.getFilters().at(-1) ?? '') ? await toJpeg(rgba, width, height) : null;
    if (jpeg) {
      out = new PDFStream(new PDFDict([
        ['Type', new PDFName('XObject')], ['Subtype', new PDFName('Image')],
        ['Width', new PDFNumber(width)], ['Height', new PDFNumber(height)], ['ColorSpace', new PDFName('DeviceRGB')],
        ['BitsPerComponent', new PDFNumber(8)], ['Filter', new PDFName('DCTDecode')], ['Length', new PDFNumber(jpeg.length)],
      ]), jpeg, jpeg);
    } else {
      const n = gray ? 1 : 3;
      const samples = new Uint8Array(total * n);
      for (let i = 0; i < total; i++) for (let c = 0; c < n; c++) samples[i * n + c] = rgba[i * 4 + c];
      out = await make(samples, gray ? 'DeviceGray' : 'DeviceRGB', 8);
    }
  }
  if (alpha) out.dict.set('SMask', alloc(alpha));
  return out;
}

/** Photos stay JPEG so the file doesn't balloon. */
async function toJpeg(rgba: Uint8ClampedArray, width: number, height: number): Promise<Uint8Array | null> {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const opaque = new Uint8ClampedArray(rgba);
  for (let k = 3; k < opaque.length; k += 4) opaque[k] = 255;
  ctx.putImageData(new ImageData(opaque, width, height), 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.93 });
  return new Uint8Array(await blob.arrayBuffer());
}
