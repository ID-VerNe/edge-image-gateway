/**
 * Utilities: magic-byte detection, header/EXIF parsing, orientation transforms,
 * and dimension/fit math.
 *
 * Memory budget (workerd, 128MB): the hard cap is driven by decode-time
 * RGBA footprint = width × height × 4 bytes. 24MP → 96MB, which plus
 * the input buffer and bounded strip-tiled resize intermediates stays under
 * the 128MiB limit.
 */
import { ALLOWED_GRAVITIES } from './types';
import type { InputFormat, FitMode, DecodedImage, Gravity } from './types';

// 24MP total — fits 4K×6K camera output. Peak RGBA = 96MB.
export const MAX_INPUT_PIXELS = 24_000_000;
// Allow long-edge up to 8000 (covers 4000×6000 and 6000×4000).
export const MAX_DIM = 8000;

/**
 * Constant-time UTF-8 byte comparison for secrets such as API keys.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

/** Detect image format from magic bytes; returns null if unknown. */
export function detectFormat(bytes: Uint8Array): InputFormat | null {
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return 'png';
  // WebP: "RIFF" .... "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  )
    return 'webp';
  return null;
}

export interface PngHeaderInfo {
  width: number;
  height: number;
  colorType: number;
  opaque: boolean;
}

const MAX_PNG_PREFLIGHT_CHUNKS = 256;

/**
 * Read PNG dimensions, IHDR colorType, and pre-IDAT opacity from container headers
 * without decoding pixel data.
 *
 * Returns `opaque: true` only when IHDR `colorType` is 0 (grayscale) or 2 (RGB),
 * chunk framing before `IDAT` is valid, and no `tRNS` chunk precedes `IDAT`.
 * Truncated/malformed pre-IDAT chunks conservatively yield `opaque: false`.
 */
export function readPngHeader(bytes: Uint8Array): PngHeaderInfo | null {
  if (bytes.length < 24) return null;
  // 8-byte PNG signature
  if (
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }
  // IHDR chunk length (must be 13) and type ('IHDR')
  const ihdrLen = ((bytes[8] << 24) | (bytes[9] << 16) | (bytes[10] << 8) | bytes[11]) >>> 0;
  if (
    ihdrLen !== 13 ||
    bytes[12] !== 0x49 ||
    bytes[13] !== 0x48 ||
    bytes[14] !== 0x44 ||
    bytes[15] !== 0x52
  ) {
    return null;
  }
  const width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
  const height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
  if (width === 0 || height === 0) return null;

  const colorType = bytes.length > 25 ? bytes[25] : -1;
  let opaque = false;

  // Only grayscale (0) and truecolor RGB (2) can be opaque without alpha channels,
  // provided valid chunk framing reaches IDAT without a tRNS transparency chunk.
  if ((colorType === 0 || colorType === 2) && bytes.length >= 33) {
    let offset = 33; // 8-byte sig + 4 len + 4 'IHDR' + 13 payload + 4 CRC
    for (let chunks = 0; chunks < MAX_PNG_PREFLIGHT_CHUNKS; chunks++) {
      if (offset + 8 > bytes.length) break;
      const chunkLen =
        ((bytes[offset] << 24) |
          (bytes[offset + 1] << 16) |
          (bytes[offset + 2] << 8) |
          bytes[offset + 3]) >>>
        0;
      const t0 = bytes[offset + 4];
      const t1 = bytes[offset + 5];
      const t2 = bytes[offset + 6];
      const t3 = bytes[offset + 7];

      // 'tRNS' -> transparency present
      if (t0 === 0x74 && t1 === 0x52 && t2 === 0x4e && t3 === 0x53) {
        opaque = false;
        break;
      }
      // 'IDAT' -> reached image data with valid framing and no tRNS
      if (t0 === 0x49 && t1 === 0x44 && t2 === 0x41 && t3 === 0x54) {
        if (chunkLen <= 0x7fffffff && offset + 12 + chunkLen <= bytes.length) {
          opaque = true;
        }
        break;
      }
      // 'IEND' before any IDAT -> malformed / no pixel stream
      if (t0 === 0x49 && t1 === 0x45 && t2 === 0x4e && t3 === 0x44) {
        opaque = false;
        break;
      }

      if (chunkLen > 0x7fffffff || offset + 12 + chunkLen > bytes.length) {
        opaque = false;
        break;
      }
      offset += 12 + chunkLen;
    }
  }

  return { width, height, colorType, opaque };
}

