import { PictureStore } from '@/engine/optimize/compress/picture';
import { PDFStream } from '@/engine/types';
import { decodeDocument } from '../pdf/docCodec';
import { exposeRpc, withTransfer, type RpcEndpoint } from '../rpc';
import type { PictureWorkerApi } from './api';

const store = new PictureStore();

const handlers: PictureWorkerApi = {
  async open({ key, picture, kind }) {
    const stream = decodeDocument(picture).objects.get(key);
    if (stream instanceof PDFStream) store.open(key, stream, kind);
  },
  isSolid: (key) => store.isSolid(key),
  async store(key, want) {
    const result = await store.store(key, want);
    // Lossless copies are remembered here, so only JPEGs may be moved instead of copied.
    return result && result.filter === 'DCTDecode' ? withTransfer(result, [result.bytes.buffer as ArrayBuffer]) : result;
  },
};

exposeRpc(handlers, self as unknown as RpcEndpoint);
