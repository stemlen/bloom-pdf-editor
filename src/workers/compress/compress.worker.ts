import { PdfCompressor } from '@/engine/optimize/compress';
import { decodeDocument } from '../pdf/docCodec';
import { exposeRpc, withTransfer, type RpcEndpoint } from '../rpc';
import type { CompressWorkerApi, ProgressMessage } from './api';
import { EncoderPool } from './pool';

let compressor: PdfCompressor | null = null;
const progress = (fraction: number) => self.postMessage({ kind: 'compress-progress', fraction } satisfies ProgressMessage);
const opened = () => {
  if (!compressor) throw new Error('No document is open for compression');
  return compressor;
};

const handlers: CompressWorkerApi = {
  async open({ doc, pagesArePictures }) {
    compressor = await PdfCompressor.open(decodeDocument(doc), EncoderPool.start(), { pagesArePictures, onProgress: progress });
  },
  estimate: () => opened().estimate(),
  async compress(goal) {
    const result = await opened().compress(goal, progress);
    return withTransfer(result, [result.bytes.buffer as ArrayBuffer]);
  },
};

exposeRpc(handlers, self as unknown as RpcEndpoint);
