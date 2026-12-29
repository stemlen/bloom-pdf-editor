/** Which font name to write to Word for a PDF font, and how its letters compare in width. */

import { getFallbackFace, loadFallbackFonts, type FallbackFamily } from '../../fonts/embedded-fallback';
import type { FontData } from '../../fonts/font-parser';
import { charCodeToGlyphId, getGlyphWidth } from '../../fonts/truetype-parser';
import { resolveRunStyleFlags } from '../../flow/metrics';

export interface WordFont {
  name: string;
  bold: boolean;
  italic: boolean;
  /** Bundled font with the same letter widths as `name`, when there is one. */
  metrics?: FallbackFamily;
  /** The document's own font is not (a clone of) `name`, so widths need adjusting. */
  substituted: boolean;
}

const KNOWN: Array<[RegExp, string, FallbackFamily]> = [
  [/^(arial|helvetica|liberationsans|arimo|nimbussan|freesans|bloomsans|bloom-sans)/, 'Arial', 'sans'],
  [/^(timesnewroman|times|liberationserif|tinos|nimbusrom|freeserif|bloomserif|bloom-serif)/, 'Times New Roman', 'serif'],
  [/^(couriernew|courier|liberationmono|cousine|nimbusmon|freemono|bloommono|bloom-mono)/, 'Courier New', 'mono'],
  [/^(calibri|carlito|bloomcarl|bloom-carl)/, 'Calibri', 'carlito'],
  [/^(cambria|caladea|bloomcala|bloom-cala)/, 'Cambria', 'caladea'],
];

/** Fonts that only exist inside TeX documents. */
const TEX = /^(cm(r|b|ti|sl|bx|csc|u|mi|sy|ex|dunh)|sfrm|sfbx|sfti|sfsl|sfcc|lmr|lmroman|eur|eus|msam|msbm|rsfs)/;
const TEX_SANS = /^(cmss|sfss|lmsans|lmss)/;
const TEX_MONO = /^(cmtt|sftt|lmmono|lmtt)/;

/** Hindi fonts that come with the system: a Mac has no Nirmala UI, Windows no Kohinoor. */
const HINDI_WINDOWS = 'Nirmala UI';
const HINDI_MAC = 'Kohinoor Devanagari';
const hindiFont = () => (typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent) ? HINDI_MAC : HINDI_WINDOWS);

/** The font to use where `name` isn't installed, for the file's font table. */
export function otherName(name: string): string | undefined {
  if (name === HINDI_WINDOWS) return HINDI_MAC;
  if (name === 'Zapf Dingbats') return 'Segoe UI Symbol';
  return /devanagari|mangal|hind\b|aparajita|kokila|utsaah/i.test(name) ? HINDI_WINDOWS : undefined;
}

export function baseName(font: FontData | undefined, resource: string): string {
  return (font?.baseFont || font?.descriptorName || (/^[A-Z]{1,2}\d+$/.test(resource) ? '' : resource)).replace(/^.*\+/, '');
}

export function wordFontFor(resource: string, font: FontData | undefined, hindi: boolean): WordFont {
  const raw = baseName(font, resource);
  const flags = resolveRunStyleFlags(resource, font);
  const key = raw.toLowerCase().replace(/[\s_]/g, '');
  // TeX names its styles with letters: cmbx = bold extended, cmti = italic.
  const bold = flags.bold || /^(cmb|sfbx|lmbx|cmssbx)/.test(key) || /(-|,)(bd|semibold|demi)/.test(key);
  const italic = flags.italic || /^(cmti|cmsl|cmmi|sfti|sfsl|lmri)/.test(key) || (font?.italicAngle ?? 0) !== 0;
  for (const [pattern, name, metrics] of KNOWN) {
    if (pattern.test(key) && !/narrow|condensed|black|rounded/.test(key)) return { name, bold, italic, metrics, substituted: false };
  }
  if (/zapfdingbats/.test(key)) return { name: 'Zapf Dingbats', bold: false, italic, substituted: false };
  if (hindi && (!raw || /bloom-?devanagari/.test(key))) return { name: hindiFont(), bold, italic, substituted: true };
  if (TEX_MONO.test(key)) return { name: 'Courier New', bold, italic, metrics: 'mono', substituted: true };
  if (TEX_SANS.test(key)) return { name: 'Arial', bold, italic, metrics: 'sans', substituted: true };
  if (TEX.test(key)) return { name: 'Times New Roman', bold, italic, metrics: 'serif', substituted: true };
  if (!raw) {
    const serif = ((font?.flags ?? 0) & 2) !== 0;
    return { name: serif ? 'Times New Roman' : 'Arial', bold, italic, metrics: serif ? 'serif' : 'sans', substituted: true };
  }
  return { name: displayName(raw), bold, italic, substituted: false };
}

/** "OpenSans-SemiBoldItalic" → "Open Sans SemiBold": the family name Word looks fonts up by. */
function displayName(raw: string): string {
  const [family, style = ''] = raw.replace(/(PS)?MT$/, '').split(/[-,]/);
  const spaced = family.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/_/g, ' ');
  const weight = /(Thin|ExtraLight|Light|Medium|SemiBold|Black|Condensed|Narrow)/.exec(style)?.[1];
  const special: Record<string, string> = { 'Segoe UI': 'Segoe UI', 'Mac Mahon': 'MacMahon', 'Nirmala UI': 'Nirmala UI' };
  return (special[spaced] ?? spaced) + (weight ? ` ${weight}` : '');
}

export async function loadMetrics(fonts: Iterable<WordFont>): Promise<void> {
  const sample: Record<string, string> = { sans: 'Arial', serif: 'Times', mono: 'Courier', carlito: 'Calibri', caladea: 'Cambria' };
  const wanted = new Map<string, WordFont>();
  for (const f of fonts) if (f.metrics) wanted.set(`${f.metrics}/${f.bold}/${f.italic}`, f);
  await Promise.all([...wanted.values()].map(f => loadFallbackFonts({ baseFont: sample[f.metrics!], flags: 0 }, f)));
}

/** Width of `ch` in ems in the font written to Word, if known. */
export function wordCharWidth(font: WordFont, ch: string): number | null {
  if (!font.metrics) return null;
  const face = getFallbackFace(font.metrics, font.bold, font.italic);
  const gid = face ? charCodeToGlyphId(face.ttf, ch.codePointAt(0)!) : 0;
  return face && gid ? getGlyphWidth(face.ttf, gid) / face.ttf.unitsPerEm : null;
}
