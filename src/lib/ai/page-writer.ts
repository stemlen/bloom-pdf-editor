/** Lays out a letter, application, notice or other document on a page: the size of the text and the space around it follow from how much there is. */
import { layoutTextBox, type TextBoxStyle } from '@/engine/editor/text-box';
import type { ToolInput } from './request';

type Input = ToolInput<'write_document'>;
type Block = Input['blocks'][number];

export interface Area { x: number; y: number; width: number; height: number }
export interface PlacedBlock { text: string; style: Partial<TextBoxStyle>; x: number; y: number; width: number }
export interface PagePlan { size: number; blocks: PlacedBlock[]; height: number }

const SIZES = {
  letter: [14, 13.5, 13, 12.5, 12, 11.5, 11, 10.5, 10],
  document: [12.5, 12, 11.5, 11, 10.5, 10],
  poster: [44, 40, 36, 33, 30, 27, 24, 22, 20, 18, 16, 15, 14, 13, 12],
};

function styleOf(block: Block, size: number, lineHeight: number, layout: Input['layout'], serif?: boolean): Partial<TextBoxStyle> {
  const poster = layout === 'poster';
  const big = block.kind === 'title' ? (poster ? 1.9 : 1.45) : block.kind === 'heading' ? 1.15 : 1;
  return {
    fontFamily: serif ? 'Times New Roman' : 'Helvetica',
    fontSize: Math.round(size * big * 2) / 2,
    lineHeight: block.kind === 'title' || block.kind === 'heading' ? 1.25 : lineHeight,
    bold: block.bold ?? (block.kind === 'title' || block.kind === 'heading'),
    align: block.align ?? (block.kind === 'title' || (poster && block.kind !== 'list' && block.kind !== 'numbered') ? 'center' : 'left'),
    list: block.kind === 'list' ? 'bullet' : block.kind === 'numbered' ? 'numbered' : 'none',
    color: '#000000',
  };
}

/** Space under a block, as a part of the full space between two paragraphs. */
const share = (block: Block) => (block.kind === 'heading' ? 0.45 : 1);

const SUBJECT = /^(subject|sub|re|विषय|विषयः)\s*[:：-]/i;

/** One block for each part, however the assistant sent them: a letter often comes as one long text. */
export function tidyBlocks(blocks: Block[]): Block[] {
  return blocks.flatMap((b): Block[] => {
    const text = b.text.replace(/\r\n?/g, '\n');
    if (b.kind === 'list' || b.kind === 'numbered') {
      const items = text.split('\n').map(l => l.replace(/^\s*(?:[-•*]|\d{1,3}[.)])\s+/, '').trim()).filter(Boolean);
      return items.length ? [{ ...b, text: items.join('\n') }] : [];
    }
    return text.split(/\n\s*\n/).flatMap((part) => {
      // An address is no heading.
      const kind = b.kind === 'heading' && text.trim().includes('\n') ? 'text' : b.kind;
      const out: Block[] = [];
      let open: string[] = [];
      const close = () => { if (open.length) out.push({ ...b, kind, text: open.join('\n') }); open = []; };
      for (const line of part.split('\n').map(l => l.trim()).filter(Boolean)) {
        if (!SUBJECT.test(line)) { open.push(line); continue; }
        close();
        out.push({ ...b, kind: 'text', bold: true, text: line });
      }
      close();
      return out;
    });
  });
}

/** The page as it would look, or null if it doesn't fit at a size that can be read. */
export function planPage({ blocks, layout, serif, size: asked }: Pick<Input, 'blocks' | 'layout' | 'serif' | 'size'>, area: Area): PagePlan | null {
  const gaps = blocks.slice(0, -1).reduce((n, b) => n + share(b), 0);
  const heightOf = (size: number, lineHeight: number) => blocks.reduce((n, b) => n + layoutTextBox(b.text, styleOf(b, size, lineHeight, layout, serif), area.width).height, 0);
  // A long word must not run over the edge, and the short lines of a poster stay in one piece.
  const wide = (size: number) => blocks.some((b) => {
    const { lines } = layoutTextBox(b.text, styleOf(b, size, 1.3, layout, serif), area.width);
    if (lines.some(l => l.width > area.width + 1)) return true;
    return layout === 'poster' && size > 18 && !asked && b.text.split('\n').every(l => l.length <= 45) && lines.length > b.text.split('\n').length;
  });

  for (const size of asked ? [asked] : SIZES[layout]) {
    if (wide(size)) continue;
    for (const lineHeight of layout === 'letter' ? [1.6, 1.5, 1.4, 1.3] : [1.5, 1.4, 1.3]) {
      const text = heightOf(size, lineHeight);
      const least = size * (lineHeight > 1.45 ? 0.9 : 0.6);
      if (text + gaps * least > area.height) continue;
      // Spread out over the page, as long as it still reads as one piece.
      const most = size * (layout === 'letter' ? 2 : layout === 'poster' ? 1.8 : 1);
      const gap = gaps ? Math.min(most, Math.max(least, (area.height * 0.92 - text) / gaps)) : 0;
      const height = text + gaps * gap;
      let y = area.y + (layout === 'poster' ? Math.max(0, (area.height - height) * 0.35) : 0);
      const placed = blocks.map((b): PlacedBlock => {
        const style = styleOf(b, size, lineHeight, layout, serif);
        const at = { text: b.text, style, x: area.x, y, width: area.width };
        y += layoutTextBox(b.text, style, area.width).height + gap * share(b);
        return at;
      });
      return { size, blocks: placed, height };
    }
  }
  return null;
}

/** The tallest part of the page where nothing is yet, within the margins. `taken` holds from-to heights from the top. */
export function freeArea(page: { width: number; height: number }, taken: Array<[number, number]>): Area {
  const side = Math.min(72, page.width * 0.12);
  const edge = Math.min(72, page.height * 0.085);
  let best: [number, number] = [0, 0];
  let from = edge;
  const keep = 20;
  for (const [a, b] of [...taken].sort((p, q) => p[0] - q[0]).concat([[page.height - edge + keep, page.height]])) {
    const to = Math.min(a - keep, page.height - edge);
    if (to - from > best[1] - best[0]) best = [from, to];
    from = Math.max(from, b + keep);
  }
  return { x: side, y: best[0], width: page.width - side * 2, height: best[1] - best[0] };
}

/** Blanks such as [Your Name] that stand for something nobody was asked about. */
export const blanksIn = (text: string) => [...new Set(text.match(/\[(?:\p{Lu}|\p{Lo}|your |the |insert |date|name)[^\]\n]{1,50}\]/giu) ?? [])].filter(b => /\p{L}{3}/u.test(b));