/**
 * Read PNG dimensions from the 24-byte signature + IHDR header without decoding.
 * Returns null if truncated, missing the PNG signature/IHDR chunk, or zero-sized.
 */
export function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const header = readPngHeader(bytes);
  return header ? { width: header.width, height: header.height } : null;
}

export interface JpegHeaderInfo {
  dimensions: { width: number; height: number } | null;
  orientation: number;
}

/**
 * Single-pass JPEG header scanner that extracts both SOF dimensions and EXIF
 * Orientation (1–8) from APP1 segments before SOS (0xDA) or EOI (0xD9).
 * Stops early once both the first SOF marker and a valid EXIF orientation are found.
 */
export function readJpegHeader(bytes: Uint8Array): JpegHeaderInfo {
  const result: JpegHeaderInfo = { dimensions: null, orientation: 1 };
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return result;

  let foundSof = false;
  let foundOrientation = false;
  let offset = 2;

  while (offset < bytes.length) {
    // Markers must begin with 0xFF; skip any 0xFF fill bytes.
    if (bytes[offset] !== 0xff) return result;
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset++;
    }
    if (offset >= bytes.length) return result;

    const marker = bytes[offset++];

    // Standalone markers with no length field
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    // Byte-stuffed 0x00 outside entropy-coded data, EOI, or SOS: stop scanning
    if (marker === 0x00 || marker === 0xd9 || marker === 0xda) {
      return result;
    }

    // All remaining markers carry a 2-byte big-endian segment length (including the 2 length bytes)
    if (offset + 2 > bytes.length) return result;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) return result;

    if (!foundSof) {
      // SOF0..SOF15 (0xC0..0xCF), excluding DHT (0xC4), JPG (0xC8), DAC (0xCC)
      const isSof =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        foundSof = true;
        if (segLen >= 7 && offset + 7 <= bytes.length) {
          const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
          const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
          if (width > 0 && height > 0) {
            result.dimensions = { width, height };
          }
        }
        if (foundOrientation) return result;
      }
    }

    if (!foundOrientation && marker === 0xe1) {
      const orientation = parseExifOrientationFromApp1(bytes, offset + 2, segLen - 2);
      if (orientation !== null) {
        result.orientation = orientation;
        foundOrientation = true;
        if (foundSof) return result;
      }
    }

    offset += segLen;
  }

  return result;
}

/**
 * Read JPEG dimensions by scanning SOF0..SOF15 markers (excluding DHT 0xC4,
 * JPG 0xC8, and DAC 0xCC) and stopping at SOS (0xDA) or EOI (0xD9).
 * Returns null if the stream is truncated, malformed, or has no readable SOF.
 */
export function readJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  return readJpegHeader(bytes).dimensions;
}

/**
 * Parse EXIF Orientation (1–8) from a JPEG APP1 segment payload.
 * Supports both little-endian ("II") and big-endian ("MM") TIFF headers.
 * Returns null if the APP1 payload is not valid EXIF or has no Orientation tag.
 */
