/** Messages between the page, the compressor worker and its picture workers. Types only. */

import type {
  CompressEstimate, CompressGoal, CompressResult, PictureKind, PictureRequest, StoredPicture,
} from '@/engine/optimize/compress';
import type { EncodedDocument } from '../pdf/docCodec';

/** One document, kept open so another size can be tried quickly. */
export interface CompressWorkerApi {
  open(req: { doc: EncodedDocument; pagesArePictures: boolean }): Promise<void>;
  estimate(): Promise<CompressEstimate>;
  compress(goal: CompressGoal): Promise<CompressResult>;
}

/** Posted by the compressor worker while it works. */
export interface ProgressMessage {
  kind: 'compress-progress';
  fraction: number;
}

/** The picture sits in a document of its own, because documents are what the codec carries. */
export interface PictureWorkerApi {
  open(req: { key: string; picture: EncodedDocument; kind: PictureKind }): Promise<void>;
  isSolid(key: string): Promise<boolean>;
  store(key: string, want: PictureRequest): Promise<StoredPicture | null>;
}
