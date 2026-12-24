/**
 * Decoders for the image formats browsers can't read by themselves: CCITT fax
 * and JBIG2 (scanners), JPEG 2000, and JPEGs whose raw ink values matter (CMYK).
 * The decoders are pdf.js's, loaded only when a file needs one; their .wasm
 * files are copied to /codecs by scripts/copy-ocr.mjs.
 */

import type { PDFDict } from '../types';

export interface RawImage {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
  components: number;
}

interface WasmDecoder { decode(bytes: Uint8Array, ...args: unknown[]): Promise<Uint8Array> }
interface Codecs {
  Jbig2Image: { instance: WasmDecoder; setOptions(o: Record<string, unknown>): void };
  JpxImage: { instance: WasmDecoder; parseImageProperties(b: Uint8Array): { width: number; height: number; componentsCount: number } };
  JpegImage: new (o?: { decodeTransform?: Int32Array | null; colorTransform?: number }) => {
    parse(b: Uint8Array): void;
    width: number; height: number; numComponents: number;
    getData(o: { width: number; height: number; isSourcePDF: boolean }): Uint8ClampedArray;
  };
}

let readWasm = async (filename: string): Promise<Uint8Array> => {
  const res = await fetch(`/codecs/${filename}`);
  if (!res.ok) throw new Error(`Couldn't load the image decoder (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
};
/** Tests read the files from disk. */
export function setCodecReader(read: typeof readWasm): void { readWasm = read; }

let loading: Promise<Codecs> | null = null;
function codecs(): Promise<Codecs> {
  // @ts-expect-error pdf.js ships no types for this module; see Codecs.
  loading ??= import('pdfjs-dist/image_decoders/pdf.image_decoders.mjs').then((m: unknown) => {
    const c = m as Codecs;
    c.Jbig2Image.setOptions({
      useWasm: true, useWorkerFetch: false, wasmUrl: '/codecs/',
      handler: { sendWithPromise: (_: string, { filename }: { filename: string }) => readWasm(filename) },
    });
    return c;
  });
  loading.catch(() => { loading = null; });
  return loading;
}

/** One bit per pixel, rows padded to whole bytes; 0 is black unless /BlackIs1. */
export async function decodeCcitt(bytes: Uint8Array, width: number, height: number, params: PDFDict | null): Promise<Uint8Array> {
  const flag = (k: string) => params?.getBool(k) ?? false;
  return (await codecs()).Jbig2Image.instance.decode(bytes, width, height, null, {
    K: params?.getNumber('K') ?? 0,
    EndOfLine: flag('EndOfLine'),
    EncodedByteAlign: flag('EncodedByteAlign'),
    BlackIs1: flag('BlackIs1'),
    Columns: params?.getNumber('Columns') ?? 1728,
    Rows: params?.getNumber('Rows') || height,
  });
}

export async function decodeJbig2(bytes: Uint8Array, width: number, height: number, globals: Uint8Array | null): Promise<Uint8Array> {
  return (await codecs()).Jbig2Image.instance.decode(bytes, width, height, globals);
}

export async function decodeJpx(bytes: Uint8Array, indexed: boolean): Promise<RawImage> {
  const { JpxImage } = await codecs();
  const { width, height, componentsCount } = JpxImage.parseImageProperties(bytes);
  const data = await JpxImage.instance.decode(bytes, { numComponents: 0, isIndexedColormap: indexed });
  return { data, width, height, components: Math.round(data.length / (width * height)) || componentsCount };
}

/** JPEG samples as the PDF sees them: no colour management, CMYK left as CMYK. */
export async function decodeJpegSamples(bytes: Uint8Array, colorTransform = -1): Promise<RawImage> {
  const { JpegImage } = await codecs();
  const jpeg = new JpegImage({ colorTransform });
  jpeg.parse(bytes);
  const { width, height, numComponents } = jpeg;
  return { data: jpeg.getData({ width, height, isSourcePDF: true }), width, height, components: numComponents };
}
