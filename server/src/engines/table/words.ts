import type { BoundingBox } from '../common/geometry.js';
import type { RawPage } from '../parser/raw-model.js';
import type { TableEngineInput } from './algorithms/types.js';

/** The page's words, put together from its characters if need be. */
export function pageWords(input: TableEngineInput, pageIndex: number) {
  const page = input.raw.pages.find((p) => p.index === pageIndex);
  if (!page) return [];
  return page.words.length > 0 ? page.words : wordsFromCharacters(page.characters);
}

/** Group characters into words at spaces, line changes and wide gaps. */
function wordsFromCharacters(
  chars: RawPage['characters'],
): Array<{ id: string; text: string; bbox: BoundingBox }> {
  const words: Array<{ id: string; text: string; bbox: BoundingBox }> = [];
  let cur: { id: string; text: string; bbox: BoundingBox } | null = null;
  for (const ch of chars) {
    const text = ch.unicode ?? '';
    if (!text.trim()) {
      cur = null;
      continue;
    }
    const b = ch.bbox;
    if (
      cur &&
      Math.abs(cur.bbox.y - b.y) <= ch.fontSize * 0.3 &&
      b.x - (cur.bbox.x + cur.bbox.width) <= ch.fontSize * 0.25 &&
      b.x >= cur.bbox.x
    ) {
      const right = Math.max(cur.bbox.x + cur.bbox.width, b.x + b.width);
      const top = Math.max(cur.bbox.y + cur.bbox.height, b.y + b.height);
      cur.bbox = { x: cur.bbox.x, y: Math.min(cur.bbox.y, b.y), width: 0, height: 0 };
      cur.bbox.width = right - cur.bbox.x;
      cur.bbox.height = top - cur.bbox.y;
      cur.text += text;
    } else {
      cur = { id: ch.id, text, bbox: { ...b } };
      words.push(cur);
    }
  }
  return words;
}
