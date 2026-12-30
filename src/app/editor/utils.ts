import type { TextRun, ImageItem, PathItem, FontData, TextLine } from '@/engine';
import {
  EMOJI_FONT_FALLBACKS,
  hitTestTextLine,
  findNearestTextLine,
  caretIndexFromLineX,
  lineXFromCaretIndex,
  computeEditPreview,
  computeLineHeight,
} from '@/engine';

export { hitTestTextLine, findNearestTextLine, caretIndexFromLineX, lineXFromCaretIndex, computeEditPreview, computeLineHeight };

/** Bounds for a logical text line. */
export function getLineBounds(line: TextLine): { x: number; y: number; width: number; height: number } {
  return { x: line.x, y: line.y, width: line.width, height: line.height };
}

/** Compute bounding box for a text run in PDF coordinates. */
export function getRunBounds(run: TextRun): { x: number; y: number; width: number; height: number } {
  if (run.glyphs.length > 0) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const tRm = run.glyphs[0].tRm;
    const fontSize = Math.sqrt(tRm.c * tRm.c + tRm.d * tRm.d) || run.glyphs[0].fontSize || run.fontSize || 12;
    for (let g = 0; g < run.glyphs.length; g++) {
      const glyph = run.glyphs[g];
      if (glyph.tRm.e < minX) minX = glyph.tRm.e;
      if (glyph.tRm.e + glyph.width > maxX) maxX = glyph.tRm.e + glyph.width;
      if (glyph.tRm.f < minY) minY = glyph.tRm.f;
      if (glyph.tRm.f > maxY) maxY = glyph.tRm.f;
    }
    return {
      x: minX,
      y: minY - fontSize * 0.2,
      width: maxX - minX,
      height: (maxY - minY) + fontSize * 1.1,
    };
  }
  return { x: run.x, y: run.y, width: run.width, height: run.height || run.fontSize || 12 };
}

/** Strip subset prefix (ABCDEF+) from a PDF BaseFont name. */
export function stripPdfFontPrefix(baseFont: string): string {
  const plus = baseFont.indexOf('+');
  return plus >= 0 ? baseFont.slice(plus + 1) : baseFont;
}

/**
 * Map a PDF resource name (F1, F2, …) / BaseFont to a sidebar-friendly family.
 * Prefer embedded BaseFont; never show raw resource ids like "F2" when we can map them.
 */
export function getDisplayFontFamily(fontName: string, fontData?: FontData): string {
  const raw = stripPdfFontPrefix(fontData?.baseFont || fontName || '');
  const lower = raw.toLowerCase();

  if (!raw || /^f\d+$/i.test(raw)) return 'Helvetica';
  if (lower.includes('arial black')) return 'Arial Black';
  if (lower.includes('arial')) return 'Arial';
  if (lower.includes('helv') || lower.includes('albany')) return 'Helvetica';
  if (lower.includes('times') || lower.includes('roman') || lower.includes('cmr') || lower.includes('thorndale')) return 'Times New Roman';
  if (lower.includes('courier') || lower.includes('mono') || lower.includes('cumberland')) return 'Courier New';
  if (lower.includes('georgia')) return 'Georgia';
  if (lower.includes('verdana')) return 'Verdana';
  if (lower.includes('trebuchet')) return 'Trebuchet MS';
  if (lower.includes('palatino') || lower.includes('palladio')) return 'Palatino';
  if (lower.includes('garamond')) return 'Garamond';
  if (lower.includes('comic')) return 'Comic Sans MS';
  if (lower.includes('impact')) return 'Impact';
  if (lower.includes('tahoma')) return 'Tahoma';
  if (lower.includes('calibri')) return 'Calibri';
  if (lower.includes('cambria')) return 'Cambria';
  if (lower.includes('consolas')) return 'Consolas';
  if (lower.includes('segoe')) return 'Segoe UI';
  if (lower.includes('roboto')) return 'Roboto';
  if (lower.includes('montserrat')) return 'Montserrat';
  if (lower.includes('inter')) return 'Inter';
  if (lower.includes('lato')) return 'Lato';
  if (lower.includes('opensans') || lower.includes('open sans')) return 'Open Sans';

  // Drop style suffixes for display (Bold/Italic/…)
  const cleaned = raw
    .replace(/[-,]?(Bold|Italic|Oblique|Regular|Medium|Light|Black|SemiBold|BoldItalic|BoldOblique)+$/i, '')
    .replace(/MT$/i, '')
    .trim();
  return cleaned || 'Helvetica';
}

