import { degrees, PDFDocument, StandardFonts } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { buildDocumentFlow, getPageContentBytes, interpretPage, parsePDF } from '../index';
import { runSlant } from '../flow/metrics';
import { findNearestTextLine, hitTestTextLine } from '../flow/hit-test';

async function linesOf(stamp: { opacity?: number; angle: number }) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let y = 700; y > 100; y -= 40) page.drawText(`Line at ${y}`, { x: 60, y, size: 12, font });
  page.drawText('DRAFT', { x: 160, y: 220, size: 140, font, opacity: stamp.opacity, rotate: degrees(stamp.angle) });
  const doc = await parsePDF(await pdf.save());
  return buildDocumentFlow(interpretPage(getPageContentBytes(doc.pages[0], doc.objects), doc.pages[0], doc.objects).textRuns).lines;
}

describe('slanted text over a page', () => {
  it('stays out of the lines it crosses', async () => {
    for (const angle of [90, 52, 45, -30]) {
      const text = (await linesOf({ angle, opacity: 0.3 })).map(l => l.text.trim());
      expect(text.filter(t => t.startsWith('Line at'))).toHaveLength(15);
      expect(text.every(t => /^(Line at \d+|DRAFT)$/.test(t))).toBe(true);
    }
  });

  it('is clicked on its letters only, and not at all when it is a faint watermark', async () => {
    // 100 points along the slope from the start: on the letters. The corner of the box around it is not.
    const on = [160 + 80 - 30, 220 + 80 + 30] as const;
    const off = [430, 230] as const;
    const solid = await linesOf({ angle: 45 });
    expect(hitTestTextLine(...on, solid)?.text).toBe('DRAFT');
    expect(hitTestTextLine(...off, solid)).toBeNull();
    const faint = await linesOf({ angle: 45, opacity: 0.3 });
    expect(hitTestTextLine(...on, faint)).toBeNull();
    expect(findNearestTextLine(...on, faint, 24)?.text).not.toBe('DRAFT');
    expect(hitTestTextLine(80, 304, faint)?.text).toBe('Line at 300');
  });

  it('counts text that is off by a degree, as in a scan, as level', async () => {
    const lines = await linesOf({ angle: 1 });
    const slant = lines.flatMap(l => l.runs).filter(r => r.text === 'DRAFT').map(runSlant);
    expect(slant).toEqual([0]);
  });
});
