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
  /** Letters set narrower or wider than the font has them (1 = as they are). */
  stretch?: number;
  /** No computer can be expected to have it. */
  rare?: boolean;
  /** Every computer with Word has it. */
  common?: boolean;
  /** Size compared with the PDF, where that makes the lines as long. */
  zoom?: number;
  /** Its own name, for when it goes into the file. */
  own?: string;
  /** Set for fonts that go into the Word file: letter → width in ems. */
  widths?: Map<number, number>;
  /** Font and text to write for one glyph of such a font. */
  pick?: (code: number, text: string) => { word: WordFont; text: string };
  /** Tell it how wide a space between words is, for fonts that have none. */
  gap?: (ems: number) => void;
}

const KNOWN: Array<[RegExp, string, FallbackFamily]> = [
  [/^(arial|helvetica|liberationsans|arimo|nimbussan|freesans|bloomsans|bloom-sans)/, 'Arial', 'sans'],
  [/^(timesnewroman|times|liberationserif|tinos|nimbusrom|freeserif|bloomserif|bloom-serif)/, 'Times New Roman', 'serif'],
  [/^(couriernew|courier|liberationmono|cousine|nimbusmon|freemono|bloommono|bloom-mono)/, 'Courier New', 'mono'],
  [/^(calibri|carlito|bloomcarl|bloom-carl)/, 'Calibri', 'carlito'],
  [/^(cambria|caladea|bloomcala|bloom-cala)/, 'Cambria', 'caladea'],
];

/** Fonts that come with Windows, macOS or Office. */
const OFFICE = /^(georgia|verdana|tahoma|trebuchet|segoe|comicsans|centurygothic|garamond|bookantiqua|palatino|impact|franklingothic|gillsans|arialblack|candara|consolas|constantia|corbel|lucida|bookman|rockwell|century|aptos|bahnschrift|baskerville|didot|futura|optima|menlo|monaco|symbol|wingdings|webdings|sim(sun|hei)|(ms|mspgothic|msgothic|msmincho|meiryo|yugothic)|microsoft|mingliu|malgun|batang|gulim|dengxian|kaiti|fangsong|mangal|nirmala)/;

/** Fonts that only exist inside TeX documents. */
const TEX = /^(cm(r|b|ti|sl|bx|csc|u|mi|sy|ex|dunh)|sfrm|sfbx|sfti|sfsl|sfcc|lmr|lmroman|eur|eus|msam|msbm|rsfs)/;
const TEX_SANS = /^(cmss|sfss|lmsans|lmss)/;
const TEX_MONO = /^(cmtt|sftt|lmmono|lmtt)/;

/** Hindi fonts that come with the system: a Mac has no Nirmala UI, Windows no Kohinoor. */
const HINDI_WINDOWS = 'Nirmala UI';
const HINDI_MAC = 'Kohinoor Devanagari';
const hindiFont = () => (typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent) ? HINDI_MAC : HINDI_WINDOWS);

const WINDOWS_HINDI = /^(nirmala|mangal|aparajita|kokila|utsaah)/;
/** The bundled Hindi font: complete, so Word can join the letters. */
export const OWN_HINDI = 'Bloom Devanagari';

/** The font to use where `name` isn't installed, for the file's font table. */
export function otherName(name: string): string | undefined {
  if (name === HINDI_WINDOWS) return HINDI_MAC;
  if (name === 'Zapf Dingbats') return 'Segoe UI Symbol';
  if (name === OWN_HINDI) return undefined;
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
    if (pattern.test(key) && !/narrow|condensed|black|rounded/.test(key)) return { name, bold, italic, metrics, substituted: false, common: true };
  }
  // Arial Narrow is Arial at 82%, and not everybody has it.
  if (/^arialnarrow/.test(key)) return { name: 'Arial', bold, italic, metrics: 'sans', substituted: false, common: true, stretch: 0.82 };
  if (/zapfdingbats/.test(key)) return { name: 'Zapf Dingbats', bold: false, italic, substituted: false };
  if (hindi) {
    // Fonts of Windows stay where Word will find them; for the others ours goes along.
    const system = WINDOWS_HINDI.test(key) && hindiFont() === HINDI_WINDOWS;
    return { name: system ? displayName(raw) : OWN_HINDI, bold, italic, substituted: false };
  }
  if (TEX_MONO.test(key)) return { name: 'Courier New', bold, italic, metrics: 'mono', substituted: true, own: raw };
  if (TEX_SANS.test(key)) return { name: 'Arial', bold, italic, metrics: 'sans', substituted: true, own: raw };
  if (TEX.test(key)) return { name: 'Times New Roman', bold, italic, metrics: 'serif', substituted: true, own: raw };
  if (!raw) {
    const serif = ((font?.flags ?? 0) & 2) !== 0;
    return { name: serif ? 'Times New Roman' : 'Arial', bold, italic, metrics: serif ? 'serif' : 'sans', substituted: true, own: 'Embedded' };
  }
  return { name: displayName(raw), bold, italic, substituted: false, rare: !OFFICE.test(key) };
}

