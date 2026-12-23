/**
 * Glyph-outline text drawing for embedded TrueType fonts.
 *
 * The other text path re-shapes each run's Unicode with a browser font
 * (`fillText`), which depends on the browser accepting the embedded font and on
 * the text mapping back to the same glyphs. Neither holds in general: browsers
 * reject the minimal subsets many PDF writers embed, and complex scripts are
 * printed as shaped glyph IDs whose Unicode is lossy. Drawing the embedded
 * outlines by glyph ID at their exact PDF positions is what Acrobat does.
 */

import type { FontData } from '../fonts/font-parser';
import { simpleGlyphId } from '../fonts/font-repair';
import { getGlyphOutline, type GlyphOutline, type TTFFont } from '../fonts/truetype-parser';

type TRm = { a: number; b: number; c: number; d: number; e: number; f: number };

/**
 * Scripts that need shaping (reordering, conjuncts, contextual forms):
 * Hebrew/Arabic/Syriac/Thaana/NKo, Indic, Thai/Lao/Tibetan, Myanmar, Khmer,
 * and the Hebrew/Arabic presentation forms.
 */
export function isComplexScriptCodePoint(cp: number): boolean {
  return (
    (cp >= 0x0590 && cp <= 0x08ff) ||
    (cp >= 0x0900 && cp <= 0x0fff) ||
    (cp >= 0x1000 && cp <= 0x109f) ||
    (cp >= 0x1780 && cp <= 0x17ff) ||
    (cp >= 0xa8e0 && cp <= 0xa8ff) || // Devanagari Extended
    (cp >= 0xfb1d && cp <= 0xfdff) ||
    (cp >= 0xfe70 && cp <= 0xfeff)
  );
}

const outlineFontCache = new WeakMap<FontData, boolean>();

/**
 * True when this font's glyphs should be drawn from the embedded outlines:
 * an embedded TrueType (glyf) program, used directly or through an Identity CMap.
 */
export function usesGlyphOutlines(fontData: FontData | undefined): fontData is FontData & { ttfFont: TTFFont } {
  if (!fontData) return false;
  const cached = outlineFontCache.get(fontData);
  if (cached !== undefined) return cached;

  const ttf = fontData.ttfFont;
  const result = !!ttf && ttf.tables.has('glyf') && ttf.tables.has('loca')
    && (fontData.isComposite ? /^Identity-[HV]$/.test(fontData.encoding) : !fontData.charProcs);
  outlineFontCache.set(fontData, result);
  return result;
}

/** Glyph ID for a character code of a simple TrueType font or Identity-encoded CIDFontType2. */
export function outlineGlyphId(fontData: FontData, charCode: number): number {
  if (!fontData.isComposite) return simpleGlyphId(fontData, charCode);
  const map = fontData.cidToGid;
  if (map) return charCode < map.length ? map[charCode] : 0;
  return charCode;
}

/**
 * Fill one glyph outline. `tRm` maps text space (1 unit = 1 em) to the canvas'
 * current user space; `e`/`f` override its translation.
 * Returns false when the font has no outline for the glyph.
 */
export function drawOutlineGlyph(
  ctx: CanvasRenderingContext2D,
  ttf: TTFFont,
  glyphId: number,
  tRm: TRm,
  e: number,
  f: number,
): boolean {
  if (glyphId <= 0 || glyphId >= ttf.numGlyphs) return false;
  const k = 1 / (ttf.unitsPerEm || 1000);
  if (typeof Path2D !== 'undefined') {
    const path = glyphPath(ttf, glyphId);
    if (path === null) return false;
    ctx.save();
    ctx.transform(tRm.a * k, tRm.b * k, tRm.c * k, tRm.d * k, e, f);
    ctx.fill(path, 'nonzero');
    ctx.restore();
    return true;
  }
  const outline = getGlyphOutline(ttf, glyphId);
  if (!outline) return false;
  if (outline.commands.length === 0) return true; // blank glyph (space)
  ctx.save();
  ctx.transform(tRm.a * k, tRm.b * k, tRm.c * k, tRm.d * k, e, f);
  ctx.beginPath();
  tracePath(ctx, outline);
  ctx.fill('nonzero');
  ctx.restore();
  return true;
}

const pathCache = new WeakMap<TTFFont, Map<number, Path2D | null>>();

function glyphPath(ttf: TTFFont, glyphId: number): Path2D | null {
  let cache = pathCache.get(ttf);
  if (!cache) pathCache.set(ttf, cache = new Map());
  let path = cache.get(glyphId);
  if (path === undefined) {
    const outline = getGlyphOutline(ttf, glyphId);
    path = outline ? new Path2D() : null;
    if (outline && path) tracePath(path, outline);
    cache.set(glyphId, path);
  }
  return path;
}

function tracePath(to: CanvasPath, outline: GlyphOutline): void {
  for (const cmd of outline.commands) {
    const a = cmd.args;
    switch (cmd.type) {
      case 'M': to.moveTo(a[0], a[1]); break;
      case 'L': to.lineTo(a[0], a[1]); break;
      case 'Q': to.quadraticCurveTo(a[0], a[1], a[2], a[3]); break;
      case 'C': to.bezierCurveTo(a[0], a[1], a[2], a[3], a[4], a[5]); break;
      case 'Z': to.closePath(); break;
    }
  }
}
