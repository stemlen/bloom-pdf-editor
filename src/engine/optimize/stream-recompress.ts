/**
 * Store every stream that isn't a picture with the strongest Flate setting.
 *
 * Contents, fonts, tables and metadata written with a fast setting, with an old
 * filter (LZW, ASCII85, hex, run length), or with none at all come out smaller
 * and decode to exactly the same bytes. Pictures are handled in ./compress.
 */

import { PDFName, PDFNumber, PDFStream, type PDFObject } from '../types';
import { applyFilters } from '../parser/filters';
import { deflate } from './compress/pixels';

export interface RecompressResult {
  /** Number of streams that were successfully recompressed smaller */
  streamsRecompressed: number;
  /** Total bytes saved across all recompressed streams */
  bytesSaved: number;
}

const LOSSLESS_FILTERS = new Set([
  'FlateDecode', 'Fl', 'LZWDecode', 'LZW', 'ASCII85Decode', 'A85', 'ASCIIHexDecode', 'AHx', 'RunLengthDecode', 'RL',
]);

/** Replaces streams in place when the result is smaller. */
export async function recompressStreams(objects: Map<string, PDFObject>): Promise<RecompressResult> {
  let streamsRecompressed = 0;
  let bytesSaved = 0;
  for (const obj of objects.values()) {
    if (!(obj instanceof PDFStream) || obj.rawBytes.length === 0) continue;
    if (obj.dict.getName('Subtype') === 'Image' || obj.dict.has('F')) continue;
    const filters = obj.getFilters();
    if (obj.dict.has('Filter') && filters.length === 0) continue;
    if (!filters.every((f) => LOSSLESS_FILTERS.has(f))) continue;
    try {
      const decoded = await applyFilters(obj.rawBytes, filters, obj.getDecodeParams());
      if (decoded.length === 0) continue;
      const smaller = deflate(decoded);
      if (smaller.length >= obj.rawBytes.length) continue;
      bytesSaved += obj.rawBytes.length - smaller.length;
      streamsRecompressed++;
      obj.rawBytes = smaller;
      obj.decodedBytes = decoded;
      obj.dict.set('Filter', new PDFName('FlateDecode'));
      obj.dict.set('Length', new PDFNumber(smaller.length));
      obj.dict.delete('DecodeParms');
    } catch {
      // Unreadable data stays as it is.
    }
  }
  return { streamsRecompressed, bytesSaved };
}
