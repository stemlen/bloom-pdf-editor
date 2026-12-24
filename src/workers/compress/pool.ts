/** Spreads picture work over several workers; without them everything runs in place. */

import { LocalEncoder, type PictureEncoder, type PictureKind, type PictureRequest } from '@/engine/optimize/compress';
import { PDFDict, PDFStream } from '@/engine/types';
import { encodeDocument } from '../pdf/docCodec';
import { createRpcClient, RpcTransportError, type RpcClientHandle } from '../rpc';
import type { PictureWorkerApi } from './api';

interface Member { rpc: RpcClientHandle<PictureWorkerApi>; pixels: number }

/** Each picture belongs to one worker, which remembers it decoded. */
export class EncoderPool implements PictureEncoder {
  private members: Member[] = [];
  private owner = new Map<string, Member>();
  private local = new LocalEncoder();

  get width(): number { return Math.max(1, this.members.length * 2); }

  static start(): PictureEncoder {
    const pool = new EncoderPool();
    // Leave a core for the page. Each worker holds a few decoded pictures, so don't start many.
    const count = Math.min(6, Math.max(1, (navigator.hardwareConcurrency || 4) - 1));
    try {
      for (let i = 0; i < count; i++) {
        const worker = new Worker(new URL('./picture.worker.ts', import.meta.url), { type: 'module', name: 'bloom-picture-worker' });
        const rpc = createRpcClient<PictureWorkerApi>(worker);
        worker.addEventListener('error', (e) => { rpc.fail(e.message || 'picture worker error'); worker.terminate(); });
        pool.members.push({ rpc, pixels: 0 });
      }
    } catch (e) {
      // Older browsers can't start a worker from a worker.
      console.warn('[Compress] Working without extra workers:', e);
    }
    return pool.members.length > 0 ? pool : new LocalEncoder();
  }

  async open(key: string, stream: PDFStream, kind: PictureKind): Promise<void> {
    // The local copy is only decoded if a worker fails.
    this.local.open(key, stream, kind);
    const member = this.members.reduce((a, b) => (b.pixels < a.pixels ? b : a));
    member.pixels += (stream.dict.getNumber('Width') ?? 0) * (stream.dict.getNumber('Height') ?? 0);
    this.owner.set(key, member);
    const { doc: picture } = encodeDocument({
      version: '1.7', objects: new Map([[key, stream]]), xref: { entries: new Map(), trailerDict: new PDFDict() },
      catalog: new PDFDict(), pages: [], info: {}, rawBytes: new Uint8Array(0),
    });
    await this.run(() => member.rpc.api.open({ key, picture, kind }), () => {});
  }

  isSolid(key: string): Promise<boolean> {
    return this.run(() => this.owner.get(key)!.rpc.api.isSolid(key), () => this.local.isSolid(key));
  }

  store(key: string, want: PictureRequest) {
    return this.run(() => this.owner.get(key)!.rpc.api.store(key, want), () => this.local.store(key, want));
  }

  private async run<T>(remote: () => Promise<T>, local: () => T | Promise<T>): Promise<T> {
    try {
      return await remote();
    } catch (e) {
      if (!(e instanceof RpcTransportError)) throw e;
      return local();
    }
  }
}