/** Build CSS font family + weight/style for overlay text preview. */
export function getOverlayFontFamily(fontName: string, fontData?: FontData): string {
  if (fontData?.fontBytes && fontData.baseFont) {
    const stripped = stripPdfFontPrefix(fontData.baseFont);
    const display = getDisplayFontFamily(fontName, fontData);
    // Glyphs missing from the embedded subset fall back to a family of the
    // same kind (FontDescriptor /Flags bit 2 = Serif), BE-207.
    const flags = fontData.flags;
    const generic = `${EMOJI_FONT_FALLBACKS}, ${flags !== undefined && (flags & 0b11) === 0 ? 'Helvetica, Arial, sans-serif' : 'serif'}`;
    return `"${stripped}", "${fontData.baseFont}", "${display}", ${generic}`;
  }
  // Match canvas renderer — Standard14 faces must use the same cssFamily or
  // mid-line inserts look like a different (often lighter) face than neighbors.
  if (fontData?.standardMetrics?.cssFamily) {
    return fontData.standardMetrics.cssFamily;
  }
  const lower = (fontData?.baseFont || fontName).toLowerCase();
  if (lower.includes('courier') || lower.includes('mono') || lower.includes('cumberland')) return '"Courier New", monospace';
  if (lower.includes('times') || lower.includes('roman') || lower.includes('cmr') || lower.includes('thorndale')) {
    return '"Times New Roman", Times, serif';
  }
  if (lower.includes('helv') || lower.includes('arial') || lower.includes('albany')) return 'Helvetica, Arial, sans-serif';
  return '"Times New Roman", Times, serif';
}

/** CSS weight/style matching the PDF face so the edit overlay matches canvas. */
export function getOverlayFontStyle(fontName: string, fontData?: FontData): {
  fontWeight: string;
  fontStyle: string;
} {
  if (fontData?.standardMetrics) {
    return {
      fontWeight: fontData.standardMetrics.isBold ? 'bold' : 'normal',
      fontStyle: fontData.standardMetrics.isItalic ? 'italic' : 'normal',
    };
  }
  if ((fontData?.fontWeight ?? 0) >= 600) {
    return { fontWeight: 'bold', fontStyle: 'normal' };
  }
  const source = fontData?.baseFont || fontName;
  const lower = source.replace(/^.*\+/, '').toLowerCase();
  return {
    fontWeight: /bold|black|heavy|semibold|demibold/.test(lower) ? 'bold' : 'normal',
    fontStyle: /italic|oblique/.test(lower) ? 'italic' : 'normal',
  };
}

/**
 * Convert a canvas CSS‐pixel mouse position to PDF user‐space coordinates.
 * `pageWidth`/`pageHeight` are the page as displayed; pass the page's
 * /Rotate as `rotate` to undo the turn the renderer applies to the canvas.
 */
export function canvasToPdf(
  cssX: number,
  cssY: number,
  scale: number,
  pageWidth: number,
  pageHeight: number,
  mediaBoxX: number,
  mediaBoxY: number,
  rotate = 0,
): { pdfX: number; pdfY: number } {
  const x = cssX / scale;
  const y = cssY / scale;
  switch (((rotate % 360) + 360) % 360) {
    case 90:
      return { pdfX: mediaBoxX + y, pdfY: mediaBoxY + x };
    case 180:
      return { pdfX: mediaBoxX + pageWidth - x, pdfY: mediaBoxY + y };
    case 270:
      return { pdfX: mediaBoxX + pageHeight - y, pdfY: mediaBoxY + pageWidth - x };
    default:
      return { pdfX: x + mediaBoxX, pdfY: (mediaBoxY + pageHeight) - y };
  }
}

