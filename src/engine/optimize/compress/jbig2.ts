/**
 * Lossless JBIG2 encoder (ITU-T T.88) for black-and-white scans: one generic
 * region, template 0, with typical prediction. Usually a fraction of the size
 * of fax or Flate data, and pixel-for-pixel the same picture.
 */

/** Table E.1: probability estimate, next state after MPS / LPS, and whether LPS swaps the sense. */
const QE = [
  [0x5601, 1, 1, 1], [0x3401, 2, 6, 0], [0x1801, 3, 9, 0], [0x0ac1, 4, 12, 0], [0x0521, 5, 29, 0], [0x0221, 38, 33, 0],
  [0x5601, 7, 6, 1], [0x5401, 8, 14, 0], [0x4801, 9, 14, 0], [0x3801, 10, 14, 0], [0x3001, 11, 17, 0], [0x2401, 12, 18, 0],
  [0x1c01, 13, 20, 0], [0x1601, 29, 21, 0], [0x5601, 15, 14, 1], [0x5401, 16, 14, 0], [0x5101, 17, 15, 0], [0x4801, 18, 16, 0],
  [0x3801, 19, 17, 0], [0x3401, 20, 18, 0], [0x3001, 21, 19, 0], [0x2801, 22, 19, 0], [0x2401, 23, 20, 0], [0x2201, 24, 21, 0],
  [0x1c01, 25, 22, 0], [0x1801, 26, 23, 0], [0x1601, 27, 24, 0], [0x1401, 28, 25, 0], [0x1201, 29, 26, 0], [0x1101, 30, 27, 0],
  [0x0ac1, 31, 28, 0], [0x09c1, 32, 29, 0], [0x08a1, 33, 30, 0], [0x0521, 34, 31, 0], [0x0441, 35, 32, 0], [0x02a1, 36, 33, 0],
  [0x0221, 37, 34, 0], [0x0141, 38, 35, 0], [0x0111, 39, 36, 0], [0x0085, 40, 37, 0], [0x0049, 41, 38, 0], [0x0025, 42, 39, 0],
  [0x0015, 43, 40, 0], [0x0009, 44, 41, 0], [0x0005, 45, 42, 0], [0x0001, 45, 43, 0], [0x5601, 46, 46, 0],
];
const PROB = Uint16Array.from(QE, (q) => q[0]);
const NEXT_MPS = Uint8Array.from(QE, (q) => q[1]);
const NEXT_LPS = Uint8Array.from(QE, (q) => q[2]);
const SWITCH = Uint8Array.from(QE, (q) => q[3]);

/** The MQ arithmetic coder of Annex E. */
class ArithmeticEncoder {
  private out = new Uint8Array(1 << 16);
  /** out[0] stands for the byte "before" the data and is dropped at the end. */
  private pos = 0;
  private a = 0x8000;
  private c = 0;
  private ct = 12;
  private index = new Uint8Array(1 << 16);
  private mps = new Uint8Array(1 << 16);

  encode(context: number, bit: number): void {
    const state = this.index[context];
    const qe = PROB[state];
    this.a -= qe;
    if (bit === this.mps[context]) {
      if (this.a & 0x8000) { this.c += qe; return; }
      if (this.a < qe) this.a = qe; else this.c += qe;
      this.index[context] = NEXT_MPS[state];
    } else {
      if (this.a < qe) this.c += qe; else this.a = qe;
      if (SWITCH[state]) this.mps[context] ^= 1;
      this.index[context] = NEXT_LPS[state];
    }
    do {
      this.a <<= 1;
      this.c = this.c * 2;
      if (--this.ct === 0) this.byteOut();
    } while (!(this.a & 0x8000));
  }

  private push(byte: number): void {
    if (++this.pos >= this.out.length) {
      const bigger = new Uint8Array(this.out.length * 2);
      bigger.set(this.out);
      this.out = bigger;
    }
    this.out[this.pos] = byte;
  }

  private byteOut(): void {
    if (this.out[this.pos] !== 0xff && this.c >= 0x8000000) {
      this.out[this.pos]++;
      this.c -= 0x8000000;
    }
    if (this.out[this.pos] === 0xff) {
      this.push((this.c >>> 20) & 0xff);
      this.c &= 0xfffff;
      this.ct = 7;
    } else {
      this.push((this.c >>> 19) & 0xff);
      this.c &= 0x7ffff;
      this.ct = 8;
    }
  }

  finish(): Uint8Array {
    const top = this.c + this.a;
    this.c = (this.c | 0xffff) >>> 0;
    if (this.c >= top) this.c -= 0x8000;
    this.c = this.c * 2 ** this.ct;
    this.byteOut();
    this.c = this.c * 2 ** this.ct;
    this.byteOut();
    if (this.out[this.pos] !== 0xff) this.push(0xff);
    this.push(0xac);
    return this.out.slice(1, this.pos + 1);
  }
}

/** Template 0 context that carries "this row repeats the one above". */
const ROW_REPEATS = 0x9b25;

function encodeRows(ink: Uint8Array, width: number, height: number): Uint8Array {
  const coder = new ArithmeticEncoder();
  // Rows are read through a border of white, two rows above and four pixels either side.
  const stride = width + 8;
  const rows = [new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride)];
  let wasRepeat = 0;
  for (let y = 0; y < height; y++) {
    const above2 = rows[y % 3];
    const above = rows[(y + 1) % 3];
    const row = rows[(y + 2) % 3];
    // After the rotation `above` is row y-1 and `above2` is row y-2.
    row.set(ink.subarray(y * width, (y + 1) * width), 4);
    let repeat = 1;
    for (let x = 4; x < width + 4; x++) if (row[x] !== above[x]) { repeat = 0; break; }
    coder.encode(ROW_REPEATS, repeat ^ wasRepeat);
    wasRepeat = repeat;
    if (repeat) continue;
    // Windows: 4 pixels left; 7 pixels (x-3…x+3) above; 5 pixels (x-2…x+2) two rows above.
    let left = 0;
    let one = (above[4] << 2) | (above[5] << 1) | above[6];
    let two = (above2[4] << 1) | above2[5];
    for (let x = 4; x < width + 4; x++) {
      one = ((one << 1) | above[x + 3]) & 0x7f;
      two = ((two << 1) | above2[x + 2]) & 0x1f;
      coder.encode(left | (one << 4) | (two << 11), row[x]);
      left = ((left << 1) | row[x]) & 0xf;
    }
  }
  return coder.finish();
}

const u32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];

/** `ink` holds one byte per pixel, 1 for black. Returns the data for a /JBIG2Decode stream. */
export function encodeJbig2(ink: Uint8Array, width: number, height: number): Uint8Array {
  const data = encodeRows(ink, width, height);
  const head = [
    // Page information: size, unknown resolution, lossless, not striped.
    ...u32(0), 0x30, 0, 1, ...u32(19), ...u32(width), ...u32(height), ...u32(0), ...u32(0), 1, 0, 0,
    // Immediate lossless generic region covering the page.
    ...u32(1), 0x27, 0, 1, ...u32(26 + data.length),
    ...u32(width), ...u32(height), ...u32(0), ...u32(0), 0,
    0x08, 0x03, 0xff, 0xfd, 0xff, 0x02, 0xfe, 0xfe, 0xfe,
  ];
  const out = new Uint8Array(head.length + data.length);
  out.set(head);
  out.set(data, head.length);
  return out;
}
