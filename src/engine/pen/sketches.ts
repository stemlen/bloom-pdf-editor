/** Small drawings the pen knows by heart: strokes on a sheet from 0 to 100, y going down. */
interface Sketch { strokes: number[][]; straight?: boolean }

const ring = (x: number, y: number, r: number, from = 0, points = 10) =>
  Array.from({ length: points + 1 }, (_, i) => from + ((i % points) / points) * Math.PI * 2).flatMap(a => [x + r * Math.cos(a), y + r * Math.sin(a)]);
const row = (n: number, at: (i: number) => number) => Array.from({ length: n }, (_, i) => [(i * 100) / (n - 1), at(i)]).flat();
const around = (n: number, make: (angle: number) => number[]) => Array.from({ length: n }, (_, i) => make((i / n) * Math.PI * 2 - Math.PI / 2));
const polar = (a: number, r: number) => [50 + r * Math.cos(a), 50 + r * Math.sin(a)];

export const SKETCHES = {
  heart: { strokes: [[50, 96, 24, 70, 6, 46, 4, 24, 18, 8, 36, 10, 50, 30], [50, 30, 64, 10, 82, 8, 96, 24, 94, 46, 76, 70, 50, 96]] },
  star: { strokes: [[20, 98, 50, 2, 80, 98, 2, 38, 98, 38, 20, 98]], straight: true },
  smiley: { strokes: [ring(50, 50, 48, -1.4), [35, 32, 35.5, 37, 35, 42], [65, 32, 65.5, 37, 65, 42], [26, 60, 36, 74, 50, 79, 64, 74, 74, 60]] },
  flower: { strokes: [ring(50, 50, 11), ...around(6, a => [...polar(a - 0.42, 13), ...polar(a - 0.44, 36), ...polar(a, 48), ...polar(a + 0.44, 36), ...polar(a + 0.42, 13)])] },
  sun: { strokes: [ring(50, 50, 24), ...around(10, a => [...polar(a, 32), ...polar(a, 48)])] },
  wavy_line: { strokes: [row(17, i => [50, 45, 50, 55][i % 4])] },
  zigzag: { strokes: [row(11, i => (i % 2 ? 42 : 58))], straight: true },
  spiral: { strokes: [Array.from({ length: 30 }, (_, i) => polar(i * 0.65, 1.7 * i)).flat()] },
  house: { strokes: [[12, 45, 12, 98, 88, 98, 88, 45], [2, 52, 50, 4, 98, 52], [42, 98, 42, 68, 60, 68, 60, 98]], straight: true },
  scribble: { strokes: [Array.from({ length: 19 }, (_, i) => [4 + i * 5.1, i % 2 ? 24 + (i % 3) * 4 : 74 - (i % 5) * 3]).flat()] },
} satisfies Record<string, Sketch>;

export type SketchName = keyof typeof SKETCHES;
export const sketch = (name: SketchName): Sketch => SKETCHES[name];
