/** Writing and drawing the way a hand does it: as strokes of a pen, never twice quite the same. */

export type PenHand = 'joined' | 'print';
interface PenStrokes { unitsPerEm: number; glyphs: Record<string, [advance: number, strokes: number[][]]> }

const hands: Partial<Record<PenHand, Promise<PenStrokes>>> = {};
const loadHand = (hand: PenHand) => (hands[hand] ??= (hand === 'print' ? import('./print.json') : import('./joined.json')).then(m => m.default as unknown as PenStrokes));

/** Strokes as [x1, y1, x2, y2, …], with y going up. */
export type Strokes = number[][];

export function strokeBounds(strokes: Strokes) {
  const box = { x: Infinity, y: Infinity, right: -Infinity, top: -Infinity };
  for (const s of strokes) {
    for (let i = 0; i < s.length; i += 2) {
      box.x = Math.min(box.x, s[i]); box.right = Math.max(box.right, s[i]);
      box.y = Math.min(box.y, s[i + 1]); box.top = Math.max(box.top, s[i + 1]);
    }
  }
  return { x: box.x, y: box.y, width: box.right - box.x, height: box.top - box.y };
}

/** A smooth curve between about -1 and 1 that wanders without repeating. */
function wander(seed: number): (at: number) => number {
  let s = seed >>> 0 || 1;
  const next = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
  const waves = [1, 1.73, 2.61].map(f => ({ f: f * (0.85 + next() * 0.3), at: next() * Math.PI * 2 }));
  return x => waves.reduce((sum, w) => sum + Math.sin(x * w.f + w.at), 0) / 2;
}

/**
 * The small unevenness of a hand. The whole line is bent, not each letter, so
 * joined letters stay joined and the same letter still comes out differently.
 */
export function unsteady(strokes: Strokes, size: number, seed: number, amount = 1): Strokes {
  const [drift, up, side, upFine, tilt] = [1, 2, 3, 4, 5].map(k => wander(seed * 31 + k * 7919));
  const slope = tilt(0) * 0.008;
  return strokes.map(s => s.map((v, i) => {
    const [x, y] = i % 2 ? [s[i - 1], v] : [v, s[i + 1]];
    const [u, w] = [x / size, y / size];
    return i % 2
      ? y + amount * (x * slope + size * (0.022 * drift(u * 0.6) + 0.018 * up(u * 2.3 + w) + 0.006 * upFine(u * 7 + w * 5)))
      : x + amount * size * (0.02 * side(u * 1.9 + w * 1.4) + 0.006 * upFine(w * 6 - u * 5));
  }));
}

/** Characters this hand has no strokes for. */
export async function cannotWriteByHand(text: string, hand: PenHand): Promise<string[]> {
  const { glyphs } = await loadHand(hand);
  return [...new Set(text.normalize('NFC'))].filter(c => !/\s/.test(c) && !Object.hasOwn(glyphs, c));
}

/** Writes text by hand. The first line starts at (0, 0); further ones go below. */
export async function writeByHand(text: string, { hand, size, seed, width }: { hand: PenHand; size: number; seed: number; width?: number }): Promise<Strokes> {
  const { glyphs, unitsPerEm } = await loadHand(hand);
  const k = size / unitsPerEm;
  const advance = (c: string) => (glyphs[c]?.[0] ?? 300) * k;
  const long = (s: string) => [...s].reduce((sum, c) => sum + advance(c), 0);
  const gap = wander(seed + 101);

  const lines: string[] = [];
  for (const part of text.normalize('NFC').split(/\r?\n/)) {
    let line = '';
    for (const word of part.split(/\s+/).filter(Boolean)) {
      if (line && width && long(`${line} ${word}`) > width) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
    }
    lines.push(line);
  }
  return lines.flatMap((line, n) => {
    // People don't start every line at exactly the same spot.
    let x = n ? gap(n * 2.1) * size * 0.08 : 0;
    const strokes: Strokes = [];
    [...line].forEach((c, i) => {
      for (const s of glyphs[c]?.[1] ?? []) strokes.push(s.map((v, j) => (j % 2 ? v * k : x + v * k)));
      x += advance(c) * (c === ' ' ? 1.05 + gap(i) * 0.18 : 1);
    });
    return unsteady(strokes, size, seed + n * 13).map(s => s.map((v, j) => (j % 2 ? v - n * size * 1.25 : v)));
  });
}

/** Runs a smooth line through a few points, as a pen would. */
export function smoothStroke(points: number[]): number[] {
  const n = points.length / 2;
  if (n < 3) return points;
  const closed = Math.hypot(points[0] - points[2 * n - 2], points[1] - points[2 * n - 1]) < 1e-6;
  const at = (i: number): [number, number] => {
    const j = closed ? ((i % (n - 1)) + n - 1) % (n - 1) : Math.max(0, Math.min(n - 1, i));
    return [points[2 * j], points[2 * j + 1]];
  };
  const out = [points[0], points[1]];
  for (let i = 0; i < n - 1; i++) {
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    for (let step = 1; step <= 10; step++) {
      const t = step / 10;
      for (const q of [0, 1]) {
        out.push(0.5 * (2 * b[q] + (c[q] - a[q]) * t + (2 * a[q] - 5 * b[q] + 4 * c[q] - d[q]) * t * t + (3 * b[q] - a[q] - 3 * c[q] + d[q]) * t ** 3));
      }
    }
  }
  return out;
}

/** Straight strokes with points along the way, so that they can be bent a little. */
export function dividedStroke(points: number[], step: number): number[] {
  const out = [points[0], points[1]];
  for (let i = 2; i < points.length; i += 2) {
    const [x, y, u, v] = [points[i - 2], points[i - 1], points[i], points[i + 1]];
    const parts = Math.max(1, Math.min(40, Math.ceil(Math.hypot(u - x, v - y) / step)));
    for (let k = 1; k <= parts; k++) out.push(x + ((u - x) * k) / parts, y + ((v - y) * k) / parts);
  }
  return out;
}
