/**
 * Unsharp mask (HSV V-channel) with single-buffer in-place IIR Gaussian blur.
 *
 * Extracted and optimized from pica (nodeca/pica) `src/mm_unsharp_mask/unsharp_mask.ts`
 * and Intel's IIR Gaussian blur formulation (matching `glur@2.0.0` `gaussCoef` and
 * `blurMono16` semantics). License: MIT.
 *
 * Memory profile: allocates only ONE full-frame `Uint16Array` (`width * height * 2`
 * bytes, ~15.24 MiB at 7.99MP) plus small bounded `Float32Array` line/strip scratch
 * buffers instead of three full-frame 16-bit buffers (~45.72 MiB). Original HSV
 * V-channel brightness is recomputed directly from the unmodified RGBA pixels during
 * the final sharpening pass.
 */

type SrcBuffer = Uint8Array | Uint8ClampedArray;

/** Number of columns processed per cache-friendly vertical IIR pass block. */
const VERT_TILE_W = 16;

function gaussCoef(sigma: number): Float32Array {
  if (sigma < 0.5) {
    sigma = 0.5;
  }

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

/**
 * Separable IIR Gaussian blur executed in-place on a single `Uint16Array`.
 *
 * Horizontal pass runs row-by-row with a `Float32Array(width)` line scratch.
 * Vertical pass runs in `VERT_TILE_W`-wide column blocks with a
 * `Float32Array(height * VERT_TILE_W)` strip scratch so memory accesses stay
 * sequential along rows without allocating a full-frame transpose buffer.
 */
function blurMono16InPlace(buf: Uint16Array, width: number, height: number, radius: number): void {
  if (!radius || width <= 0 || height <= 0) return;

  const coeff = gaussCoef(radius);
  const a0 = coeff[0];
  const a1 = coeff[1];
  const a2 = coeff[2];
  const a3 = coeff[3];
  const b1 = coeff[4];
  const b2 = coeff[5];
  const leftCorner = coeff[6];
  const rightCorner = coeff[7];

  // 1. Horizontal pass (in-place per row)
  const hLine = new Float32Array(width);
  for (let y = 0; y < height; y++) {
    const rowStart = y * width;

    // Left to right
    let prevSrc = buf[rowStart];
    let prevPrevOut = prevSrc * leftCorner;
    let prevOut = prevPrevOut;

    for (let x = 0; x < width; x++) {
      const currSrc = buf[rowStart + x];
      const currOut = currSrc * a0 + prevSrc * a1 + prevOut * b1 + prevPrevOut * b2;
      prevPrevOut = prevOut;
      prevOut = currOut;
      prevSrc = currSrc;
      hLine[x] = prevOut;
    }

    // Right to left (reads buf[idx] before overwriting it in-place)
    prevSrc = buf[rowStart + width - 1];
    prevPrevOut = prevSrc * rightCorner;
    prevOut = prevPrevOut;
    let currSrc = prevSrc;

    for (let x = width - 1; x >= 0; x--) {
      const idx = rowStart + x;
      const currOut = currSrc * a2 + prevSrc * a3 + prevOut * b1 + prevPrevOut * b2;
      prevPrevOut = prevOut;
      prevOut = currOut;
      prevSrc = currSrc;
      currSrc = buf[idx];
      buf[idx] = hLine[x] + prevOut;
    }
  }

  // 2. Vertical pass (in-place in cache-friendly column blocks)
  const tileW = Math.min(VERT_TILE_W, width);
  const vTile = new Float32Array(height * tileW);
  const prevSrcArr = new Float64Array(tileW);
  const currSrcArr = new Float64Array(tileW);
  const prevOutArr = new Float64Array(tileW);
  const prevPrevOutArr = new Float64Array(tileW);

  for (let x0 = 0; x0 < width; x0 += VERT_TILE_W) {
    const bw = Math.min(VERT_TILE_W, width - x0);

    // Top to bottom init
    for (let k = 0; k < bw; k++) {
      const p = buf[x0 + k];
      prevSrcArr[k] = p;
      const corner = p * leftCorner;
      prevOutArr[k] = corner;
      prevPrevOutArr[k] = corner;
    }

    for (let y = 0; y < height; y++) {
      const rowBase = y * width + x0;
      const tileBase = y * bw;
      for (let k = 0; k < bw; k++) {
        const curr = buf[rowBase + k];
        const out = curr * a0 + prevSrcArr[k] * a1 + prevOutArr[k] * b1 + prevPrevOutArr[k] * b2;
        prevPrevOutArr[k] = prevOutArr[k];
        prevOutArr[k] = out;
        prevSrcArr[k] = curr;
        vTile[tileBase + k] = out;
      }
    }

    // Bottom to top init
    const lastRowBase = (height - 1) * width + x0;
    for (let k = 0; k < bw; k++) {
      const p = buf[lastRowBase + k];
      prevSrcArr[k] = p;
      currSrcArr[k] = p;
      const corner = p * rightCorner;
      prevOutArr[k] = corner;
      prevPrevOutArr[k] = corner;
    }

    for (let y = height - 1; y >= 0; y--) {
      const rowBase = y * width + x0;
      const tileBase = y * bw;
      for (let k = 0; k < bw; k++) {
        const idx = rowBase + k;
        const curr = currSrcArr[k];
        const out = curr * a2 + prevSrcArr[k] * a3 + prevOutArr[k] * b1 + prevPrevOutArr[k] * b2;
        prevPrevOutArr[k] = prevOutArr[k];
        prevOutArr[k] = out;
        prevSrcArr[k] = curr;
        currSrcArr[k] = buf[idx];
        buf[idx] = vTile[tileBase + k] + out;
      }
    }
  }
}

export function unsharp(
  img: SrcBuffer,
  width: number,
  height: number,
  amount: number,
  radius: number,
  threshold: number,
): void {
  if (amount === 0 || radius < 0.5) return;
  if (radius > 2.0) radius = 2.0;

  const size = width * height;
  if (size <= 0) return;

  // Single full-frame 16-bit buffer: initially populated with HSV V-channel,
  // then blurred in-place.
  const blurred = new Uint16Array(size);
  for (let i = 0, p = 0; i < size; i++, p += 4) {
    const r = img[p];
    const g = img[p + 1];
    const b = img[p + 2];
    const max = r >= g && r >= b ? r : g >= b && g >= r ? g : b;
    blurred[i] = max << 8;
  }

  blurMono16InPlace(blurred, width, height, radius);

  const amountFp = ((amount / 100) * 0x1000 + 0.5) | 0;
  const thresholdFp = threshold << 8;

  for (let i = 0, p = 0; i < size; i++, p += 4) {
    const r = img[p];
    const g = img[p + 1];
    const b = img[p + 2];
    const max = r >= g && r >= b ? r : g >= b && g >= r ? g : b;
    let v1 = max << 8;
    const diff = v1 - blurred[i];

    if (Math.abs(diff) >= thresholdFp) {
      let v2 = v1 + ((amountFp * diff + 0x800) >> 12);
      if (v2 > 0xff00) v2 = 0xff00;
      if (v2 < 0x0000) v2 = 0x0000;

      // V=0 ⇒ rgb(0,0,0); unsharp can't lift it (diff inflates), guard div-by-0.
      if (v1 === 0) v1 = 1;
      const vmul = ((v2 << 12) / v1) | 0;

      img[p] = (r * vmul + 0x800) >> 12; // R
      img[p + 1] = (g * vmul + 0x800) >> 12; // G
      img[p + 2] = (b * vmul + 0x800) >> 12; // B
    }
  }
}
