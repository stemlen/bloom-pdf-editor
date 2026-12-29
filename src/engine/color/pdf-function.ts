/** PDF functions (ISO 32000-1 §7.10): sampled, exponential, stitching and calculator. */

import { resolveRef } from '../parser/parser';
import { PDFArray, PDFDict, PDFNumber, PDFStream, type PDFObject, type PDFRef } from '../types';

type Objects = Map<string, PDFObject>;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export const numbersIn = (d: PDFDict, key: string, objects: Objects): number[] | null => {
  const a = resolveRef(d.get(key) as PDFRef, objects);
  return a instanceof PDFArray ? a.items.map(i => { const v = resolveRef(i as PDFRef, objects); return v instanceof PDFNumber ? v.value : 0; }) : null;
};

/** The outputs of a function, or null when it can't be worked out. */
export function evaluateFunction(raw: PDFObject | undefined, input: number | number[], objects: Objects): number[] | null {
  const fn = resolveRef(raw as PDFRef, objects);
  if (fn instanceof PDFArray) {
    const parts = fn.items.map(f => evaluateFunction(f, input, objects));
    return parts.every(p => p !== null) ? parts.flat() as number[] : null;
  }
  const dict = fn instanceof PDFStream ? fn.dict : fn instanceof PDFDict ? fn : null;
  if (!dict) return null;
  const domain = numbersIn(dict, 'Domain', objects) ?? [0, 1];
  const range = numbersIn(dict, 'Range', objects);
  const xs = (typeof input === 'number' ? [input] : input).map((v, i) => clamp(v, domain[i * 2] ?? 0, domain[i * 2 + 1] ?? 1));
  const [d0, d1] = domain;
  const x = xs[0];
  switch (dict.getNumber('FunctionType')) {
    case 0: return fn instanceof PDFStream && range ? sampled(fn, xs, domain, range, objects) : null;
    case 2: {
      const c0 = numbersIn(dict, 'C0', objects) ?? [0];
      const c1 = numbersIn(dict, 'C1', objects) ?? [1];
      const p = x ** (dict.getNumber('N') ?? 1);
      return c0.map((c, i) => c + p * ((c1[i] ?? c) - c));
    }
    case 3: {
      const fns = resolveRef(dict.get('Functions') as PDFRef, objects);
      const bounds = numbersIn(dict, 'Bounds', objects) ?? [];
      const encode = numbersIn(dict, 'Encode', objects) ?? [];
      if (!(fns instanceof PDFArray)) return null;
      const k = bounds.filter(b => x >= b).length;
      const [lo, hi] = [bounds[k - 1] ?? d0, bounds[k] ?? d1];
      const [e0, e1] = [encode[k * 2] ?? 0, encode[k * 2 + 1] ?? 1];
      return evaluateFunction(fns.items[Math.min(k, fns.items.length - 1)], e0 + ((x - lo) / (hi - lo || 1)) * (e1 - e0), objects);
    }
    case 4: {
      if (!(fn instanceof PDFStream)) return null;
      const out = calculate(fn, xs);
      if (!out || !range) return out;
      const n = range.length / 2;
      return out.length < n ? null : out.slice(-n).map((v, i) => clamp(v, range[i * 2], range[i * 2 + 1]));
    }
    default: return null;
  }
}

function sampled(fn: PDFStream, xs: number[], domain: number[], range: number[], objects: Objects): number[] | null {
  const bits = fn.dict.getNumber('BitsPerSample') ?? 8;
  const size = numbersIn(fn.dict, 'Size', objects);
  if ((bits !== 8 && bits !== 16) || !size || size.length !== xs.length || size.some(s => s < 1) || xs.length > 4) return null;
  const encode = numbersIn(fn.dict, 'Encode', objects) ?? size.flatMap(s => [0, s - 1]);
  const decode = numbersIn(fn.dict, 'Decode', objects) ?? range;
  const data = fn.getBytes();
  const n = range.length / 2;
  const at = xs.map((x, i) => {
    const [lo, hi] = [domain[i * 2], domain[i * 2 + 1]];
    return clamp(encode[i * 2] + ((x - lo) / (hi - lo || 1)) * (encode[i * 2 + 1] - encode[i * 2]), 0, size[i] - 1);
  });
  const sum = new Array<number>(n).fill(0);
  // Every corner of the cell the point is in, each as much as it is near.
  for (let corner = 0; corner < 1 << xs.length; corner++) {
    let weight = 1;
    let index = 0;
    let stride = 1;
    for (let i = 0; i < xs.length; i++) {
      const lo = Math.floor(at[i]);
      const up = (corner >> i) & 1;
      weight *= up ? at[i] - lo : 1 - at[i] + lo;
      index += Math.min(size[i] - 1, lo + up) * stride;
      stride *= size[i];
    }
    if (!weight) continue;
    for (let c = 0; c < n; c++) {
      const j = index * n + c;
      sum[c] += weight * (bits === 8 ? (data[j] ?? 0) / 255 : (((data[j * 2] ?? 0) << 8) | (data[j * 2 + 1] ?? 0)) / 65535);
    }
  }
  return sum.map((v, c) => decode[c * 2] + v * (decode[c * 2 + 1] - decode[c * 2]));
}

