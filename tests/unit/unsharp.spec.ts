import { describe, it, expect, vi } from 'vitest';
import { unsharp } from '../../workers/image-resize-worker/src/resize/unsharp';

/**
 * Exact reference implementation of `glur@2.0.0` `blurMono16` + legacy 3-buffer
 * `unsharp` for bit-exact parity verification.
 */
function refGaussCoef(sigma: number): Float32Array {
  if (sigma < 0.5) sigma = 0.5;
  const a = Math.exp(0.726 * 0.726) / sigma;
  const g1 = Math.exp(-a);
  const g2 = Math.exp(-2 * a);
  const k = ((1 - g1) * (1 - g1)) / (1 + 2 * a * g1 - g2);
  const a0 = k;
  const a1 = k * (a - 1) * g1;
  const a2 = k * (a + 1) * g1;
  const a3 = -k * g2;
  const b1 = 2 * g1;
  const b2 = -g2;
  const leftCorner = (a0 + a1) / (1 - b1 - b2);
  const rightCorner = (a2 + a3) / (1 - b1 - b2);
  return new Float32Array([a0, a1, a2, a3, b1, b2, leftCorner, rightCorner]);
}

function refConvolveMono16(
  src: Uint16Array,
  out: Uint16Array,
  line: Float32Array,
  coeff: Float32Array,
  width: number,
  height: number,
): void {
  for (let i = 0; i < height; i++) {
    let srcIndex = i * width;
    let outIndex = i;
    let lineIndex = 0;

    let prevSrc = src[srcIndex];
    let prevPrevOut = prevSrc * coeff[6];
    let prevOut = prevPrevOut;

    let coeffA0 = coeff[0];
    let coeffA1 = coeff[1];
    const coeffB1 = coeff[4];
    const coeffB2 = coeff[5];

    for (let j = 0; j < width; j++) {
      const currSrc = src[srcIndex];
      const currOut =
        currSrc * coeffA0 + prevSrc * coeffA1 + prevOut * coeffB1 + prevPrevOut * coeffB2;
      prevPrevOut = prevOut;
      prevOut = currOut;
      prevSrc = currSrc;
      line[lineIndex] = prevOut;
      lineIndex++;
      srcIndex++;
    }

    srcIndex--;
    lineIndex--;
    outIndex += height * (width - 1);

    prevSrc = src[srcIndex];
    prevPrevOut = prevSrc * coeff[7];
    prevOut = prevPrevOut;
    let currSrc = prevSrc;

    coeffA0 = coeff[2];
    coeffA1 = coeff[3];

    for (let j = width - 1; j >= 0; j--) {
      const currOut =
        currSrc * coeffA0 + prevSrc * coeffA1 + prevOut * coeffB1 + prevPrevOut * coeffB2;
      prevPrevOut = prevOut;
      prevOut = currOut;
      prevSrc = currSrc;
      currSrc = src[srcIndex];
      out[outIndex] = line[lineIndex] + prevOut;
      srcIndex--;
      lineIndex--;
      outIndex -= height;
    }
  }
}

function referenceUnsharp(
  img: Uint8Array,
  width: number,
  height: number,
  amount: number,
  radius: number,
  threshold: number,
): void {
  if (amount === 0 || radius < 0.5) return;
  if (radius > 2.0) radius = 2.0;

  const size = width * height;
  const brightness = new Uint16Array(size);
  for (let i = 0; i < size; i++) {
    const r = img[4 * i];
    const g = img[4 * i + 1];
    const b = img[4 * i + 2];
    const max = r >= g && r >= b ? r : g >= b && g >= r ? g : b;
    brightness[i] = max << 8;
  }
  const blured = new Uint16Array(brightness);
  const out = new Uint16Array(size);
  const tmpLine = new Float32Array(Math.max(width, height));
  const coeff = refGaussCoef(radius);
  refConvolveMono16(blured, out, tmpLine, coeff, width, height);
  refConvolveMono16(out, blured, tmpLine, coeff, height, width);

  const amountFp = ((amount / 100) * 0x1000 + 0.5) | 0;
  const thresholdFp = threshold << 8;

  for (let i = 0; i < size; i++) {
    let v1 = brightness[i];
    const diff = v1 - blured[i];
    if (Math.abs(diff) >= thresholdFp) {
      let v2 = v1 + ((amountFp * diff + 0x800) >> 12);
      v2 = v2 > 0xff00 ? 0xff00 : v2;
      v2 = v2 < 0x0000 ? 0x0000 : v2;
      v1 = v1 !== 0 ? v1 : 1;
      const vmul = ((v2 << 12) / v1) | 0;
      const iTimes4 = i * 4;
      img[iTimes4] = (img[iTimes4] * vmul + 0x800) >> 12;
      img[iTimes4 + 1] = (img[iTimes4 + 1] * vmul + 0x800) >> 12;
      img[iTimes4 + 2] = (img[iTimes4 + 2] * vmul + 0x800) >> 12;
    }
  }
}

function makeTestRgba(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      // Include pure black pixels to exercise the V=0 guard
      if ((x + y) % 19 === 0) {
        buf[i] = 0;
        buf[i + 1] = 0;
        buf[i + 2] = 0;
        buf[i + 3] = 255;
      } else {
        buf[i] = (x * 29 + y * 17 + 11) & 0xff;
        buf[i + 1] = (x * 13 + y * 37 + 73) & 0xff;
        buf[i + 2] = (x * 7 + y * 43 + 191) & 0xff;
        buf[i + 3] = (x * 5 + y * 3 + 200) & 0xff;
      }
    }
  }
  return buf;
}

describe('single-buffer in-place JS unsharp mask', () => {
  it('matches legacy glur@2.0.0 reference output across sizes, amounts, radii, and thresholds', () => {
    const dims: Array<[number, number]> = [
      [1, 1],
      [7, 5],
      [16, 16],
      [33, 25], // non-multiple of VERT_TILE_W (16)
      [64, 48],
    ];
    const params: Array<[number, number, number]> = [
      [80, 0.6, 0],
      [100, 0.5, 0],
      [50, 1.2, 4],
      [90, 2.0, 10],
      [80, 3.5, 0], // radius > 2.0 clamp
      [0, 0.6, 0], // disabled (amount === 0)
      [80, 0.4, 0], // disabled (radius < 0.5)
    ];

    for (const [w, h] of dims) {
      const base = makeTestRgba(w, h);
      for (const [amount, radius, threshold] of params) {
        const expected = new Uint8Array(base);
        const actual = new Uint8Array(base);
        referenceUnsharp(expected, w, h, amount, radius, threshold);
        unsharp(actual, w, h, amount, radius, threshold);
        expect(actual).toEqual(expected);
      }
    }
  });

  it('allocates at most one full-frame Uint16Array instead of three', () => {
    const w = 120;
    const h = 80;
    const img = makeTestRgba(w, h);

    const OriginalUint16Array = globalThis.Uint16Array;
    const uint16Lengths: number[] = [];
    const SpyUint16Array = vi.fn(function (this: unknown, ...args: unknown[]) {
      const arr = new (OriginalUint16Array as any)(...args);
      uint16Lengths.push(arr.length);
      return arr;
    }) as unknown as Uint16ArrayConstructor;
    Object.setPrototypeOf(SpyUint16Array, OriginalUint16Array);
    globalThis.Uint16Array = SpyUint16Array;

    try {
      unsharp(img, w, h, 80, 0.6, 0);
    } finally {
      globalThis.Uint16Array = OriginalUint16Array;
    }

    expect(uint16Lengths).toEqual([w * h]);
  });
});
