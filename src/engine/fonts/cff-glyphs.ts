/** Which glyph is which inside a CFF font program: its charset, encoding and units. */

export const STANDARD_STRINGS = (''
  + '.notdef space exclam quotedbl numbersign dollar percent ampersand quoteright parenleft parenright asterisk '
  + 'plus comma hyphen period slash zero one two three four five six seven eight nine colon semicolon less equal '
  + 'greater question at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright '
  + 'asciicircum underscore quoteleft a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright '
  + 'asciitilde exclamdown cent sterling fraction yen florin section currency quotesingle quotedblleft '
  + 'guillemotleft guilsinglleft guilsinglright fi fl endash dagger daggerdbl periodcentered paragraph bullet '
  + 'quotesinglbase quotedblbase quotedblright guillemotright ellipsis perthousand questiondown grave acute '
  + 'circumflex tilde macron breve dotaccent dieresis ring cedilla hungarumlaut ogonek caron emdash AE ordfeminine '
  + 'Lslash Oslash OE ordmasculine ae dotlessi lslash oslash oe germandbls onesuperior logicalnot mu trademark Eth '
  + 'onehalf plusminus Thorn onequarter divide brokenbar degree thorn threequarters twosuperior registered minus '
  + 'eth multiply threesuperior copyright Aacute Acircumflex Adieresis Agrave Aring Atilde Ccedilla Eacute '
  + 'Ecircumflex Edieresis Egrave Iacute Icircumflex Idieresis Igrave Ntilde Oacute Ocircumflex Odieresis Ograve '
  + 'Otilde Scaron Uacute Ucircumflex Udieresis Ugrave Yacute Ydieresis Zcaron aacute acircumflex adieresis agrave '
  + 'aring atilde ccedilla eacute ecircumflex edieresis egrave iacute icircumflex idieresis igrave ntilde oacute '
  + 'ocircumflex odieresis ograve otilde scaron uacute ucircumflex udieresis ugrave yacute ydieresis zcaron '
  + 'exclamsmall Hungarumlautsmall dollaroldstyle dollarsuperior ampersandsmall Acutesmall parenleftsuperior '
  + 'parenrightsuperior twodotenleader onedotenleader zerooldstyle oneoldstyle twooldstyle threeoldstyle '
  + 'fouroldstyle fiveoldstyle sixoldstyle sevenoldstyle eightoldstyle nineoldstyle commasuperior '
  + 'threequartersemdash periodsuperior questionsmall asuperior bsuperior centsuperior dsuperior esuperior '
  + 'isuperior lsuperior msuperior nsuperior osuperior rsuperior ssuperior tsuperior ff ffi ffl parenleftinferior '
  + 'parenrightinferior Circumflexsmall hyphensuperior Gravesmall Asmall Bsmall Csmall Dsmall Esmall Fsmall Gsmall '
  + 'Hsmall Ismall Jsmall Ksmall Lsmall Msmall Nsmall Osmall Psmall Qsmall Rsmall Ssmall Tsmall Usmall Vsmall '
  + 'Wsmall Xsmall Ysmall Zsmall colonmonetary onefitted rupiah Tildesmall exclamdownsmall centoldstyle Lslashsmall '
  + 'Scaronsmall Zcaronsmall Dieresissmall Brevesmall Caronsmall Dotaccentsmall Macronsmall figuredash '
  + 'hypheninferior Ogoneksmall Ringsmall Cedillasmall questiondownsmall oneeighth threeeighths fiveeighths '
  + 'seveneighths onethird twothirds zerosuperior foursuperior fivesuperior sixsuperior sevensuperior eightsuperior '
  + 'ninesuperior zeroinferior oneinferior twoinferior threeinferior fourinferior fiveinferior sixinferior '
  + 'seveninferior eightinferior nineinferior centinferior dollarinferior periodinferior commainferior Agravesmall '
  + 'Aacutesmall Acircumflexsmall Atildesmall Adieresissmall Aringsmall AEsmall Ccedillasmall Egravesmall '
  + 'Eacutesmall Ecircumflexsmall Edieresissmall Igravesmall Iacutesmall Icircumflexsmall Idieresissmall Ethsmall '
  + 'Ntildesmall Ogravesmall Oacutesmall Ocircumflexsmall Otildesmall Odieresissmall OEsmall Oslashsmall '
  + 'Ugravesmall Uacutesmall Ucircumflexsmall Udieresissmall Yacutesmall Thornsmall Ydieresissmall 001.000 001.001 '
  + '001.002 001.003 Black Bold Book Light Medium Regular Roman Semibold ').trim().split(' ');

