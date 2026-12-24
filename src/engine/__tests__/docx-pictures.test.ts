import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { getPageContentBytes, interpretPage, parsePDF } from '../index';
import { getResource } from '../parser/parser';
import { PDFStream } from '../types';
import { mediaFor } from '../export/docx/media';

it('writes a one-colour picture in its colour, not in black', async () => {
  const doc = await parsePDF(new Uint8Array(readFileSync('tests/fixtures/images.pdf')));
  const page = doc.pages[0];
  const { displayList } = interpretPage(getPageContentBytes(page, doc.objects), page, doc.objects);
  const item = displayList.find((i) => {
    if (i.type !== 'image' || !i.fillColor?.some((c) => c > 0.5)) return false;
    const image = getResource(page.resources, 'XObject', i.name, doc.objects);
    return image instanceof PDFStream && image.dict.has('ImageMask');
  });
  expect(item).toBeDefined();
  if (item?.type !== 'image') return;
  const painted = await mediaFor(item, page, doc.objects);
  const black = await mediaFor({ ...item, fillColor: [0, 0, 0] }, page, doc.objects);
  expect(painted?.ext).toBe('png');
  expect(Buffer.from(painted!.bytes).equals(Buffer.from(black!.bytes))).toBe(false);
});