type Code = Array<number | string | Code>;
const programs = new WeakMap<PDFStream, Code | null>();

function parseProgram(fn: PDFStream): Code | null {
  const known = programs.get(fn);
  if (known !== undefined) return known;
  const words = new TextDecoder('latin1').decode(fn.getBytes()).replace(/%[^\r\n]*/g, ' ').match(/[{}]|[^\s{}]+/g) ?? [];
  let at = 0;
  const block = (): Code | null => {
    const code: Code = [];
    while (at < words.length) {
      const w = words[at++];
      if (w === '}') return code;
      if (w === '{') { const inner = block(); if (!inner) return null; code.push(inner); } else code.push(Number.isNaN(Number(w)) ? w : Number(w));
    }
    return null;
  };
  const program = words[at++] === '{' ? block() : null;
  programs.set(fn, program);
  return program;
}

function calculate(fn: PDFStream, xs: number[]): number[] | null {
  const program = parseProgram(fn);
  if (!program) return null;
  const s = [...xs];
  const pop = () => { const v = s.pop(); if (v === undefined) throw new Error('empty stack'); return v; };
  const two = (f: (a: number, b: number) => number | boolean) => { const b = pop(); const a = pop(); s.push(Number(f(a, b))); };
  const one = (f: (a: number) => number) => s.push(f(pop()));
  const rad = Math.PI / 180;
  const ops: Record<string, () => void> = {
    add: () => two((a, b) => a + b), sub: () => two((a, b) => a - b), mul: () => two((a, b) => a * b),
    div: () => two((a, b) => (b ? a / b : 0)), idiv: () => two((a, b) => (b ? Math.trunc(a / b) : 0)), mod: () => two((a, b) => (b ? a % b : 0)),
    neg: () => one(a => -a), abs: () => one(Math.abs), ceiling: () => one(Math.ceil), floor: () => one(Math.floor),
    round: () => one(Math.round), truncate: () => one(Math.trunc), cvi: () => one(Math.trunc), cvr: () => {},
    sqrt: () => one(a => Math.sqrt(Math.max(0, a))), sin: () => one(a => Math.sin(a * rad)), cos: () => one(a => Math.cos(a * rad)),
    atan: () => two((a, b) => (Math.atan2(a, b) / rad + 360) % 360), exp: () => two((a, b) => a ** b), ln: () => one(Math.log), log: () => one(Math.log10),
    eq: () => two((a, b) => a === b), ne: () => two((a, b) => a !== b), gt: () => two((a, b) => a > b), ge: () => two((a, b) => a >= b),
    lt: () => two((a, b) => a < b), le: () => two((a, b) => a <= b), and: () => two((a, b) => a & b), or: () => two((a, b) => a | b),
    xor: () => two((a, b) => a ^ b), bitshift: () => two((a, b) => (b > 0 ? a << b : a >> -b)), not: () => one(a => (a === 0 || a === 1 ? 1 - a : ~a)),
    true: () => s.push(1), false: () => s.push(0),
    pop: () => { pop(); }, exch: () => { const b = pop(); const a = pop(); s.push(b, a); }, dup: () => { const a = pop(); s.push(a, a); },
    copy: () => { const n = pop(); if (n > 0) s.push(...s.slice(-n)); }, index: () => { const n = pop(); s.push(s[s.length - 1 - n] ?? 0); },
    roll: () => { const j = pop(); const n = pop(); if (n < 1) return; const part = s.splice(-n); const k = ((j % n) + n) % n; s.push(...part.slice(n - k), ...part.slice(0, n - k)); },
  };
  const run = (code: Code) => {
    for (let i = 0; i < code.length; i++) {
      const c = code[i];
      if (typeof c === 'number') s.push(c);
      else if (Array.isArray(c)) {
        const next = code[i + 1];
        if (next === 'if') { if (pop()) run(c); i += 1; } else if (Array.isArray(next) && code[i + 2] === 'ifelse') { run(pop() ? c : next); i += 2; }
      } else { const op = ops[c]; if (!op) throw new Error(`unknown operator ${c}`); op(); }
    }
  };
  try { run(program); } catch { return null; }
  return s.every(Number.isFinite) ? s : null;
}
