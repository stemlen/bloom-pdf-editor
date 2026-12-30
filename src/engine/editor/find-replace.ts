/**
 * Find & Replace on one page. Each line with a match is laid out again the way
 * typing in it would: the rest keeps its own letters, the paragraph wraps, and
 * letters the PDF's font lacks come from a matching bundled font.
 */

import { interpretPage, type TextRun } from '../content/interpreter';
import { buildDocumentFlow } from '../flow';
import { caretIndexFromLineX } from '../flow/hit-test';
import { resolveRunStyleFlags } from '../flow/metrics';
import type { TextLine } from '../flow/types';
import { loadFallbackFonts } from '../fonts/embedded-fallback';
import { loadPageFonts } from '../fonts/font-parser';
import type { PDFObject, PDFPageInfo } from '../types';
import { rebuildLineEdit } from './line-rebuild';
import { applyTextEdits, type EditResult } from './text-editor';
import { findTextMatches, replaceInChainRuns, textMatchBounds, type TextMatch } from './text-search';

/** The page line a match is in, and where in it. Null when the line reads differently. */
function placeInLine(lines: TextLine[], match: TextMatch): { line: TextLine; start: number } | null {
  const found = match.chain.text.slice(match.start, match.end);
  const box = textMatchBounds(match);
  // By place on the page: the line may hold the text in other pieces than the search did.
  for (const line of lines) {
    if (Math.abs(line.baseline - box.y) > line.fontSize * 0.3 || box.x < line.x - 1 || box.x > line.rightEdge) continue;
    if (line.runs.some(r => r.invisible)) return null;
    const start = caretIndexFromLineX(box.x + 0.01, line);
    if (line.text.slice(start, start + found.length) === found) return { line, start };
  }
  return null;
}

/**
 * @param occurrence When set, replace only that match (0-based, in the order
 *   `findTextMatches` lists the page's matches); otherwise replace every match.
 */
export function findAndReplace(
  contentBytes: Uint8Array,
  page: PDFPageInfo,
  objects: Map<string, PDFObject>,
  searchText: string,
  replaceText: string,
  caseSensitive: boolean = false,
  occurrence?: number,
): EditResult {
  const runsOf = (bytes: Uint8Array): TextRun[] => interpretPage(bytes, page, objects).textRuns;
  const total = findTextMatches(runsOf(contentBytes), searchText, caseSensitive).length;
  let bytes = contentBytes;
  let needsFontAugmentation = false;
  const missing: number[] = [];

  // Last one first: the matches before it keep their number whatever moves after them.
  const [from, to] = occurrence === undefined ? [total - 1, 0] : [occurrence, occurrence];
  for (let i = from; i >= to && i < total; i--) {
    const runs = runsOf(bytes);
    const match = findTextMatches(runs, searchText, caseSensitive)[i];
    if (!match) continue;
    const place = placeInLine(buildDocumentFlow(runs).lines, match);
    if (place) {
      const { line, start } = place;
      const text = line.text.slice(0, start) + replaceText + line.text.slice(start + match.end - match.start);
      const rebuilt = rebuildLineEdit(bytes, page, objects, line, text);
      if (rebuilt) {
        bytes = rebuilt.bytes;
        missing.push(...rebuilt.missing);
        continue;
      }
    }
    // Hidden, right-to-left and other unusual text: change the pieces where they are.
    const edits = replaceInChainRuns(match.chain, [match], replaceText).map(({ run, newText }) => ({ targetRun: run, newText }));
    if (edits.length === 0) continue;
    const result = applyTextEdits(bytes, page, objects, edits);
    bytes = result.newContentBytes;
    needsFontAugmentation ||= result.needsFontAugmentation;
    missing.push(...result.missingCharCodes);
  }
  return { newContentBytes: bytes, needsFontAugmentation, missingCharCodes: missing };
}

/** Call before `findAndReplace`, so that it can write letters the PDF's fonts lack. */
export async function loadReplaceFonts(
  contentBytes: Uint8Array, page: PDFPageInfo, objects: Map<string, PDFObject>, searchText: string, replaceText: string, caseSensitive = false,
): Promise<void> {
  const names = new Set<string>();
  for (const { chain, start, end } of findTextMatches(interpretPage(contentBytes, page, objects).textRuns, searchText, caseSensitive)) {
    for (const s of chain.segments) if (s.startIndex < end && s.endIndex > start) names.add(s.run.fontName);
  }
  if (names.size === 0) return;
  const fonts = loadPageFonts(page.resources, objects);
  await Promise.all([...names].map(name => {
    const font = fonts.get(name);
    return loadFallbackFonts(font, resolveRunStyleFlags(name, font), replaceText);
  }));
}