function parseExifOrientationFromApp1(
  bytes: Uint8Array,
  payloadStart: number,
  payloadLen: number,
): number | null {
  if (payloadLen < 14) return null;
  if (
    bytes[payloadStart] !== 0x45 ||
    bytes[payloadStart + 1] !== 0x78 ||
    bytes[payloadStart + 2] !== 0x69 ||
    bytes[payloadStart + 3] !== 0x66 ||
    bytes[payloadStart + 4] !== 0x00 ||
    bytes[payloadStart + 5] !== 0x00
  ) {
    return null;
  }

  const tiffStart = payloadStart + 6;
  const payloadEnd = payloadStart + payloadLen;

  let littleEndian: boolean;
  if (bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49) {
    littleEndian = true;
  } else if (bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d) {
    littleEndian = false;
  } else {
    return null;
  }

  const readU16 = (pos: number): number =>
    littleEndian ? bytes[pos] | (bytes[pos + 1] << 8) : (bytes[pos] << 8) | bytes[pos + 1];
  const readU32 = (pos: number): number =>
    littleEndian
      ? (bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16) | (bytes[pos + 3] << 24)) >>> 0
      : ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>>
        0;

  if (readU16(tiffStart + 2) !== 0x002a) return null;

  const ifd0Offset = readU32(tiffStart + 4);
  if (ifd0Offset < 8 || tiffStart + ifd0Offset + 2 > payloadEnd) return null;

  const ifd0Pos = tiffStart + ifd0Offset;
  const entryCount = readU16(ifd0Pos);

  for (let e = 0; e < entryCount; e++) {
    const entryPos = ifd0Pos + 2 + e * 12;
    if (entryPos + 12 > payloadEnd) break;
    if (readU16(entryPos) === 0x0112) {
      const type = readU16(entryPos + 2);
      const count = readU32(entryPos + 4);
      if (type !== 3 || count !== 1) return null;
      const value = readU16(entryPos + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }

  return null;
}

/**
 * Read JPEG EXIF Orientation (1–8) from APP1 segments before SOS/EOI.
 * Returns 1 (normal) if missing, malformed, or not a JPEG.
 */
export function readJpegOrientation(bytes: Uint8Array): number {
  return readJpegHeader(bytes).orientation;
}

function flipHorizontalInPlace(px: Uint32Array, width: number, height: number): void {
  const halfW = width >> 1;
  for (let y = 0; y < height; y++) {
    const rowStart = y * width;
    for (let x = 0; x < halfW; x++) {
      const a = rowStart + x;
      const b = rowStart + (width - 1 - x);
      const tmp = px[a];
      px[a] = px[b];
      px[b] = tmp;
    }
  }
}

function flipVerticalInPlace(px: Uint32Array, width: number, height: number): void {
  const halfH = height >> 1;
  for (let y = 0; y < halfH; y++) {
    const topStart = y * width;
    const botStart = (height - 1 - y) * width;
    for (let x = 0; x < width; x++) {
      const tmp = px[topStart + x];
      px[topStart + x] = px[botStart + x];
      px[botStart + x] = tmp;
    }
  }
}

function rotate180InPlace(px: Uint32Array, count: number): void {
  const half = count >> 1;
  for (let i = 0; i < half; i++) {
    const j = count - 1 - i;
    const tmp = px[i];
    px[i] = px[j];
    px[j] = tmp;
  }
}

/**
 * In-place matrix transpose of an RGBA frame stored in a Uint32Array (`W x H` -> `H x W`).
 * Uses 0 extra memory for square frames and a compact visited bitset (`ceil(W*H/8)` bytes,
 * i.e. 3MB at 24MP) for rectangular frames so 24MP rotations stay well under 128MiB.
 */
function transposeInPlace(px: Uint32Array, width: number, height: number): void {
  if (width === height) {
    for (let y = 0; y < height; y++) {
      for (let x = y + 1; x < width; x++) {
        const a = y * width + x;
        const b = x * width + y;
        const tmp = px[a];
        px[a] = px[b];
        px[b] = tmp;
      }
    }
    return;
  }

  const n = width * height;
  if (n <= 2) return;

  const visited = new Uint8Array((n + 7) >> 3);
  for (let start = 1; start < n - 1; start++) {
    if ((visited[start >> 3] & (1 << (start & 7))) !== 0) continue;

    let cur = start;
    let val = px[start];
    visited[start >> 3] |= 1 << (start & 7);

    let nxt = (cur % width) * height + ((cur / width) | 0);
    while (nxt !== start) {
      const tmp = px[nxt];
      px[nxt] = val;
      val = tmp;
      visited[nxt >> 3] |= 1 << (nxt & 7);
      cur = nxt;
      nxt = (cur % width) * height + ((cur / width) | 0);
    }
    px[start] = val;
  }
}

/**
 * Apply EXIF Orientation (1–8) to a decoded RGBA image, returning upright pixels
 * and upright dimensions (swapping width/height for orientations 5–8).
 *
 * Performs transforms in-place on `img.data` for orientations 2–8 to avoid
 * allocating a second 96MB RGBA buffer at 24MP. Orientation 1 is a zero-copy no-op.
 */
export function applyExifOrientation(img: DecodedImage, orientation: number): DecodedImage {
  if (orientation <= 1 || orientation > 8) {
    return img;
  }

  const { width, height } = img;
  const pixelCount = width * height;
  if (pixelCount === 0) return img;

  // Ensure 4-byte aligned Uint32Array view; copy only if caller passed an unaligned view.
  const alignedData = img.data.byteOffset % 4 === 0 ? img.data : new Uint8Array(img.data);
  const px = new Uint32Array(alignedData.buffer, alignedData.byteOffset, pixelCount);

  switch (orientation) {
    case 2:
      flipHorizontalInPlace(px, width, height);
      return { data: alignedData, width, height };
    case 3:
      rotate180InPlace(px, pixelCount);
      return { data: alignedData, width, height };
    case 4:
      flipVerticalInPlace(px, width, height);
      return { data: alignedData, width, height };
    case 5:
      // Transpose: (x, y) -> (y, x)
      transposeInPlace(px, width, height);
      return { data: alignedData, width: height, height: width };
    case 6:
      // Rotate 90° CW: (x, y) -> (H - 1 - y, x) = transpose then flipH
      transposeInPlace(px, width, height);
      flipHorizontalInPlace(px, height, width);
      return { data: alignedData, width: height, height: width };
    case 7:
      // Transverse: (x, y) -> (H - 1 - y, W - 1 - x) = transpose then rotate180
      transposeInPlace(px, width, height);
      rotate180InPlace(px, pixelCount);
      return { data: alignedData, width: height, height: width };
    case 8:
      // Rotate 270° CW (90° CCW): (x, y) -> (y, W - 1 - x) = transpose then flipV
      transposeInPlace(px, width, height);
      flipVerticalInPlace(px, height, width);
      return { data: alignedData, width: height, height: width };
    default:
      return img;
  }
}

/**
 * Map a crop rectangle defined in upright (post-EXIF-orientation) coordinates
 * back to raw sensor coordinates (`rawW x rawH`) for EXIF orientations 1–8.
 *
 * Allows cropping and downscaling in raw sensor space before running
 * `applyExifOrientation` on the much smaller output buffer.
 */
export function mapUprightCropToRaw(
  crop: CropRect,
  rawW: number,
  rawH: number,
  orientation: number,
): CropRect {
  const { x, y, w, h } = crop;
  switch (orientation) {
    case 2:
      return { x: rawW - x - w, y, w, h };
    case 3:
      return { x: rawW - x - w, y: rawH - y - h, w, h };
    case 4:
      return { x, y: rawH - y - h, w, h };
    case 5:
      return { x: y, y: x, w: h, h: w };
    case 6:
      return { x: y, y: rawH - x - w, w: h, h: w };
    case 7:
      return { x: rawW - y - h, y: rawH - x - w, w: h, h: w };
    case 8:
      return { x: rawW - y - h, y: x, w: h, h: w };
    default:
      return { x, y, w, h };
  }
}

export interface WebpHeaderInfo {
  width: number;
  height: number;
  animated: boolean;
  opaque: boolean;
}

/**
 * Read WebP canvas dimensions, animation flag, and opacity flag from the container
 * header without decoding.
 *
 * Needed because the libwebp decoder allocates the full RGBA frame before we
 * can call assertInputWithinBounds — a 54MP WebP (6000×9000) costs 206MB and
 * OOMs the 128MB isolate *during* decode. Parsing the header first lets us
 * reject oversized input with 413 before any allocation, skip full-frame alpha
 * scans on opaque WebP inputs, and safely passthrough animated or static no-op
 * WebP requests.
 *
 * Handles VP8X (extended/animated canvas; bit 1 `0x02` at byte 20 indicates animation,
 * bit 4 `0x10` indicates alpha), VP8 (lossy, always opaque), and VP8L (lossless,
 * bit 28 `alpha_is_used` at bytes 21..24).
 * Returns null if the header is malformed or the chunk type is unknown.
 */
export function readWebpHeader(bytes: Uint8Array): WebpHeaderInfo | null {
  if (bytes.length < 30) return null;
  const fourcc = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);

  if (fourcc === 'VP8X') {
    // byte 20 bit 1 (0x02) = Animation flag, bit 4 (0x10) = Alpha flag
    const animated = (bytes[20] & 0x02) !== 0;
    const hasAlphaFlag = (bytes[20] & 0x10) !== 0;
    // bytes 24..26 = canvasWidth-1 (24-bit LE), 27..29 = canvasHeight-1
    const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return { width: w, height: h, animated, opaque: !animated && !hasAlphaFlag };
  }

  if (fourcc === 'VP8 ') {
    // frame tag (3B) at 20..22, start code 9D 01 2A at 23..25
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    const width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
    const height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
    if (width === 0 || height === 0) return null;
    return { width, height, animated: false, opaque: true };
  }

  if (fourcc === 'VP8L') {
    if (bytes[20] !== 0x2f) return null;
    const bits = (bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)) >>> 0;
    const alphaIsUsed = (bits & (1 << 28)) !== 0;
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
      animated: false,
      opaque: !alphaIsUsed,
    };
  }

  return null;
}