/**
 * Placed images and signatures are positioned in the page as displayed (PDF
 * points, origin bottom-left of the turned page). On a /Rotate page, move a
 * box from that space into the page's own user space: returns its top-left
 * for drawing at the same size, turned by `rotation` degrees clockwise so it
 * still looks upright once the viewer applies /Rotate.
 */
export function displayBoxToPage(
  x: number,
  yTop: number,
  width: number,
  height: number,
  page: { mediaBox: { x: number; y: number; width: number; height: number }; rotate: number },
  /**
   * The height `yTop` is measured down from. Signatures use the displayed
   * height (the default); floating images are laid out against the MediaBox
   * height whatever the rotation, so they pass `page.mediaBox.height`.
   */
  yReferenceHeight?: number,
): { x: number; yTop: number; rotation: number } {
  const rotate = ((page.rotate % 360) + 360) % 360;
  if (rotate === 0) return { x, yTop, rotation: 0 };
  const { mediaBox: mb } = page;
  const sideways = rotate === 90 || rotate === 270;
  const dispW = sideways ? mb.height : mb.width;
  const dispH = sideways ? mb.width : mb.height;
  // Centre of the box in displayed canvas units (1 pt = 1 unit, origin top-left)…
  const cx = x + width / 2 - mb.x;
  const cy = mb.y + (yReferenceHeight ?? dispH) - (yTop - height / 2);
  // …and in the page's user space.
  const c = canvasToPdf(cx, cy, 1, dispW, dispH, mb.x, mb.y, rotate);
  return { x: c.pdfX - width / 2, yTop: c.pdfY + height / 2, rotation: -rotate };
}

/** Convert PDF user‐space coordinates to canvas CSS pixels. */
export function pdfToCanvas(
  pdfX: number,
  pdfY: number,
  scale: number,
  pageHeight: number,
  mediaBoxX: number,
  mediaBoxY: number,
): { cssX: number; cssY: number } {
  return {
    cssX: (pdfX - mediaBoxX) * scale,
    cssY: ((mediaBoxY + pageHeight) - pdfY) * scale,
  };
}

/**
 * CSS rectangle on the displayed page for a box given in unrotated page space (PDF units).
 * The renderer turns /Rotate pages clockwise, so overlays must turn the same way.
 */
export function pdfBoxToCanvasRect(
  box: { x: number; y: number; width: number; height: number },
  page: { mediaBox: { x: number; y: number; width: number; height: number }; rotate: number },
  scale: number,
): { left: number; top: number; width: number; height: number } {
  const { mediaBox } = page;
  const rot = ((page.rotate % 360) + 360) % 360;
  const dispW = (rot === 90 || rot === 270 ? mediaBox.height : mediaBox.width) * scale;
  const dispH = (rot === 90 || rot === 270 ? mediaBox.width : mediaBox.height) * scale;
  const corners = [
    pdfToCanvas(box.x, box.y + box.height, scale, mediaBox.height, mediaBox.x, mediaBox.y),
    pdfToCanvas(box.x + box.width, box.y, scale, mediaBox.height, mediaBox.x, mediaBox.y),
  ].map(({ cssX: x, cssY: y }) => {
    if (rot === 90) return { x: dispW - y, y: x };
    if (rot === 180) return { x: dispW - x, y: dispH - y };
    if (rot === 270) return { x: y, y: dispH - x };
    return { x, y };
  });
  const left = Math.min(corners[0].x, corners[1].x);
  const top = Math.min(corners[0].y, corners[1].y);
  return {
    left,
    top,
    width: Math.abs(corners[1].x - corners[0].x),
    height: Math.abs(corners[1].y - corners[0].y),
  };
}

