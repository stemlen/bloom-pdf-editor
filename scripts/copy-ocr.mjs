// Puts the text-recognition engine and its English and Hindi data in public/ocr,
// so scanned pages are read without contacting any other server.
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
