/**
 * Type 1 font programs (/FontFile), as TeX and older publishing tools embed them.
 *
 * Browsers can't load Type 1, so the program is rewritten as CFF, which goes on
 * through the same path as other embedded fonts. Outlines, widths, names and the
 * built-in encoding are kept; hints are not, as the page is drawn on a canvas.
 */

export interface Type1Glyph {
  width: number;
  /** Drawing steps in font units, relative to the point before. */
  path: Array<['m' | 'l', number, number] | ['c', number, number, number, number, number, number]>;
}

export interface Type1Font {
  name: string;
  matrix: number[];
  bbox: number[];
  glyphs: Map<string, Type1Glyph>;
  /** Built-in encoding, or null for StandardEncoding. */
  encoding: Map<number, string> | null;
}

const latin1 = (b: Uint8Array) => {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
};

/** Undo the font's own encryption; the first `skip` bytes are random. */
function decrypt(data: Uint8Array, key: number, skip: number): Uint8Array {
  const out = new Uint8Array(Math.max(0, data.length - skip));
  let r = key;
  for (let i = 0; i < data.length; i++) {
    const c = data[i];
    if (i >= skip) out[i - skip] = c ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
  }
  return out;
}

/** The PFB form wraps the parts of the font in small headers. */
function unwrapPfb(d: Uint8Array): Uint8Array {
  if (d[0] !== 0x80) return d;
  const parts: Uint8Array[] = [];
  for (let p = 0; d[p] === 0x80 && d[p + 1] !== 3 && p + 6 <= d.length;) {
    const n = d[p + 2] | (d[p + 3] << 8) | (d[p + 4] << 16) | (d[p + 5] << 24);
    parts.push(d.subarray(p + 6, p + 6 + n));
    p += 6 + n;
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export function isType1Data(d: Uint8Array): boolean {
  const at = d[0] === 0x80 ? 6 : 0;
  return d[at] === 0x25 && d[at + 1] === 0x21; // %!
}

export function parseType1(bytes: Uint8Array): Type1Font | null {
  const d = unwrapPfb(bytes);
  const all = latin1(d);
  const mark = all.indexOf('eexec');
  if (mark < 0) return null;
  const head = all.slice(0, mark);
  let from = mark + 5;
  while (from < d.length && (d[from] === 0x20 || d[from] === 0x0a || d[from] === 0x0d || d[from] === 0x09)) from++;
  let cipher = d.subarray(from);
  if (/^[0-9a-fA-F\s]{8}/.test(all.slice(from, from + 8))) {
    const hex = all.slice(from).replace(/[^0-9a-fA-F]/g, '');
    cipher = Uint8Array.from({ length: hex.length >> 1 }, (_, i) => parseInt(hex.substr(i * 2, 2), 16));
  }
  const body = decrypt(cipher, 55665, 4);
  const text = latin1(body);

  const lenIV = Number(/\/lenIV\s+(-?\d+)/.exec(text)?.[1] ?? 4);
  const program = (at: number, length: number) => {
    const raw = body.subarray(at, at + length);
    return lenIV < 0 ? raw : decrypt(raw, 4330, lenIV);
  };

  // `12 34 RD <34 bytes> NP` for subroutines, `/a 34 RD <34 bytes> ND` for letters.
  const subrs: Uint8Array[] = [];
  const charsAt = text.indexOf('/CharStrings');
  if (charsAt < 0) return null;
  const subrsAt = text.indexOf('/Subrs');
  if (subrsAt >= 0) {
    const next = /\s*dup\s+(\d+)\s+(\d+)\s+(?:RD|-\||\S+) /y;
    next.lastIndex = text.indexOf('dup', subrsAt);
    for (let m = next.exec(text); m; m = next.exec(text)) {
      const at = next.lastIndex;
      subrs[+m[1]] = program(at, +m[2]);
      const after = text.indexOf('dup', at + +m[2]);
      if (after < 0 || after - (at + +m[2]) > 24) break;
      next.lastIndex = after;
    }
  }
  const programs = new Map<string, Uint8Array>();
  const glyph = /\/([^\s/{}[\]()<>%]+)\s+(\d+)\s+(?:RD|-\||\S+) /g;
  glyph.lastIndex = text.indexOf('begin', charsAt);
  for (let m = glyph.exec(text); m; m = glyph.exec(text)) {
    if (!programs.has(m[1])) programs.set(m[1], program(glyph.lastIndex, +m[2]));
    glyph.lastIndex += +m[2];
  }
  if (programs.size === 0) return null;

  const glyphs = new Map<string, Type1Glyph>();
  for (const [name, code] of programs) {
    try { glyphs.set(name, run(code, subrs, programs)); } catch { glyphs.set(name, { width: 0, path: [] }); }
  }

  const list = (key: string) => new RegExp(`/${key}\\s*[[{]([^\\]}]*)[\\]}]`).exec(head)?.[1].trim().split(/\s+/).map(Number);
  const matrix = list('FontMatrix');
  const bbox = list('FontBBox');
  let encoding: Map<number, string> | null = null;
  if (!/\/Encoding\s+StandardEncoding/.test(head)) {
    encoding = new Map();
    for (const m of head.matchAll(/dup\s+(\d+#)?([0-9a-fA-F]+)\s*\/(\S+)\s+put/g)) {
      encoding.set(parseInt(m[2], m[1] ? parseInt(m[1], 10) : 10), m[3]);
    }
  }
  return {
    name: /\/FontName\s*\/(\S+)/.exec(head)?.[1] ?? 'Type1',
    matrix: matrix?.length === 6 && matrix.every(Number.isFinite) && matrix[0] ? matrix : [0.001, 0, 0, 0.001, 0, 0],
    bbox: bbox?.length === 4 && bbox.every(Number.isFinite) ? bbox : [0, 0, 0, 0],
    glyphs, encoding,
  };
}

/** Draw a letter's program and note the outline it makes. */
function run(start: Uint8Array, subrs: Uint8Array[], programs: Map<string, Uint8Array>): Type1Glyph {
  const out: Type1Glyph = { width: 0, path: [] };
  let stack: number[] = [];
  const ps: number[] = [];
  let x = 0;
  let y = 0;
  // Where the outline written so far ends.
  let px = 0;
  let py = 0;
  let flex: Array<[number, number]> | null = null;
  let left = 0;

  const move = (dx: number, dy: number) => {
    x += dx;
    y += dy;
    if (flex) { flex.push([x, y]); return; }
    out.path.push(['m', x - px, y - py]);
    [px, py] = [x, y];
  };
  const line = (dx: number, dy: number) => {
    x += dx;
    y += dy;
    out.path.push(['l', x - px, y - py]);
    [px, py] = [x, y];
  };
  const curve = (a: number, b: number, c: number, e: number, f: number, g: number) => {
    out.path.push(['c', a, b, c, e, f, g]);
    x += a + c + f;
    y += b + e + g;
    [px, py] = [x, y];
  };

  /** False once the letter is finished. */
  const exec = (code: Uint8Array, depth: number): boolean => {
    if (depth > 12) return false;
    for (let i = 0; i < code.length;) {
      const b = code[i++];
      if (b >= 32) {
        if (b <= 246) stack.push(b - 139);
        else if (b <= 250) stack.push((b - 247) * 256 + code[i++] + 108);
        else if (b <= 254) stack.push(-(b - 251) * 256 - code[i++] - 108);
        else { stack.push((code[i] << 24) | (code[i + 1] << 16) | (code[i + 2] << 8) | code[i + 3]); i += 4; }
        continue;
      }
      const s = stack;
      switch (b) {
        case 13: left = x = s[0]; out.width = s[1]; stack = []; break; // hsbw
        case 21: move(s[0], s[1]); stack = []; break;
        case 22: move(s[0], 0); stack = []; break;
        case 4: move(0, s[0]); stack = []; break;
        case 5: line(s[0], s[1]); stack = []; break;
        case 6: line(s[0], 0); stack = []; break;
        case 7: line(0, s[0]); stack = []; break;
        case 8: curve(s[0], s[1], s[2], s[3], s[4], s[5]); stack = []; break;
        case 30: curve(0, s[0], s[1], s[2], s[3], 0); stack = []; break;
        case 31: curve(s[0], 0, s[1], s[2], 0, s[3]); stack = []; break;
        case 10: { // callsubr
          const sub = subrs[stack.pop()!];
          if (sub && !exec(sub, depth + 1)) return false;
          break;
        }
        case 11: return true;
        case 14: return false;
        case 12: {
          const b2 = code[i++];
          if (b2 === 12) { const q = stack.pop()!; stack.push(stack.pop()! / q); } // div
          else if (b2 === 7) { left = x = s[0]; y = s[1]; out.width = s[2]; stack = []; } // sbw
          else if (b2 === 6) { // seac: a letter and its accent
            const [asb, adx, ady, base, accent] = s;
            const { width } = out;
            const main = programs.get(STANDARD[base]);
            const mark = programs.get(STANDARD[accent]);
            const parts = [main && run(main, subrs, programs), mark && run(mark, subrs, programs)];
            let [ex, ey] = [0, 0];
            parts.forEach((part, k) => {
              if (!part) return;
              // Every part starts from its own origin.
              let [ox, oy] = k === 0 ? [0, 0] : [left - asb + adx, ady];
              let first = true;
              for (const step of part.path) {
                const next = [...step] as typeof step;
                if (first) { next[1] += ox - ex; next[2] += oy - ey; first = false; }
                out.path.push(next);
                [ox, oy] = [ox + sum(step, 1), oy + sum(step, 2)];
              }
              if (!first) [ex, ey] = [ox, oy];
            });
            out.width = width;
            return false;
          } else if (b2 === 16) { // callothersubr
            const which = stack.pop()!;
            const count = stack.pop()!;
            const args = stack.splice(Math.max(0, stack.length - count));
            if (which === 1) flex = [];
            else if (which === 0 && flex) {
              const f = flex;
              flex = null;
              if (f.length >= 7) {
                // The first point is only a reference; the other six make two curves.
                const p: Array<[number, number]> = [[px, py], ...f.slice(1, 7)];
                for (const k of [0, 3]) {
                  out.path.push(['c', p[k + 1][0] - p[k][0], p[k + 1][1] - p[k][1],
                    p[k + 2][0] - p[k + 1][0], p[k + 2][1] - p[k + 1][1], p[k + 3][0] - p[k + 2][0], p[k + 3][1] - p[k + 2][1]]);
                }
                [px, py] = p[6];
              }
              ps.push(args[2], args[1]);
            } else if (which === 3) ps.push(3);
            else if (which !== 2) ps.push(...args.reverse());
          } else if (b2 === 17) stack.push(ps.pop() ?? 0); // pop
          else if (b2 === 33) { x = s[0]; y = s[1]; stack = []; } // setcurrentpoint
          else stack = []; // hints
          break;
        }
        default: stack = []; // closepath, hints
      }
    }
    return true;
  };
  exec(start, 0);
  return out;
}

/** How far a step goes: across (from = 1) or up (from = 2). */
const sum = (step: Type1Glyph['path'][number], from: 1 | 2) => {
  let n = 0;
  for (let i = from; i < step.length; i += 2) n += step[i] as number;
  return n;
};

// ─── Writing CFF ────────────────────────────────────────────────────────────

const int32 = (n: number) => [29, (n >> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];

function real(n: number): number[] {
  const nibbles = [...String(n).replace(/e-/i, 'c').replace(/e\+?/i, 'b')]
    .map(c => (c === '.' ? 10 : c === 'b' ? 11 : c === 'c' ? 12 : c === '-' ? 14 : +c));
  nibbles.push(15);
  if (nibbles.length % 2) nibbles.push(15);
  return [30, ...Array.from({ length: nibbles.length / 2 }, (_, i) => nibbles[i * 2] * 16 + nibbles[i * 2 + 1])];
}

function index(items: ArrayLike<number>[]): number[] {
  if (items.length === 0) return [0, 0];
  const out = [items.length >> 8, items.length & 255, 4];
  let at = 1;
  const offset = (n: number) => out.push((n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255);
  offset(at);
  for (const i of items) offset(at += i.length);
  for (const i of items) for (let k = 0; k < i.length; k++) out.push(i[k]);
  return out;
}

const chars = (s: string) => Array.from(s, c => c.charCodeAt(0) & 255);

/** A number in a letter's program; fractions are kept to 1/65536. */
function operand(n: number): number[] {
  const v = Math.round(n * 65536) / 65536;
  if (Number.isInteger(v)) {
    if (v >= -107 && v <= 107) return [v + 139];
    if (v >= -32768 && v <= 32767) return [28, (v >> 8) & 255, v & 255];
  }
  const f = Math.round(v * 65536);
  return [255, (f >> 24) & 255, (f >> 16) & 255, (f >> 8) & 255, f & 255];
}

function charString(g: Type1Glyph): number[] {
  // With nominalWidthX = 0, the width comes first, before the first move.
  const out = operand(g.width);
  let moved = false;
  // Sums are rounded, not steps, so that small errors can't add up.
  let [x, y, wx, wy] = [0, 0, 0, 0];
  const pair = (dx: number, dy: number) => {
    x += dx;
    y += dy;
    const [nx, ny] = [Math.round(x * 256) / 256, Math.round(y * 256) / 256];
    out.push(...operand(nx - wx), ...operand(ny - wy));
    [wx, wy] = [nx, ny];
  };
  for (const step of g.path) {
    if (step[0] !== 'm' && !moved) out.push(...operand(0), ...operand(0), 21);
    moved = true;
    if (step[0] === 'c') {
      pair(step[1], step[2]);
      pair(step[3], step[4]);
      pair(step[5], step[6]);
      out.push(8);
    } else {
      pair(step[1], step[2]);
      out.push(step[0] === 'm' ? 21 : 5);
    }
  }
  out.push(14);
  return out;
}

/** The font as a bare CFF program. */
export function type1ToCff(font: Type1Font, standardStrings: string[]): Uint8Array {
  // Coded letters first, in the order of their codes: browsers only take that plain
  // form of the code table. A letter with several codes keeps the first.
  const codes = new Map<string, number>();
  for (const [c, n] of [...(font.encoding ?? [])].sort((a, b) => a[0] - b[0])) {
    if (c < 256 && n !== '.notdef' && font.glyphs.has(n) && !codes.has(n)) codes.set(n, c);
  }
  const names = ['.notdef', ...codes.keys(), ...[...font.glyphs.keys()].filter(n => n !== '.notdef' && !codes.has(n))];
  const sidOf = new Map(standardStrings.map((s, i) => [s, i]));
  const strings: string[] = [];
  const sid = (name: string) => {
    let id = sidOf.get(name);
    if (id === undefined) { id = standardStrings.length + strings.length; strings.push(name); sidOf.set(name, id); }
    return id;
  };
  const charset = [0, ...names.slice(1).flatMap(n => { const id = sid(n); return [id >> 8, id & 255]; })];

  const encoding = font.encoding ? [0, codes.size, ...codes.values()] : [];

  const letters = index(names.map(n => charString(font.glyphs.get(n) ?? { width: 0, path: [] })));
  const header = [1, 0, 4, 4, ...index([chars(font.name)])];
  const stringIndex = index(strings.map(chars));
  const plain = Math.abs(font.matrix[0] - 0.001) < 1e-9 && Math.abs(font.matrix[3] - 0.001) < 1e-9 && font.matrix.every((v, i) => i % 3 === 0 || !v);
  const top = (at: { charset: number; encoding: number; letters: number; private: number }) => [
    ...(plain ? [] : [...font.matrix.flatMap(real), 12, 7]),
    ...font.bbox.flatMap(v => int32(Math.round(v))), 5,
    ...int32(at.charset), 15,
    ...(encoding.length ? [...int32(at.encoding), 16] : []),
    ...int32(at.letters), 17,
    ...int32(PRIVATE.length), ...int32(at.private), 18,
  ];
  const size = index([top({ charset: 0, encoding: 0, letters: 0, private: 0 })]).length;
  const start = header.length + size + stringIndex.length + 2;
  const at = {
    charset: start,
    encoding: start + charset.length,
    letters: start + charset.length + encoding.length,
    private: start + charset.length + encoding.length + letters.length,
  };
  return Uint8Array.from([...header, ...index([top(at)]), ...stringIndex, 0, 0, ...charset, ...encoding, ...letters, ...PRIVATE]);
}

/** defaultWidthX is one no letter has, so that each writes its own; nominalWidthX is 0. */
const PRIVATE = [...int32(-30000), 20, ...int32(0), 21];

/** Letters that accents are built from, by their StandardEncoding code. */
const STANDARD: Record<number, string> = {
  96: 'quoteleft', 193: 'grave', 194: 'acute', 195: 'circumflex', 196: 'tilde', 197: 'macron', 198: 'breve', 199: 'dotaccent',
  200: 'dieresis', 202: 'ring', 203: 'cedilla', 205: 'hungarumlaut', 206: 'ogonek', 207: 'caron', 225: 'AE', 241: 'ae', 245: 'dotlessi',
  232: 'Lslash', 233: 'Oslash', 234: 'OE', 248: 'lslash', 249: 'oslash', 250: 'oe', 251: 'germandbls', 39: 'quoteright', 44: 'comma', 46: 'period',
};
for (let c = 65; c <= 90; c++) { STANDARD[c] = String.fromCharCode(c); STANDARD[c + 32] = String.fromCharCode(c + 32); }