export class ResizeValidationError extends Error {
  status: number;
  constructor(message: string, status = 422) {
    super(message);
    this.status = status;
    this.name = 'ResizeValidationError';
  }
}

export interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TargetSpec {
  w: number;
  h: number;
  crop: CropRect;
}

export interface ComputeTargetOptions {
  /** Allow upscaling beyond source dimensions. Default false. */
  enlarge?: boolean;
  /** Allow omitting both width and height (e.g. quality-only or lossless re-encode). Default false. */
  allowQualityOnly?: boolean;
  /** Crop gravity anchor for fit=cover. Default 'ce'. */
  gravity?: Gravity | string;
  /** Device pixel ratio multiplier (> 0). Default 1. */
  dpr?: number;
}

function normalizeAndValidateGravity(gravity: Gravity | string | undefined): Gravity {
  if (gravity === undefined) return 'ce';
  const normalized = typeof gravity === 'string' ? gravity.trim().toLowerCase() : String(gravity);
  if (!(ALLOWED_GRAVITIES as readonly string[]).includes(normalized)) {
    throw new ResizeValidationError(`unsupported gravity: ${gravity}`, 422);
  }
  return normalized as Gravity;
}

function validateDpr(dpr: number | undefined): number {
  if (dpr === undefined) return 1;
  if (!Number.isFinite(dpr) || dpr <= 0) {
    throw new ResizeValidationError('dpr must be > 0', 422);
  }
  return dpr;
}

