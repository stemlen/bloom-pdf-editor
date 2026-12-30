/** Glyph shapes of an embedded CFF font, for writing them to another font format. */

import { readDict, readIndex } from './cff-glyphs';
import type { GlyphCommand } from './truetype-parser';

type Range = [number, number];
interface Program {
  data: Uint8Array;
  letters: Range[];
  global: Range[];
  /** Subroutines of the private part a glyph belongs to. */
  local: (gid: number) => Range[];
}

const programs = new WeakMap<Uint8Array, Program | null>();

/** Outline of a glyph in font units, y up. Null when the font can't be read. */
export function cffOutline(cff: Uint8Array, gid: number): GlyphCommand[] | null {
  let program = programs.get(cff);
  if (program === undefined) {
    try { program = open(cff); } catch { program = null; }
    programs.set(cff, program);
  }
  if (!program || !program.letters[gid]) return null;
  try { return run(program, gid); } catch { return null; }
}

function open(d: Uint8Array): Program | null {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const tops = readIndex(v, readIndex(v, d[2]).end);
  const strings = readIndex(v, tops.end);
  const global = readIndex(v, strings.end).items;
  if (!tops.items.length) return null;
  const top = readDict(d, ...tops.items[0]);
  const at = top.get(17)?.[0];
  if (!at) return null;
  const letters = readIndex(v, at).items;
  const subrs = (dict: Map<number, number[]>): Range[] => {
    const [size, offset] = dict.get(18) ?? [];
    if (!size || !offset) return [];
    const rel = readDict(d, offset, offset + size).get(19)?.[0];
    return rel ? readIndex(v, offset + rel).items : [];
  };
  const parts = top.get(1236)?.[0];
  if (!top.has(1230) || !parts) {
    const own = subrs(top);
    return { data: d, letters, global, local: () => own };
  }
  const each = readIndex(v, parts).items.map(r => subrs(readDict(d, ...r)));
  const select = top.get(1237)?.[0] ?? 0;
  const part = new Uint8Array(letters.length);
  if (select && d[select] === 0) part.set(d.subarray(select + 1, select + 1 + letters.length));
  else if (select && d[select] === 3) {
    const n = v.getUint16(select + 1);
    for (let i = 0; i < n; i++) part.fill(d[select + 5 + i * 3], v.getUint16(select + 3 + i * 3), v.getUint16(select + 6 + i * 3));
  }
  return { data: d, letters, global, local: gid => each[part[gid]] ?? [] };
}

