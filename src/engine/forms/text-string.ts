import { PDFHexString, PDFString } from '../types';

/**
 * Encode a PDF text string: printable ASCII stays a literal string; anything
 * else (newlines, curly quotes, accents, non-Latin scripts) becomes UTF-16BE
 * with a byte-order mark, which every conforming reader decodes.
 */
export function encodeTextString(value: string): PDFString | PDFHexString {
  if (/^[\x20-\x7e]*$/.test(value) && !/[()\\]/.test(value)) return new PDFString(value);
  let hex = 'FEFF';
  for (let i = 0; i < value.length; i++) hex += value.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  return new PDFHexString(hex);
}