/** "OpenSans-SemiBoldItalic" → "Open Sans SemiBold": the family name Word looks fonts up by. */
function displayName(raw: string): string {
  const [family, style = ''] = raw.replace(/(PS)?MT$/, '').split(/[-,]/);
  const spaced = family.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/_/g, ' ');
  const weight = /(Thin|ExtraLight|Light|Medium|SemiBold|Black|Condensed|Narrow)/.exec(style)?.[1];
  const special: Record<string, string> = { 'Segoe UI': 'Segoe UI', 'Mac Mahon': 'MacMahon', 'Nirmala UI': 'Nirmala UI' };
  return (special[spaced] ?? spaced) + (weight ? ` ${weight}` : '');
}

const STAND_INS: Array<[string, FallbackFamily, string]> = [
  ['Arial', 'sans', 'Arial'], ['Times New Roman', 'serif', 'Times'], ['Courier New', 'mono', 'Courier'], ['Calibri', 'carlito', 'Calibri'], ['Cambria', 'caladea', 'Cambria'],
];

/** For a font that can't come along and that nobody has: the one whose letters are most nearly as wide. */
export async function standIn(font: WordFont, widths: Map<number, number>): Promise<void> {
  await Promise.all(STAND_INS.map(([, , sample]) => loadFallbackFonts({ baseFont: sample, flags: 0 }, font)));
  let best = Infinity;
  for (const [name, family] of STAND_INS) {
    const face = getFallbackFace(family, font.bold, font.italic);
    if (!face) continue;
    let [far, n] = [0, 0];
    for (const [cp, w] of widths) {
      const gid = cp > 0x40 && cp < 0x7b ? charCodeToGlyphId(face.ttf, cp) : 0;
      if (!gid || !w) continue;
      far += Math.abs(getGlyphWidth(face.ttf, gid) / face.ttf.unitsPerEm - w);
      n++;
    }
    if (n > 3 && far / n < best) { best = far / n; Object.assign(font, { name, metrics: family }); }
  }
  if (font.metrics) Object.assign(font, { substituted: true, widths: undefined, rare: false });
}

export async function loadMetrics(fonts: Iterable<WordFont>): Promise<void> {
  const sample: Record<string, string> = { sans: 'Arial', serif: 'Times', mono: 'Courier', carlito: 'Calibri', caladea: 'Cambria' };
  const wanted = new Map<string, WordFont>();
  for (const f of fonts) if (f.metrics) wanted.set(`${f.metrics}/${f.bold}/${f.italic}`, f);
  await Promise.all([...wanted.values()].map(f => loadFallbackFonts({ baseFont: sample[f.metrics!], flags: 0 }, f)));
}

/** Width of `ch` in ems in the font written to Word, if known. */
export function wordCharWidth(font: WordFont, ch: string): number | null {
  const stretch = font.stretch ?? 1;
  if (font.widths) {
    const w = font.widths.get(ch.codePointAt(0)!);
    return w === undefined ? null : w * stretch;
  }
  if (!font.metrics) return null;
  const face = getFallbackFace(font.metrics, font.bold, font.italic);
  const gid = face ? charCodeToGlyphId(face.ttf, ch.codePointAt(0)!) : 0;
  return face && gid ? (getGlyphWidth(face.ttf, gid) / face.ttf.unitsPerEm) * stretch : null;
}
