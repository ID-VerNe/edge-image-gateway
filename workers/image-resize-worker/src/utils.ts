/**
 * Utilities: magic-byte detection + dimension/fit math.
 *
 * Memory budget (workerd, 128MB): the hard cap is driven by decode-time
 * RGBA footprint = width × height × 4 bytes. 24MP → 96MB, which plus
 * the input buffer and resize intermediates sits ~120MB — already
 * uncomfortably close to the limit. Going higher (40MP+ = 160MB+)
 * will OOM at decode, so the cap is physics-bounded, not arbitrary.
 */
import type { InputFormat, FitMode, DecodedImage } from './types';

// 24MP total — fits 4K×6K camera output. Peak RGBA = 96MB.
// DO NOT raise total above ~26MP without tiling or a WASM decoder.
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

/**
 * Read PNG dimensions from the 24-byte signature + IHDR header without decoding.
 * Returns null if truncated, missing the PNG signature/IHDR chunk, or zero-sized.
 */
export function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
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
  return { width, height };
}

/**
 * Read JPEG dimensions by scanning SOF0..SOF15 markers (excluding DHT 0xC4,
 * JPG 0xC8, and DAC 0xCC) and stopping at SOS (0xDA) or EOI (0xD9).
 * Returns null if the stream is truncated, malformed, or has no readable SOF.
 */
export function readJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  let offset = 2;
  while (offset < bytes.length) {
    // Markers must begin with 0xFF; skip any 0xFF fill bytes.
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.length && bytes[offset] === 0xff) {
      offset++;
    }
    if (offset >= bytes.length) return null;

    const marker = bytes[offset++];

    // Standalone markers with no length field
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    // Byte-stuffed 0x00 outside entropy-coded data, EOI, or SOS: stop scanning
    if (marker === 0x00 || marker === 0xd9 || marker === 0xda) {
      return null;
    }

    // All remaining markers carry a 2-byte big-endian segment length (including the 2 length bytes)
    if (offset + 2 > bytes.length) return null;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) return null;

    // SOF0..SOF15 (0xC0..0xCF), excluding DHT (0xC4), JPG (0xC8), DAC (0xCC)
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

    if (isSof) {
      if (segLen < 7 || offset + 7 > bytes.length) return null;
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      if (width === 0 || height === 0) return null;
      return { width, height };
    }

    offset += segLen;
  }

  return null;
}

/**
 * Read WebP canvas dimensions from the container header without decoding.
 *
 * Needed because the libwebp decoder allocates the full RGBA frame before we
 * can call assertInputWithinBounds — a 54MP WebP (6000×9000) costs 206MB and
 * OOMs the 128MB isolate *during* decode. Parsing the header first lets us
 * reject oversized input with 413 before any allocation.
 *
 * Handles VP8X (extended/animated canvas), VP8 (lossy), VP8L (lossless).
 * Returns null if the header is malformed or the chunk type is unknown.
 */
export function readWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  const fourcc = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);

  if (fourcc === 'VP8X') {
    // bytes 24..26 = canvasWidth-1 (24-bit LE), 27..29 = canvasHeight-1
    const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return { width: w, height: h };
  }

  if (fourcc === 'VP8 ') {
    // frame tag (3B) at 20..22, start code 9D 01 2A at 23..25
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return {
      width: (bytes[26] | (bytes[27] << 8)) & 0x3fff,
      height: (bytes[28] | (bytes[29] << 8)) & 0x3fff,
    };
  }

  if (fourcc === 'VP8L') {
    if (bytes[20] !== 0x2f) return null;
    const bits = (bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)) >>> 0;
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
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
}

/**
 * Compute target dimensions and centered source crop honoring fit mode,
 * aspect ratio, and default no-upscaling.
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
  const enlarge = options?.enlarge === true;
  const allowQualityOnly = options?.allowQualityOnly === true;

  if (srcW <= 0 || srcH <= 0) {
    throw new ResizeValidationError('invalid source dimensions', 422);
  }

  const hasW = targetW !== undefined;
  const hasH = targetH !== undefined;

  if (!hasW && !hasH) {
    if (allowQualityOnly) {
      return { w: srcW, h: srcH, crop: { x: 0, y: 0, w: srcW, h: srcH } };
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

  const aspect = srcW / srcH;
  let w = 0;
  let h = 0;
  let crop: CropRect = { x: 0, y: 0, w: srcW, h: srcH };

  if (!hasW || !hasH) {
    // Single-dimension request: aspect-preserving scaling without cropping.
    if (hasW) {
      const scale = targetW! / srcW;
      if (!enlarge && scale >= 1) {
        w = srcW;
        h = srcH;
      } else {
        w = Math.max(1, Math.round(targetW!));
        h = Math.max(1, Math.round(w / aspect));
      }
    } else {
      const scale = targetH! / srcH;
      if (!enlarge && scale >= 1) {
        w = srcW;
        h = srcH;
      } else {
        h = Math.max(1, Math.round(targetH!));
        w = Math.max(1, Math.round(h * aspect));
      }
    }
  } else {
    const reqW = targetW!;
    const reqH = targetH!;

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
          // Source is wider than target aspect: crop horizontally from center.
          const cropH = srcH;
          const cropW = Math.max(1, Math.min(srcW, Math.round(srcH * targetAspect)));
          const cropX = Math.floor((srcW - cropW) / 2);
          crop = { x: cropX, y: 0, w: cropW, h: cropH };
        } else if (aspect < targetAspect) {
          // Source is taller than target aspect: crop vertically from center.
          const cropW = srcW;
          const cropH = Math.max(1, Math.min(srcH, Math.round(srcW / targetAspect)));
          const cropY = Math.floor((srcH - cropH) / 2);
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
 * Extract a rectangular RGBA region from a decoded frame before resizing.
 * Returns the original buffer zero-copy when the crop equals the full frame.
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
  const out = new Uint8Array(crop.w * crop.h * 4);
  const srcStride = srcW * 4;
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
