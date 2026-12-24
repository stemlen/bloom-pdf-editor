/**
 * How hard to compress, as one number from 0 (tiny) to 100 (untouched looks).
 *
 * Resolution and JPEG quality fall together. Measured on photos and scans, that
 * gives the best-looking picture at any given size; dropping only the quality
 * leaves blocky full-size pictures. Every picture in a file gets the same level,
 * so quality is even from page to page.
 */

export interface PictureSettings {
  /** Resolution limit where the picture sits on the page. Pictures are never enlarged. */
  dpi: number;
  /** JPEG quality, 1–100. */
  quality: number;
}

/** level, dpi, quality */
const STEPS: [number, number, number][] = [
  [0, 28, 15],
  [10, 48, 26],
  [20, 70, 34],
  [30, 90, 41],
  [40, 110, 48],
  [50, 130, 56],
  [60, 150, 65],
  [70, 180, 73],
  [80, 220, 80],
  [90, 300, 88],
  [100, 600, 98],
];

export function settingsAt(level: number): PictureSettings {
  const l = Math.min(100, Math.max(0, level));
  const i = Math.min(STEPS.length - 2, Math.floor(l / 10));
  const [from, dpiA, qA] = STEPS[i];
  const [, dpiB, qB] = STEPS[i + 1];
  const t = (l - from) / 10;
  return { dpi: dpiA + (dpiB - dpiA) * t, quality: Math.round(qA + (qB - qA) * t) };
}

/** The named choices in the interface. */
export const PRESET_LEVELS = { high: 80, balanced: 58, small: 24 } as const;
export type CompressPreset = keyof typeof PRESET_LEVELS;

/** Typical JPEG bits per pixel at a quality: the first guess before anything has been encoded. */
export function typicalBitsPerPixel(quality: number): number {
  return 0.12 * Math.exp(quality * 0.033);
}
