/**
 * Compression for the page. The work happens in a worker, so the editor stays
 * responsive; if workers aren't available it runs here with the same code.
 */

import type { CompressEstimate, CompressGoal, CompressResult, PdfCompressor, ProgressListener } from '@/engine/optimize/compress';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, PDFStream, type PDFDocumentData, type PDFObject } from '@/engine/types';
import { decodeDocument, encodeDocument, type EncodedDocument } from '../pdf/docCodec';
import { createRpcClient, RpcTransportError, type RpcClientHandle } from '../rpc';
import type { CompressWorkerApi, ProgressMessage } from './api';

export type { CompressEstimate, CompressGoal, CompressResult } from '@/engine/optimize/compress';

/** Encoded without decoded picture data, which is large and would only be decoded again. */
function encodeLight(doc: PDFDocumentData): EncodedDocument {
  const kept: [PDFStream, Uint8Array | null][] = [];
  for (const obj of doc.objects.values()) {
    if (obj instanceof PDFStream && obj.dict.getName('Subtype') === 'Image') {
      kept.push([obj, obj.decodedBytes]);
      obj.decodedBytes = null;
    }
  }
  try {
    return encodeDocument({ ...doc, rawBytes: new Uint8Array(0) }).doc;
  } finally {
    for (const [stream, bytes] of kept) stream.decodedBytes = bytes;
  }
}

export class CompressSession {
  private worker: Worker | null = null;
  private rpc: RpcClientHandle<CompressWorkerApi> | null = null;
  private local: Promise<PdfCompressor> | null = null;
  private opened: Promise<void> | null = null;
  private closed = false;
  onProgress: ProgressListener = () => {};

  /** `doc` is not changed. */
  constructor(private readonly doc: PDFDocumentData, private readonly pagesArePictures = false) {}

  private start(): Promise<void> {
    return this.opened ??= (async () => {
      const worker = new Worker(new URL('./compress.worker.ts', import.meta.url), { type: 'module', name: 'bloom-compress-worker' });
      const rpc = createRpcClient<CompressWorkerApi>(worker);
      this.worker = worker;
      this.rpc = rpc;
      worker.addEventListener('error', (e) => rpc.fail(e.message || 'worker error'));
      worker.addEventListener('message', (e: MessageEvent<ProgressMessage>) => {
        if (e.data?.kind === 'compress-progress') this.onProgress(e.data.fraction);
      });
      await rpc.api.open({ doc: encodeLight(this.doc), pagesArePictures: this.pagesArePictures });
    })();
  }

  private async run<T>(remote: (api: RpcClientHandle<CompressWorkerApi>['api']) => Promise<T>, here: (c: PdfCompressor) => Promise<T>): Promise<T> {
    if (typeof Worker !== 'undefined' && !this.local) {
      try {
        await this.start();
        return await remote(this.rpc!.api);
      } catch (e) {
        if (this.closed || !(e instanceof RpcTransportError)) throw e;
        console.warn('[Compress] Worker unavailable; compressing on this page.', e);
        this.worker?.terminate();
      }
    }
    this.local ??= import('@/engine/optimize/compress').then((m) => m.PdfCompressor.open(
      decodeDocument(encodeLight(this.doc)), new m.LocalEncoder(), { pagesArePictures: this.pagesArePictures },
    ));
    return here(await this.local);
  }

  estimate(): Promise<CompressEstimate> {
    return this.run((api) => api.estimate(), (c) => c.estimate());
  }

  compress(goal: CompressGoal): Promise<CompressResult> {
    return this.run((api) => api.compress(goal), (c) => c.compress(goal, (f) => this.onProgress(f)));
  }

  /** Stops any work at once; pending calls reject. */
  close(): void {
    this.closed = true;
    this.rpc?.dispose();
    this.worker?.terminate();
  }
}

/** Resolution pages are drawn at before being fitted to a size. */
const PAGE_DPI = 200;
/** Browsers refuse very large canvases, so posters get less. */
const pageScale = (w: number, h: number) => Math.min(PAGE_DPI / 72, Math.sqrt(16_000_000 / (w * h)));

/**
 * A copy of the document whose pages are pictures. Links, bookmarks and page
 * sizes stay; text can no longer be selected, so this is only done when asked.
 */
export async function pagesAsPictures(
  doc: PDFDocumentData, onProgress: ProgressListener, stopped: () => boolean,
): Promise<PDFDocumentData> {
  const { renderPageToCanvas } = await import('@/engine/render/renderer');
  const copy = decodeDocument(encodeLight(doc));
  let next = Math.max(0, ...[...copy.objects.keys()].map((k) => parseInt(k, 10))) + 1;
  const add = (obj: PDFStream) => {
    const ref = new PDFRef(next++, 0);
    obj.dict.set('Length', new PDFNumber(obj.rawBytes.length));
    copy.objects.set(ref.toKey(), obj);
    return ref;
  };
  const dict = (entries: Record<string, PDFObject>) => {
    const d = new PDFDict();
    for (const [k, v] of Object.entries(entries)) d.set(k, v);
    return d;
  };

  for (let i = 0; i < doc.pages.length; i++) {
    if (stopped()) throw new RpcTransportError('Stopped');
    const page = copy.pages[i];
    const { x, y, width, height } = page.mediaBox;
    // Drawn unrotated: the page keeps its own rotation, crop and link positions.
    const { canvas } = await renderPageToCanvas({ ...doc.pages[i], rotate: 0 }, doc.objects, { scale: pageScale(width, height), devicePixelRatio: 1 });
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.97));
    if (!blob) throw new Error(`Couldn't draw page ${i + 1}`);
    const picture = add(new PDFStream(dict({
      Type: new PDFName('XObject'), Subtype: new PDFName('Image'), Width: new PDFNumber(canvas.width), Height: new PDFNumber(canvas.height),
      ColorSpace: new PDFName('DeviceRGB'), BitsPerComponent: new PDFNumber(8), Filter: new PDFName('DCTDecode'),
    }), new Uint8Array(await blob.arrayBuffer())));
    const content = add(new PDFStream(new PDFDict(), new TextEncoder().encode(`q ${width} 0 0 ${height} ${x} ${y} cm /P Do Q`)));

    for (const key of ['Group', 'StructParents']) page.dict.delete(key);
    page.dict.set('Contents', content);
    page.dict.set('Resources', dict({ XObject: dict({ P: picture }) }));
    page.contentRefs = [content];
    page.resources = page.dict.get('Resources') as PDFDict;
    const annots = page.dict.get('Annots');
    const list = annots instanceof PDFRef ? copy.objects.get(annots.toKey()) : annots;
    const links = (list instanceof PDFArray ? list.items : []).filter((a) => {
      const o = a instanceof PDFRef ? copy.objects.get(a.toKey()) : a;
      return o instanceof PDFDict && o.getName('Subtype') === 'Link';
    });
    if (links.length > 0) page.dict.set('Annots', new PDFArray(links)); else page.dict.delete('Annots');
    onProgress((i + 1) / doc.pages.length);
  }
  const root = copy.xref.trailerDict.getRef('Root');
  const catalog = root && copy.objects.get(root.toKey());
  if (catalog instanceof PDFDict) for (const key of ['AcroForm', 'StructTreeRoot', 'MarkInfo']) catalog.delete(key);
  return copy;
}
