// Puts the text-recognition engine and its English and Hindi data in public/ocr,
// so scanned pages are read without contacting any other server, and the
// decoders for fax, JBIG2 and JPEG 2000 images, and the JPEG encoder, in public/codecs.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'public', 'ocr');
const files = [
  'tesseract.js/dist/worker.min.js',
  // The worker picks one of these to suit the browser.
  'tesseract.js-core/tesseract-core-lstm.wasm.js',
  'tesseract.js-core/tesseract-core-simd-lstm.wasm.js',
  'tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm.js',
  '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
  '@tesseract.js-data/hin/4.0.0_best_int/hin.traineddata.gz',
];

mkdirSync(out, { recursive: true });
for (const file of files) copyFileSync(join(root, 'node_modules', file), join(out, file.split('/').pop()));

const codecs = join(root, 'public', 'codecs');
mkdirSync(codecs, { recursive: true });
for (const file of ['jbig2.wasm', 'jbig2_nowasm_fallback.js', 'openjpeg.wasm', 'openjpeg_nowasm_fallback.js']) {
  copyFileSync(join(root, 'node_modules/pdfjs-dist/wasm', file), join(codecs, file));
}

// The JPEG encoder used when compressing.
copyFileSync(join(root, 'node_modules/@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm'), join(codecs, 'mozjpeg_enc.wasm'));
