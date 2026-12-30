/** Shapes shared by the Word exporter. All lengths are points; y grows downwards from the page top. */

import type { WordFont } from './fonts';

export interface CharStyle {
  /** Font name written to Word. */
  font: string;
  size: number;
  bold: boolean;
  italic: boolean;
  /** Letters set narrower or wider than the font has them. */
  stretch?: number;
  /** Bold by being drawn twice, not by its font. */
  heavy?: boolean;
  /** RRGGBB */
  color: string;
  underline?: boolean;
  strike?: boolean;
  /** Text background, RRGGBB. */
  shade?: string;
  link?: string;
  /** Extra space after each letter, points. */
  spacing?: number;
  /** Baseline shift upwards, points (superscripts). */
  rise?: number;
  /** Text of a scan's OCR layer: kept for search, not painted. */
  hidden?: boolean;
  /** Set when another font stands in: used to measure its letters. */
  fit?: WordFont;
  /** The font Word will use, when its letter widths are known. */
  face?: WordFont;
}

export interface Char {
  t: string;
  x0: number;
  x1: number;
  style: CharStyle;
  /** Starts a numbered item, known from the numbers before or after it. */
  numbered?: boolean;
}

/** Everything on one baseline inside one area. */
export interface Row {
  chars: Char[];
  /** Index ranges of `chars` separated by wide gaps. */
  pieces: Array<[number, number]>;
  baseline: number;
  size: number;
  x0: number;
  x1: number;
}

export interface Box {
  left: number;
  right: number;
}

export interface HRule { x0: number; x1: number; y: number; w: number; color: string; id: number }
export interface VRule { x: number; y0: number; y1: number; w: number; color: string; id: number }
export interface FillRect { x: number; y: number; w: number; h: number; color: string; alpha: number; id: number }

export interface Segment { type: 'M' | 'L' | 'C' | 'Z'; points: number[] }

export interface Shape {
  kind: 'shape';
  x: number;
  y: number;
  w: number;
  h: number;
  /** Outline in page points; absent for a plain rectangle. */
  path?: Segment[];
  fill?: string;
  fillAlpha: number;
  stroke?: string;
  strokeWidth: number;
  gradient?: Gradient;
  /** Lengths of the dashes and the gaps between them, for a line. */
  dash?: [number, number];
  /** Words set inside the shape. */
  text?: Para[];
  id: number;
}

export interface Gradient {
  stops: Array<{ at: number; color: string }>;
  /** Clockwise from left-to-right; null for a radial one. */
  angle: number | null;
}

export interface Picture {
  kind: 'picture';
  /** Upright box of the picture before rotation. */
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number;
  flipH: boolean;
  flipV: boolean;
  /** Cropped-away fractions: left, top, right, bottom. */
  crop?: [number, number, number, number];
  media: Media;
  behind: boolean;
  id: number;
}

export interface Media { bytes: Uint8Array; ext: 'png' | 'jpeg'; key: string }

export interface SideText {
  kind: 'side-text';
  /** Bounds on the page. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Degrees counter-clockwise the text is turned. */
  angle: number;
  /** Length along the text and height across it. */
  length: number;
  height: number;
  /** See-through, so it goes behind the text. */
  faint: boolean;
  chars: Char[];
}

export type Drawing = Shape | Picture | SideText;

export interface PageModel {
  width: number;
  height: number;
  rows: Row[];
  hRules: HRule[];
  vRules: VRule[];
  fills: FillRect[];
  shapes: Shape[];
  pictures: Picture[];
  sideTexts: SideText[];
}

export type Align = 'left' | 'center' | 'right' | 'both';

export interface TabStop { pos: number; align: 'left' | 'right'; dots?: boolean }

export type Inline = { text: string; style: CharStyle } | { tab: true; style: CharStyle } | { softHyphen: true; style: CharStyle };

export interface ListInfo {
  /** Bullet character, or the pattern around a number such as "%1." */
  format: string;
  kind: 'bullet' | 'decimal' | 'lowerLetter' | 'upperLetter' | 'lowerRoman' | 'upperRoman';
  value: number;
  /** Marker and text positions from the area's left edge. */
  markerX: number;
  style: CharStyle;
}

export interface Para {
  kind: 'para';
  inlines: Inline[];
  align: Align;
  /** Indents from the area's edges; firstLine is relative to `indLeft`. */
  indLeft: number;
  indRight: number;
  firstLine: number;
  tabs: TabStop[];
  list?: ListInfo;
  first: number;
  last: number;
  /** Baseline distance; 0 for a single line. */
  pitch: number;
  size: number;
  lines: number;
  heading?: 1 | 2 | 3;
  /** Distance from the area's edges to the text of a single line. */
  cellPads?: [number, number];
}

export interface Border { w: number; color: string; dashed?: boolean }

export interface Cell {
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
  fill?: string;
  borders: { top?: Border; bottom?: Border; left?: Border; right?: Border };
  /** Paragraphs only; positions are page coordinates. */
  paras: Para[];
  /** Pictures between the paragraphs. */
  pictures?: Picture[];
}

export interface Table {
  kind: 'table';
  xs: number[];
  ys: number[];
  cells: Cell[];
}

export interface ImageBlock { kind: 'image'; picture: Picture }

export type Block = Para | Table | ImageBlock;

/** A stretch of a page set in one or more columns. */
export interface Region {
  columns: Array<{ box: Box; blocks: Block[] }>;
  top: number;
  bottom: number;
}

export const EM_GAP = 1.5;

const ROMAN: Array<[string, number]> = [['x', 10], ['ix', 9], ['v', 5], ['iv', 4], ['i', 1]];
/** Value of a roman number up to 39; 0 when it isn't one. */
export function roman(s: string): number {
  let n = 0;
  let rest = s.toLowerCase();
  for (const [r, v] of ROMAN) while (rest.startsWith(r)) { n += v; rest = rest.slice(r.length); }
  return rest ? 0 : n;
}
