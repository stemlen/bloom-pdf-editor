/** Turn a PDF into a Word file in this tab. */

import { parsePDF } from '@/engine';
import { exportDocx } from '@/engine/export/docx';
import { prepareForExport } from '@/engine/export/docx/prepare';

export const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export interface PdfToDocxOptions {
  /** 0-based page numbers; all pages by default. */
  pages?: number[] | null;
  title?: string;
  signal?: AbortSignal;
  onStage?: (stage: 'Parsing' | 'LayoutAnalysis' | 'Packaging', progress: number) => void;
}

/** Let the page repaint, and stop here if the user cancelled. */
async function breathe(signal?: AbortSignal): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

export async function pdfToDocx(bytes: Uint8Array, options: PdfToDocxOptions = {}): Promise<Uint8Array> {
  const { signal, onStage } = options;
  onStage?.('Parsing', 5);
  await breathe(signal);
  // Parsed afresh: preparing the pages changes them.
  const doc = await parsePDF(bytes.slice());
  const all = doc.pages.map((_, i) => i);
  const pages = options.pages?.length ? options.pages.filter(p => p >= 0 && p < all.length) : all;
  if (pages.length === 0) throw new Error('There are no pages to convert');
  onStage?.('LayoutAnalysis', 15);
  await breathe(signal);
  await prepareForExport(doc, pages);
  const file = await exportDocx(doc, {
    pages,
    title: options.title,
    onPage: async (done, total) => {
      onStage?.('LayoutAnalysis', 15 + Math.round((done / total) * 75));
      await breathe(signal);
    },
  });
  onStage?.('Packaging', 95);
  await breathe(signal);
  return file;
}
