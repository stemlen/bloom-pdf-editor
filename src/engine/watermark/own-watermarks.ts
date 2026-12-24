/** The watermarks Bloom wrote into a page itself, found by the names it gave them instead of by their looks. */

export interface OwnWatermark {
  id: string;
  /** Its words, if they are written as text and not as a picture. */
  text?: string;
  /** Where its instructions are in the page content. */
  start: number;
  end: number;
}

// Strings and comments first, so that nothing inside them counts as an instruction.
const TOKEN = /\((?:\\[\s\S]|[^\\()]|\((?:\\[\s\S]|[^\\()])*\))*\)|%[^\r\n]*|<[0-9a-fA-F\s]*>|\/[^\s()<>[\]{}/%]+|[^\s()<>[\]{}/%]+/g;

export function listOwnWatermarks(content: Uint8Array): OwnWatermark[] {
  let source = '';
  for (let i = 0; i < content.length; i += 8192) source += String.fromCharCode(...content.subarray(i, i + 8192));
  if (!/\/(GS_wm_|ImWM_)/.test(source)) return [];
  const found: OwnWatermark[] = [];
  const open: Array<{ start: number; id?: string; words: string[] }> = [];
  let before = '';
  for (const m of source.matchAll(TOKEN)) {
    const token = m[0];
    const top = open[open.length - 1];
    if (token === 'q') open.push({ start: m.index, words: [] });
    else if (token === 'Q') {
      const block = open.pop();
      if (block?.id) found.push({ id: block.id, text: block.words[0], start: block.start, end: m.index + 1 });
      else if (block && open.length) open[open.length - 1].words.push(...block.words);
    } else if (top && token === 'gs' && before.startsWith('/GS_wm_')) top.id = before.slice(7);
    else if (top && token === 'Do' && before.startsWith('/ImWM_') && !open.some(b => b.id)) top.id = before.slice(6).replace(/_tx$/, '');
    else if (top && token === 'Tj' && before.startsWith('(')) top.words.push(before.slice(1, -1).replace(/\\([()\\])/g, '$1'));
    if (!token.startsWith('%')) before = token;
  }
  // One block can hold another; the outer one is enough.
  return found.filter(w => !found.some(o => o !== w && o.start < w.start && o.end > w.end)).sort((a, b) => a.start - b.start);
}

export function withoutOwnWatermarks(content: Uint8Array, remove: OwnWatermark[]): Uint8Array {
  const out = new Uint8Array(content);
  // Spaces keep the places of the others.
  for (const { start, end } of remove) out.fill(32, start, end);
  return out;
}