/** Hit-test: find the TextRun under a given PDF coordinate. */
export function hitTestTextRuns(
  pdfX: number,
  pdfY: number,
  textRuns: TextRun[],
): TextRun | null {
  for (let i = textRuns.length - 1; i >= 0; i--) {
    const run = textRuns[i];

    // For runs with glyphs, compute bounds from glyph positions
    if (run.glyphs.length > 0) {
      const first = run.glyphs[0];
      const last  = run.glyphs[run.glyphs.length - 1];
      const fontSize = first.fontSize || 12;

      // Compute horizontal bounds from all glyphs (not just first/last)
      // This handles cases where glyphs aren't strictly left-to-right
      let minX = Infinity, maxX = -Infinity;
      let minY = Infinity, maxY = -Infinity;
      for (let g = 0; g < run.glyphs.length; g++) {
        const glyph = run.glyphs[g];
        const gx = glyph.tRm.e;
        const gy = glyph.tRm.f;
        if (gx < minX) minX = gx;
        if (gx + glyph.width > maxX) maxX = gx + glyph.width;
        if (gy < minY) minY = gy;
        if (gy > maxY) maxY = gy;
      }

      // Generous padding — crucial for headings, brackets, small text
      const hPad = Math.max(4, fontSize * 0.15);
      const left   = minX - hPad;
      const right  = maxX + hPad;
      // Ensure minimum width for narrow/single-char runs
      const minWidth = fontSize * 0.6;
      const width = right - left;
      const adjustedLeft = width < minWidth ? left - (minWidth - width) / 2 : left;
      const adjustedRight = width < minWidth ? right + (minWidth - width) / 2 : right;

      const bottom = minY - fontSize * 0.4;
      const top    = maxY + fontSize * 1.0;

      if (pdfX >= adjustedLeft && pdfX <= adjustedRight && pdfY >= bottom && pdfY <= top) {
        return run;
      }
    } else if (run.width > 0 && run.height > 0) {
      // Fallback for runs with no glyphs — use the run's own bounding box
      const pad = 4;
      if (
        pdfX >= run.x - pad && pdfX <= run.x + run.width + pad &&
        pdfY >= run.y - pad && pdfY <= run.y + run.height + pad
      ) {
        return run;
      }
    }
  }
  return null;
}

/**
 * Find the nearest TextRun to a PDF coordinate within a proximity threshold.
 * Used as fallback when direct hit testing fails — enables "click near text" editing.
 */
export function findNearestTextRun(
  pdfX: number,
  pdfY: number,
  textRuns: TextRun[],
  maxDistance: number = 15,
): TextRun | null {
  let bestRun: TextRun | null = null;
  let bestDist = maxDistance;

  for (let i = 0; i < textRuns.length; i++) {
    const run = textRuns[i];
    if (run.glyphs.length === 0 && run.width <= 0) continue;

    let runLeft: number, runRight: number, runBottom: number, runTop: number;

    if (run.glyphs.length > 0) {
      const fontSize = run.glyphs[0].fontSize || 12;
      runLeft = Infinity; runRight = -Infinity;
      runBottom = Infinity; runTop = -Infinity;
      for (let g = 0; g < run.glyphs.length; g++) {
        const glyph = run.glyphs[g];
        if (glyph.tRm.e < runLeft) runLeft = glyph.tRm.e;
        if (glyph.tRm.e + glyph.width > runRight) runRight = glyph.tRm.e + glyph.width;
        if (glyph.tRm.f < runBottom) runBottom = glyph.tRm.f;
        if (glyph.tRm.f > runTop) runTop = glyph.tRm.f;
      }
      runBottom -= fontSize * 0.3;
      runTop += fontSize * 0.85;
    } else {
      runLeft = run.x;
      runRight = run.x + run.width;
      runBottom = run.y;
      runTop = run.y + run.height;
    }

    // Distance from point to bounding box
    const dx = pdfX < runLeft ? runLeft - pdfX : pdfX > runRight ? pdfX - runRight : 0;
    const dy = pdfY < runBottom ? runBottom - pdfY : pdfY > runTop ? pdfY - runTop : 0;
    const dist = Math.sqrt(dx * dx + dy * dy);

    if (dist < bestDist) {
      bestDist = dist;
      bestRun = run;
    }
  }

  return bestRun;
}