function computeCropOffsetX(srcW: number, cropW: number, gravity: Gravity): number {
  const maxX = srcW - cropW;
  if (gravity === 'we' || gravity === 'nowe' || gravity === 'sowe') return 0;
  if (gravity === 'ea' || gravity === 'noea' || gravity === 'soea') return maxX;
  return Math.floor(maxX / 2);
}

function computeCropOffsetY(srcH: number, cropH: number, gravity: Gravity): number {
  const maxY = srcH - cropH;
  if (gravity === 'no' || gravity === 'noea' || gravity === 'nowe') return 0;
  if (gravity === 'so' || gravity === 'soea' || gravity === 'sowe') return maxY;
  return Math.floor(maxY / 2);
}

interface ValidatedTargetParams {
  enlarge: boolean;
  gravity: Gravity;
  dpr: number;
  hasW: boolean;
  hasH: boolean;
  scaledW: number | undefined;
  scaledH: number | undefined;
  qualityOnly: boolean;
}

/**
 * Shared target parameter validation helper used by both pre-decode
 * (`validateTargetParams`) and post-decode (`computeTarget`) paths so HTTP 422
 * validation rules and error precedence stay identical.
 */
function parseValidatedTargetParams(
  targetW: number | undefined,
  targetH: number | undefined,
  fit: FitMode,
  options?: ComputeTargetOptions,
  sourceDims?: { srcW: number; srcH: number },
): ValidatedTargetParams {
  const enlarge = options?.enlarge === true;
  const allowQualityOnly = options?.allowQualityOnly === true;
  const gravity = normalizeAndValidateGravity(options?.gravity);
  const dpr = validateDpr(options?.dpr);

  if (sourceDims && (sourceDims.srcW <= 0 || sourceDims.srcH <= 0)) {
    throw new ResizeValidationError('invalid source dimensions', 422);
  }

  const hasW = targetW !== undefined;
  const hasH = targetH !== undefined;

  if (!hasW && !hasH) {
    if (allowQualityOnly) {
      return {
        enlarge,
        gravity,
        dpr,
        hasW: false,
        hasH: false,
        scaledW: undefined,
        scaledH: undefined,
        qualityOnly: true,
      };
    }
    throw new ResizeValidationError('width or height required', 422);
  }

  if (
    (hasW && (!Number.isFinite(targetW) || targetW <= 0)) ||
    (hasH && (!Number.isFinite(targetH) || targetH <= 0))
  ) {
    throw new ResizeValidationError('target dimensions must be >= 1', 422);
  }

  if (fit !== 'cover' && fit !== 'contain' && fit !== 'inside' && fit !== 'fill') {
    throw new ResizeValidationError(`unsupported fit: ${fit}`, 422);
  }

  const scaledW = hasW ? targetW! * dpr : undefined;
  const scaledH = hasH ? targetH! * dpr : undefined;

  return {
    enlarge,
    gravity,
    dpr,
    hasW,
    hasH,
    scaledW,
    scaledH,
    qualityOnly: false,
  };
}

