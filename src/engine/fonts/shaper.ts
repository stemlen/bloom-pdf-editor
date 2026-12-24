/**
 * Text shaping for scripts whose letters join and reorder (Devanagari), using
 * HarfBuzz. The WebAssembly module is large, so it loads only when needed;
 * `shapeText` returns null until `loadShaper` has finished.
 *
 * public/harfbuzz holds the files of the harfbuzzjs package unchanged; they are
 * imported by URL because its Node.js branch can't be bundled for browsers.
 */

import type { FallbackFace } from './embedded-fallback';

type HarfBuzz = typeof import('harfbuzzjs');

export interface ShapedGlyph {
  gid: number;
  /** Offsets from the start of the text and advance, in ems. */
  dx: number;
  dy: number;
  advance: number;
}

let hb: HarfBuzz | null = null;
let loading: Promise<void> | null = null;
const fonts = new Map<string, InstanceType<HarfBuzz['Font']>>();

/** Use an already loaded HarfBuzz (tests import the npm package directly). */
export function setShaper(module: HarfBuzz): void {
  hb = module;
}

export function loadShaper(): Promise<void> {
  const url = '/harfbuzz/index.mjs';
  loading ??= (import(/* webpackIgnore: true */ /* turbopackIgnore: true */ /* @vite-ignore */ url) as Promise<HarfBuzz>).then(
    setShaper,
    (err) => {
      loading = null;
      console.warn('[fonts] Couldn\'t load the text shaper:', err);
    },
  );
  return loading;
}

export function shapeText(face: FallbackFace, text: string): ShapedGlyph[] | null {
  if (!hb) return null;
  let font = fonts.get(face.key);
  if (!font) {
    const { bytes } = face;
    const blob = new hb.Blob(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    font = new hb.Font(new hb.Face(blob));
    fonts.set(face.key, font);
  }
  const buffer = new hb.Buffer();
  buffer.addText(text);
  buffer.guessSegmentProperties();
  hb.shape(font, buffer);
  const positions = buffer.getGlyphPositions();
  const em = face.ttf.unitsPerEm;
  let pen = 0;
  const out: ShapedGlyph[] = [];
  buffer.getGlyphInfos().forEach((info, i) => {
    const p = positions[i];
    out.push({ gid: info.codepoint, dx: (pen + p.xOffset) / em, dy: p.yOffset / em, advance: p.xAdvance / em });
    pen += p.xAdvance;
  });
  // A missing letter is drawn as an empty box: let the caller fall back instead.
  return out.some(g => g.gid === 0) ? null : out;
}
