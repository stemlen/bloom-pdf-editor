import { describe, expect, it } from 'vitest';
import { evaluateFunction } from '../color/pdf-function';
import { paintSpace } from '../color/paint-color';
import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFStream, type PDFObject } from '../types';

const nums = (...v: number[]) => new PDFArray(v.map((n) => new PDFNumber(n)));
const none = new Map<string, PDFObject>();
function stream(entries: Record<string, PDFObject>, bytes: Uint8Array) {
  const s = new PDFStream(new PDFDict(Object.entries(entries)), bytes);
  s.decodedBytes = bytes;
  return s;
}
const calc = (code: string, inputs: number, outputs: number) => stream({
  FunctionType: new PDFNumber(4),
  Domain: nums(...Array.from({ length: inputs }, () => [0, 1]).flat()),
  Range: nums(...Array.from({ length: outputs }, () => [0, 1]).flat()),
}, new TextEncoder().encode(code));

describe('PDF functions', () => {
  it('runs calculator functions', () => {
    expect(evaluateFunction(calc('{dup .5 gt {1 exch sub} {2 mul} ifelse}', 1, 1), 0.25, none)).toEqual([0.5]);
    expect(evaluateFunction(calc('{dup .5 gt {1 exch sub} {2 mul} ifelse}', 1, 1), 0.75, none)).toEqual([0.25]);
    expect(evaluateFunction(calc('{.1 .2 .3 4 1 roll}', 1, 4), 0.9, none)).toEqual([0.3, 0.9, 0.1, 0.2]);
    expect(evaluateFunction(calc('{nonsense}', 1, 1), 0.5, none)).toBeNull();
  });

  it('reads between the samples, with more than one input too', () => {
    const f = stream({ FunctionType: new PDFNumber(0), Domain: nums(0, 1, 0, 1), Range: nums(0, 1), Size: nums(2, 2), BitsPerSample: new PDFNumber(8) }, new Uint8Array([0, 255, 0, 255]));
    expect(evaluateFunction(f, [0.5, 0.3], none)![0]).toBeCloseTo(0.5);
    expect(evaluateFunction(f, [1, 1], none)![0]).toBeCloseTo(1);
  });
});

describe('colour spaces of paints', () => {
  it('uses the tint function of a spot colour', () => {
    const cs = new PDFArray([new PDFName('Separation'), new PDFName('Spot'), new PDFName('DeviceRGB'), calc('{dup 1 exch sub exch 0}', 1, 3)]);
    expect(paintSpace(cs, none).rgb([1])).toEqual([0, 1, 0]);
  });
  it('looks indexed colours up', () => {
    const cs = new PDFArray([new PDFName('Indexed'), new PDFName('DeviceRGB'), new PDFNumber(1), new PDFHexString('000000FF0000')]);
    expect(paintSpace(cs, none).rgb([1])).toEqual([1, 0, 0]);
  });
});