/**
 * Validate source-independent transform parameters before decoding so invalid
 * requests fail with HTTP 422 even when header dimensions are unavailable.
 */
export function validateTargetParams(
  targetW: number | undefined,
  targetH: number | undefined,
  fit: FitMode,
  options?: ComputeTargetOptions,
): void {
  const parsed = parseValidatedTargetParams(targetW, targetH, fit, options);
  if (parsed.qualityOnly) return;

  if (
    parsed.enlarge &&
    ((parsed.hasW && Math.round(parsed.scaledW!) > MAX_DIM) ||
      (parsed.hasH && Math.round(parsed.scaledH!) > MAX_DIM))
  ) {
    throw new ResizeValidationError(`target exceeds ${MAX_DIM}px`, 422);
  }
}

/**
 * Compute target dimensions and gravity-anchored source crop honoring fit mode,
 * DPR scaling, aspect ratio, and default no-upscaling.
 * Returns integer dims >= 1 and crop rectangle within source bounds.
 */
export function computeTarget(
  srcW: number,
  srcH: number,
  targetW: number | undefined,
  targetH: number | undefined,
  fit: FitMode,
  options?: ComputeTargetOptions,
): TargetSpec {
  const { enlarge, gravity, hasW, hasH, scaledW, scaledH, qualityOnly } =
    parseValidatedTargetParams(targetW, targetH, fit, options, { srcW, srcH });

  if (qualityOnly) {
    return { w: srcW, h: srcH, crop: { x: 0, y: 0, w: srcW, h: srcH } };
  }

  const aspect = srcW / srcH;
  let w = 0;
  let h = 0;
  let crop: CropRect = { x: 0, y: 0, w: srcW, h: srcH };

  if (!hasW || !hasH) {
    // Single-dimension request: aspect-preserving scaling without cropping.
    if (hasW) {
      const scale = scaledW! / srcW;
      if (!enlarge && scale >= 1) {
        w = srcW;
        h = srcH;
      } else {
        w = Math.max(1, Math.round(scaledW!));
        h = Math.max(1, Math.round(w / aspect));
      }
    } else {
      const scale = scaledH! / srcH;
      if (!enlarge && scale >= 1) {
        w = srcW;
        h = srcH;
      } else {
        h = Math.max(1, Math.round(scaledH!));
        w = Math.max(1, Math.round(h * aspect));
      }
    }
  } else {
    const reqW = scaledW!;
    const reqH = scaledH!;

    switch (fit) {
      case 'cover': {
        if (!enlarge && (reqW > srcW || reqH > srcH)) {
          // Scale target box down proportionally to fit within source while preserving requested aspect ratio.
          const boxScale = Math.min(srcW / reqW, srcH / reqH);
          w = Math.min(srcW, Math.max(1, Math.round(reqW * boxScale)));
          h = Math.min(srcH, Math.max(1, Math.round(reqH * boxScale)));
        } else {
          w = Math.max(1, Math.round(reqW));
          h = Math.max(1, Math.round(reqH));
        }

        const targetAspect = w / h;
        if (aspect > targetAspect) {
          // Source is wider than target aspect: crop horizontally using directional gravity.
          const cropH = srcH;
          const cropW = Math.max(1, Math.min(srcW, Math.round(srcH * targetAspect)));
          const cropX = computeCropOffsetX(srcW, cropW, gravity);
          crop = { x: cropX, y: 0, w: cropW, h: cropH };
        } else if (aspect < targetAspect) {
          // Source is taller than target aspect: crop vertically using directional gravity.
          const cropW = srcW;
          const cropH = Math.max(1, Math.min(srcH, Math.round(srcW / targetAspect)));
          const cropY = computeCropOffsetY(srcH, cropH, gravity);
          crop = { x: 0, y: cropY, w: cropW, h: cropH };
        }
        break;
      }
      case 'contain':
      case 'inside': {
        const scale = Math.min(reqW / srcW, reqH / srcH);
        if (!enlarge && scale >= 1) {
          w = srcW;
          h = srcH;
        } else {
          w = Math.max(1, Math.round(srcW * scale));
          h = Math.max(1, Math.round(srcH * scale));
        }
        break;
      }
      case 'fill': {
        w = Math.max(1, Math.round(reqW));
        h = Math.max(1, Math.round(reqH));
        if (!enlarge) {
          w = Math.min(srcW, w);
          h = Math.min(srcH, h);
        }
        break;
      }
    }
  }

  if (w < 1 || h < 1) throw new ResizeValidationError('target dimensions must be >= 1', 422);
  if (w > MAX_DIM || h > MAX_DIM)
    throw new ResizeValidationError(`target exceeds ${MAX_DIM}px`, 422);
  return { w, h, crop };
}