/** Hit-test: find an ImageItem or PathItem under a PDF coordinate. */
export function hitTestDisplayItems(
  pdfX: number,
  pdfY: number,
  items: (ImageItem | PathItem)[],
): ImageItem | PathItem | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.width <= 0 || item.height <= 0) continue;
    if (
      pdfX >= item.x && pdfX <= item.x + item.width &&
      pdfY >= item.y && pdfY <= item.y + item.height
    ) {
      return item;
    }
  }
  return null;
}

/**
 * Given a PDF X coordinate within a text run, find the character index
 * for caret placement (0 = before first char, glyphs.length = after last).
 */
export function caretIndexFromPdfX(pdfX: number, run: TextRun): number {
  const glyphs = run.glyphs;
  if (glyphs.length === 0) return 0;
  // Walk through each glyph and find the midpoint boundary
  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    const mid = g.tRm.e + g.width / 2;
    if (pdfX < mid) return i;
  }
  return glyphs.length;
}

/** Convert #RRGGBB to [r,g,b] where each is 0-1 */
export function hexToRGB(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  if (clean.length === 3) {
    return [
      parseInt(clean[0]+clean[0], 16) / 255,
      parseInt(clean[1]+clean[1], 16) / 255,
      parseInt(clean[2]+clean[2], 16) / 255,
    ];
  }
  return [
    parseInt(clean.substring(0,2), 16) / 255,
    parseInt(clean.substring(2,4), 16) / 255,
    parseInt(clean.substring(4,6), 16) / 255,
  ];
}

/**
 * Extract image pixel data from an embedded PDF ImageItem and convert to a JPEG Data URL.
 */
export async function extractImageItemDataUrl(
  item: ImageItem,
  page: import('@/engine').PDFPageInfo,
  objects: Map<string, import('@/engine').PDFObject>,
): Promise<string | null> {
  try {
    const { getResource, decodeImage, PDFStream } = await import('@/engine');
    const xobj = getResource(page.resources, 'XObject', item.name, objects);
    if (!(xobj instanceof PDFStream)) return null;

    const decoded = await decodeImage(xobj, objects);
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) return null;

    const canvas = document.createElement('canvas');
    canvas.width = decoded.width;
    canvas.height = decoded.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    // Fill white background for JPEG rendering
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const imgData = new ImageData(new Uint8ClampedArray(decoded.data), decoded.width, decoded.height);
    ctx.putImageData(imgData, 0, 0);

    return canvas.toDataURL('image/jpeg', 0.95);
  } catch (err) {
    console.warn('[extractImageItemDataUrl] Failed to extract image:', err);
    return null;
  }
}

/** Where the line from a point on the page to one off it crosses the page's edge. */
export function edgePoint(
  inside: { x: number; y: number }, outside: { x: number; y: number }, width: number, height: number,
): { x: number; y: number } {
  const [dx, dy] = [outside.x - inside.x, outside.y - inside.y];
  const reach = (from: number, d: number, end: number) => (d > 0 ? (end - from) / d : d < 0 ? -from / d : Infinity);
  const t = Math.max(0, Math.min(1, reach(inside.x, dx, width), reach(inside.y, dy, height)));
  return { x: inside.x + dx * t, y: inside.y + dy * t };
}

/** An ink colour as an icon's line: darkened on white or lightened on black until it can be seen. */
export function visibleInk(color: string, dark: boolean): string {
  const rgb = hexToRGB(color);
  const light = (c: number[]) => {
    const [r, g, b] = c.map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const paper = dark ? 0.006 : 1;
  const contrast = (c: number[]) => { const l = light(c); return (Math.max(l, paper) + 0.05) / (Math.min(l, paper) + 0.05); };
  let c: number[] = [...rgb];
  for (let i = 0; i < 20 && contrast(c) < 3; i++) c = c.map(v => (dark ? v + (1 - v) * 0.12 : v * 0.9));
  return `#${c.map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;
}