/** Codes of StandardEncoding, in the order of standard strings 1, 2, 3… */
const STANDARD_CODES = [
  ...Array.from({ length: 95 }, (_, i) => 32 + i),
  161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171, 172, 173, 174, 175, 177, 178, 179, 180, 182, 183, 184,
  185, 186, 187, 188, 189, 191, 193, 194, 195, 196, 197, 198, 199, 200, 202, 203, 205, 206, 207, 208, 225, 227,
  232, 233, 234, 235, 241, 245, 248, 249, 250, 251,
];

export interface CffGlyphs {
  /** CID-keyed: `ids` holds a CID per glyph. Otherwise glyphs go by name. */
  cidKeyed: boolean;
  ids: number[];
  names: string[];
  /** Built-in encoding: code → glyph. */
  encoding: Map<number, number>;
  unitsPerEm: number;
}

const cache = new WeakMap<Uint8Array, CffGlyphs | null>();

export function readCffGlyphs(cff: Uint8Array): CffGlyphs | null {
  let out = cache.get(cff);
  if (out === undefined) {
    try { out = read(cff); } catch { out = null; }
    cache.set(cff, out);
  }
  return out;
}

/** Where the entries of the INDEX at `at` start and end. */
export function readIndex(v: DataView, at: number): { items: Array<[number, number]>; end: number } {
  const count = v.getUint16(at);
  if (count === 0) return { items: [], end: at + 2 };
  const size = v.getUint8(at + 2);
  const offset = (i: number) => {
    let n = 0;
    for (let k = 0; k < size; k++) n = n * 256 + v.getUint8(at + 3 + i * size + k);
    return n;
  };
  const base = at + 2 + (count + 1) * size;
  const items = Array.from({ length: count }, (_, i): [number, number] => [base + offset(i), base + offset(i + 1)]);
  return { items, end: base + offset(count) };
}

/**
 * CID-keyed fonts list sub-fonts, and some writers put entries there that only
 * belong at the top (or an empty private part past the end of the file).
 * Browsers then refuse the font: give them a list with just what is needed.
 */
