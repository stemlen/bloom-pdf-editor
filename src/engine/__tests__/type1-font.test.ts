import { describe, expect, it } from 'vitest';
import { isType1Data, parseType1, type1ToCff } from '../fonts/type1-font';
import { STANDARD_STRINGS, readCffGlyphs } from '../fonts/cff-glyphs';

const latin = (s: string) => Uint8Array.from(s, c => c.charCodeAt(0));

/** The Type 1 cipher, the way font makers apply it. */
function encrypt(plain: Uint8Array, key: number): Uint8Array {
  let r = key;
  return new Uint8Array([0, 0, 0, 0, ...plain].map(b => {
    const c = b ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
    return c;
  }));
}

/** Charstring from numbers and operators. */
function program(...items: Array<number | string>): Uint8Array {
  const ops: Record<string, number[]> = {
    hsbw: [13], rmoveto: [21], hlineto: [6], vlineto: [7], rlineto: [5], closepath: [9], endchar: [14], callsubr: [10], return: [11], div: [12, 12], seac: [12, 6],
  };
  const out: number[] = [];
  for (const i of items) {
    if (typeof i === 'string') out.push(...ops[i]);
    else if (i >= -107 && i <= 107) out.push(i + 139);
    else if (i > 0 && i <= 1131) out.push(((i - 108) >> 8) + 247, (i - 108) & 255);
    else if (i < 0 && i >= -1131) out.push(((-i - 108) >> 8) + 251, (-i - 108) & 255);
    else out.push(255, (i >> 24) & 255, (i >> 16) & 255, (i >> 8) & 255, i & 255);
  }
  return Uint8Array.from(out);
}

/** A made-up font: a box for "A", a small box for the accent, and both for "Aacute". */
function madeUpFont(): Uint8Array {
  const parts: Uint8Array[] = [];
  const put = (s: string | Uint8Array) => parts.push(typeof s === 'string' ? latin(s) : s);
  const entry = (head: string, code: Uint8Array, tail: string) => {
    const data = encrypt(code, 4330);
    put(`${head} ${data.length} RD `); put(data); put(tail);
  };
  put('dup /Private 8 dict dup begin\n/RD {string currentfile exch readstring pop} executeonly def\n/lenIV 4 def\n/Subrs 1 array\n');
  entry('dup 0', program(500, 'hlineto', 'return'), ' NP\n');
  put('ND\n2 index /CharStrings 4 dict dup begin\n');
  entry('/.notdef', program(0, 250, 'hsbw', 'endchar'), ' ND\n');
  entry('/A', program(50, 600, 'hsbw', 0, 0, 'rmoveto', 0, 'callsubr', 700, 'vlineto', -500, 'hlineto', 'closepath', 'endchar'), ' ND\n');
  entry('/acute', program(100, 300, 'hsbw', 0, 750, 'rmoveto', 200, 2, 'div', 'hlineto', 50, 'vlineto', -100, 'hlineto', 'closepath', 'endchar'), ' ND\n');
  entry('/Aacute', program(50, 600, 'hsbw', 100, 150, 0, 65, 194, 'seac'), ' ND\n');
  put('end\nend\nreadonly put\nmark currentfile closefile\n');
  const plain = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { plain.set(p, at); at += p.length; }
  const clear = latin('%!PS-AdobeFont-1.0: MadeUp 1.0\n/FontName /MadeUp def\n/FontMatrix [0.001 0 0 0.001 0 0] readonly def\n/Encoding StandardEncoding def\n/FontBBox {0 0 600 800} readonly def\ncurrentfile eexec\n');
  return new Uint8Array([...clear, ...encrypt(plain, 55665)]);
}

describe('Type 1 fonts', () => {
  it('are recognised', () => {
    expect(isType1Data(madeUpFont())).toBe(true);
    expect(isType1Data(latin('OTTO0000'))).toBe(false);
  });

  it('keep their letters, widths and shapes', () => {
    const font = parseType1(madeUpFont())!;
    expect(font.name).toBe('MadeUp');
    expect([...font.glyphs.keys()].sort()).toEqual(['.notdef', 'A', 'Aacute', 'acute']);
    const a = font.glyphs.get('A')!;
    expect(a.width).toBe(600);
    const box = (name: string) => {
      let [x, y] = [0, 0];
      const xs: number[] = [];
      const ys: number[] = [];
      for (const step of font.glyphs.get(name)!.path) {
        x += Number(step[step.length - 2]);
        y += Number(step[step.length - 1]);
        xs.push(x);
        ys.push(y);
      }
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    };
    // Side bearing 50, and 500 wide by way of a subroutine.
    expect(box('A')).toEqual([50, 0, 550, 700]);
    expect(box('acute')).toEqual([100, 750, 200, 800]);
    // The accented letter is both, with the accent where the font says.
    expect(box('Aacute')).toEqual([50, 0, 550, 800]);
  });

  it('become CFF fonts that browsers can load', () => {
    const cff = readCffGlyphs(type1ToCff(parseType1(madeUpFont())!, STANDARD_STRINGS))!;
    expect(cff).not.toBeNull();
    expect(JSON.stringify(cff, (_, v) => (v instanceof Map ? [...v] : v))).toContain('Aacute');
  });

  it('write their own code table the plain way, which is all browsers accept', () => {
    const font = { ...parseType1(madeUpFont())!, encoding: new Map([[9, 'acute'], [3, 'Aacute'], [200, 'acute']]) };
    const cff = type1ToCff(font, STANDARD_STRINGS);
    const table = [0, 2, 3, 9]; // format 0, two letters, their codes in glyph order
    expect(cff.some((_, i) => table.every((v, k) => cff[i + k] === v))).toBe(true);
    const names = Array.from(readCffGlyphs(cff)!.names ?? []);
    expect(names.slice(0, 3)).toEqual(['.notdef', 'Aacute', 'acute']);
  });
});