/**
 * Extract a rectangular RGBA region from a decoded frame.
 * Returns the original buffer zero-copy when the crop equals the full frame,
 * returns a zero-copy `subarray` view for contiguous vertical-only crops
 * (`crop.x === 0 && crop.w === srcW`), and allocates a packed copy only for
 * horizontal crops.
 */
export function cropRgba(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  crop: CropRect,
): DecodedImage {
  if (crop.x === 0 && crop.y === 0 && crop.w === srcW && crop.h === srcH) {
    return { data: src, width: srcW, height: srcH };
  }
  const srcStride = srcW * 4;
  if (crop.x === 0 && crop.w === srcW) {
    const start = crop.y * srcStride;
    const end = (crop.y + crop.h) * srcStride;
    return { data: src.subarray(start, end), width: crop.w, height: crop.h };
  }
  const out = new Uint8Array(crop.w * crop.h * 4);
  const rowBytes = crop.w * 4;
  const xOffset = crop.x * 4;
  for (let y = 0; y < crop.h; y++) {
    const srcStart = (crop.y + y) * srcStride + xOffset;
    out.set(src.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
  }
  return { data: out, width: crop.w, height: crop.h };
}

export function assertInputWithinBounds(
  width: number,
  height: number,
  maxPixels: number = MAX_INPUT_PIXELS,
): void {
  if (width > MAX_DIM || height > MAX_DIM || width * height > maxPixels) {
    throw new ResizeValidationError(
      `input image too large: ${width}x${height} (max ${MAX_DIM}px / ${maxPixels}px)`,
      413,
    );
  }
}

/** Normalize an incoming payload to a Uint8Array view (no copy if already Uint8Array). */
export function toBytes(input: ArrayBuffer | Uint8Array | ArrayBufferView): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  // ArrayBufferView
  const view = input as ArrayBufferView;
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}