export function tidyCidFont(d: Uint8Array): Uint8Array {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const [from, to] = readIndex(v, readIndex(v, d[2]).end).items[0];
  const where = new Map<number, [number, number]>();
  const list = readDict(d, from, to, where).get(1236)?.[0];
  const at = where.get(1236);
  // The new list goes to the end, so its position must be stored as a 4-byte number.
  if (!list || !at || d[at[0]] !== 29) return d;
  const fonts = readIndex(v, list).items.map(([start, end]) => {
    const raw = new Map<number, [number, number]>();
    const [size = 0, offset = 0] = readDict(d, start, end, raw).get(18) ?? [];
    const matrix = raw.get(1207);
    const long = (n: number) => [29, n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
    return [...(matrix ? [...d.subarray(...matrix), 12, 7] : []), ...long(size), ...long(size ? offset : d[2]), 18];
  });
  const extra = [fonts.length >> 8, fonts.length & 255, 4];
  let next = 1;
  for (const font of [[], ...fonts]) {
    next += font.length;
    extra.push(next >>> 24, (next >> 16) & 255, (next >> 8) & 255, next & 255);
  }
  const out = new Uint8Array(d.length + extra.length + next - 1);
  out.set(d);
  out.set([...extra, ...fonts.flat()], d.length);
  new DataView(out.buffer).setUint32(at[0] + 1, d.length);
  return out;
}

function read(d: Uint8Array): CffGlyphs | null {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const tops = readIndex(v, readIndex(v, d[2]).end);
  const strings = readIndex(v, tops.end);
  if (!tops.items.length) return null;
  const top = readDict(d, ...tops.items[0]);
  const charStrings = top.get(17)?.[0];
  if (!charStrings) return null;
  const count = v.getUint16(charStrings);
  const cidKeyed = top.has(1230);
  const nameOf = (sid: number) => {
    if (sid < STANDARD_STRINGS.length) return STANDARD_STRINGS[sid];
    const at = strings.items[sid - STANDARD_STRINGS.length];
    return at ? String.fromCharCode(...d.subarray(...at)) : '';
  };

  // ── Charset ──
  const ids = [0];
  const charset = top.get(15)?.[0] ?? 0;
  if (charset === 0) for (let i = 1; i < count; i++) ids.push(i);
  else if (charset <= 2) return null; // the predefined expert sets
  else {
    const format = v.getUint8(charset);
    let p = charset + 1;
    while (ids.length < count) {
      const first = v.getUint16(p);
      p += 2;
      let left = 0;
      if (format === 1) left = v.getUint8(p++);
      else if (format === 2) { left = v.getUint16(p); p += 2; }
      for (let i = 0; i <= left && ids.length < count; i++) ids.push(first + i);
    }
  }

  // ── Built-in encoding ──
  const encoding = new Map<number, number>();
  const at = top.get(16)?.[0] ?? 0;
  if (!cidKeyed && at === 0) {
    const bySid = new Map(ids.map((sid, gid) => [sid, gid]));
    STANDARD_CODES.forEach((code, i) => { const gid = bySid.get(i + 1); if (gid) encoding.set(code, gid); });
  } else if (!cidKeyed && at > 1) {
    const format = v.getUint8(at);
    const n = v.getUint8(at + 1);
    let p = at + 2;
    let gid = 1;
    for (let i = 0; i < n; i++) {
      const first = v.getUint8(p++);
      const left = (format & 0x7f) === 1 ? v.getUint8(p++) : 0;
      for (let k = 0; k <= left; k++) encoding.set(first + k, gid++);
    }
    if (format & 0x80) {
      const extra = v.getUint8(p++);
      for (let i = 0; i < extra; i++, p += 3) {
        const twin = ids.indexOf(v.getUint16(p + 1));
        if (twin > 0) encoding.set(v.getUint8(p), twin);
      }
    }
  }

  const scale = top.get(1207)?.[0];
  return {
    cidKeyed, ids, names: cidKeyed ? [] : ids.map(nameOf), encoding,
    unitsPerEm: scale && scale > 0 ? Math.min(16384, Math.max(16, Math.round(1 / scale))) : 1000,
  };
}

/** Operator → operands; two-byte operators are 1200 + the second byte. `where` receives the operands' bytes. */
export function readDict(d: Uint8Array, from: number, to: number, where?: Map<number, [number, number]>): Map<number, number[]> {
  const out = new Map<number, number[]>();
  let stack: number[] = [];
  let begin = from;
  for (let p = from; p < to;) {
    const b = d[p++];
    if (b <= 21) {
      const end = p - 1;
      const operator = b === 12 ? 1200 + d[p++] : b;
      out.set(operator, stack);
      where?.set(operator, [begin, end]);
      begin = p;
      stack = [];
    } else if (b === 28) { stack.push(((d[p] << 24) >> 16) | d[p + 1]); p += 2; }
    else if (b === 29) { stack.push((d[p] << 24) | (d[p + 1] << 16) | (d[p + 2] << 8) | d[p + 3]); p += 4; }
    else if (b === 30) {
      let text = '';
      for (let done = false; !done && p < to;) {
        const byte = d[p++];
        for (const nibble of [byte >> 4, byte & 15]) {
          if (nibble === 15) { done = true; break; }
          text += ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '.', 'E', 'E-', '', '-'][nibble];
        }
      }
      stack.push(Number(text) || 0);
    } else if (b >= 32 && b <= 246) stack.push(b - 139);
    else if (b >= 247 && b <= 250) stack.push((b - 247) * 256 + d[p++] + 108);
    else if (b >= 251 && b <= 254) stack.push(-(b - 251) * 256 - d[p++] - 108);
  }
  return out;
}