/** The Type 2 charstring machine; hints are read past. */
function run({ data: d, letters, global, local }: Program, gid: number): GlyphCommand[] {
  const out: GlyphCommand[] = [];
  const own = local(gid);
  const bias = (list: Range[]) => (list.length < 1240 ? 107 : list.length < 33900 ? 1131 : 32768);
  let stack: number[] = [];
  let [x, y, stems] = [0, 0, 0];
  let started = false;
  let open = false;
  let budget = 200_000;
  const close = () => { if (open) out.push({ type: 'Z', args: [] }); open = false; };
  const move = (dx: number, dy: number) => { close(); x += dx; y += dy; out.push({ type: 'M', args: [x, y] }); open = true; };
  const line = (dx: number, dy: number) => { x += dx; y += dy; out.push({ type: 'L', args: [x, y] }); };
  const curve = (a: number, b: number, c: number, e: number, f: number, g: number) => {
    const [x1, y1] = [x + a, y + b];
    const [x2, y2] = [x1 + c, y1 + e];
    x = x2 + f; y = y2 + g;
    out.push({ type: 'C', args: [x1, y1, x2, y2, x, y] });
  };
  /** The first operator may have the letter's width in front. */
  const drop = (expected: number) => { if (!started && stack.length > expected) stack.shift(); started = true; };
  const hints = () => { if (!started && stack.length % 2) stack.shift(); started = true; stems += stack.length >> 1; stack = []; };

  const exec = ([from, to]: Range, depth: number): boolean => {
    if (depth > 10) return true;
    for (let p = from; p < to;) {
      if (--budget < 0) throw new Error('charstring too long');
      const b = d[p++];
      if (b >= 32 || b === 28) {
        if (b === 28) { stack.push(((d[p] << 24) >> 16) | d[p + 1]); p += 2; }
        else if (b <= 246) stack.push(b - 139);
        else if (b <= 250) stack.push((b - 247) * 256 + d[p++] + 108);
        else if (b <= 254) stack.push(-(b - 251) * 256 - d[p++] - 108);
        else { stack.push(((d[p] << 24) | (d[p + 1] << 16) | (d[p + 2] << 8) | d[p + 3]) / 65536); p += 4; }
        continue;
      }
      const s = stack;
      switch (b) {
        case 1: case 3: case 18: case 23: hints(); break;
        case 19: case 20: hints(); p += (stems + 7) >> 3; break;
        case 21: drop(2); move(stack[0] ?? 0, stack[1] ?? 0); stack = []; break;
        case 22: drop(1); move(stack[0] ?? 0, 0); stack = []; break;
        case 4: drop(1); move(0, stack[0] ?? 0); stack = []; break;
        case 5: for (let i = 0; i + 1 < s.length; i += 2) line(s[i], s[i + 1]); stack = []; break;
        case 6: case 7: s.forEach((n, i) => ((i % 2 === 0) === (b === 6) ? line(n, 0) : line(0, n))); stack = []; break;
        case 8: for (let i = 0; i + 5 < s.length; i += 6) curve(s[i], s[i + 1], s[i + 2], s[i + 3], s[i + 4], s[i + 5]); stack = []; break;
        case 24: {
          let i = 0;
          for (; i + 7 < s.length; i += 6) curve(s[i], s[i + 1], s[i + 2], s[i + 3], s[i + 4], s[i + 5]);
          line(s[i], s[i + 1]); stack = []; break;
        }
        case 25: {
          let i = 0;
          for (; i + 7 < s.length; i += 2) line(s[i], s[i + 1]);
          curve(s[i], s[i + 1], s[i + 2], s[i + 3], s[i + 4], s[i + 5]); stack = []; break;
        }
        case 26: {
          let i = s.length % 4 ? 1 : 0;
          let dx = i ? s[0] : 0;
          for (; i + 3 < s.length; i += 4) { curve(dx, s[i], s[i + 1], s[i + 2], 0, s[i + 3]); dx = 0; }
          stack = []; break;
        }
        case 27: {
          let i = s.length % 4 ? 1 : 0;
          let dy = i ? s[0] : 0;
          for (; i + 3 < s.length; i += 4) { curve(s[i], dy, s[i + 1], s[i + 2], s[i + 3], 0); dy = 0; }
          stack = []; break;
        }
        case 30: case 31: {
          let across = b === 31;
          for (let i = 0; i + 3 < s.length; i += 4) {
            const extra = s.length - i === 5 ? s[i + 4] : 0;
            if (across) curve(s[i], 0, s[i + 1], s[i + 2], extra, s[i + 3]);
            else curve(0, s[i], s[i + 1], s[i + 2], s[i + 3], extra);
            across = !across;
          }
          stack = []; break;
        }
        case 10: case 29: {
          const list = b === 10 ? own : global;
          const r = list[(stack.pop() ?? 0) + bias(list)];
          if (r && exec(r, depth + 1)) return true;
          break;
        }
        case 11: return false;
        case 14: {
          if (!started && (s.length === 1 || s.length === 5)) s.shift();
          close();
          return true;
        }
        case 12: {
          const op = d[p++];
          if (op === 35) { curve(s[0], s[1], s[2], s[3], s[4], s[5]); curve(s[6], s[7], s[8], s[9], s[10], s[11]); }
          else if (op === 34) { curve(s[0], 0, s[1], s[2], s[3], 0); curve(s[4], 0, s[5], -s[2], s[6], 0); }
          else if (op === 36) { curve(s[0], s[1], s[2], s[3], s[4], 0); curve(s[5], 0, s[6], s[7], s[8], -(s[1] + s[3] + s[7])); }
          else if (op === 37) {
            const dx = s[0] + s[2] + s[4] + s[6] + s[8];
            const dy = s[1] + s[3] + s[5] + s[7] + s[9];
            const flat = Math.abs(dx) > Math.abs(dy);
            curve(s[0], s[1], s[2], s[3], s[4], s[5]);
            curve(s[6], s[7], s[8], s[9], flat ? s[10] : -dx, flat ? -dy : s[10]);
          }
          stack = []; break;
        }
        default: stack = [];
      }
    }
    return false;
  };
  exec(letters[gid], 0);
  close();
  return out;
}
