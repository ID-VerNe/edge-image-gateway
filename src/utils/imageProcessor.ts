/**
 * Lightweight image metadata stripping for Cloudflare Workers.
 * Optimized for performance and memory usage.
 * Supports JPEG and PNG.
 */

export interface StripMetadataOptions {
  /** Preserve ICC color profiles (JPEG APP2 ICC_PROFILE / APP14 Adobe, PNG iCCP). Defaults to true. */
  preserveColorProfile?: boolean;
}

// 12-byte JPEG APP2 ICC profile signature: "ICC_PROFILE\0"
const JPEG_ICC_SIGNATURE = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00];
// 5-byte JPEG APP14 Adobe marker signature: "Adobe"
const JPEG_ADOBE_SIGNATURE = [0x41, 0x64, 0x6f, 0x62, 0x65];

function hasPrefixAt(data: Uint8Array, start: number, available: number, sig: number[]): boolean {
  if (available < sig.length || start + sig.length > data.length) return false;
  for (let idx = 0; idx < sig.length; idx++) {
    if (data[start + idx] !== sig[idx]) return false;
  }
  return true;
}

// @lat: [[imageProcessor]]
export async function stripMetadata(
  buffer: ArrayBuffer,
  mimeType: string,
  options?: StripMetadataOptions,
): Promise<ArrayBuffer> {
  const uint8 = new Uint8Array(buffer);
  const preserveColorProfile = options?.preserveColorProfile !== false;

  try {
    if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') {
      return stripJpegMetadata(uint8, preserveColorProfile);
    } else if (mimeType === 'image/png') {
      return stripPngMetadata(uint8, preserveColorProfile);
    }
  } catch (e) {
    console.error('Metadata stripping failed, returning original buffer:', e);
  }

  return buffer;
}

/**
 * Parse EXIF Orientation tag (0x0112, values 1–8) from a JPEG APP1 segment payload.
 * Supports both little-endian ("II") and big-endian ("MM") TIFF headers and fails
 * safely (returns null) on malformed or non-EXIF APP1 payloads (e.g. XMP).
 */
function parseExifOrientationFromApp1(
  data: Uint8Array,
  payloadStart: number,
  payloadLen: number,
): number | null {
  // Minimum: 6-byte "Exif\0\0" + 8-byte TIFF header
  if (payloadLen < 14) return null;
  if (
    data[payloadStart] !== 0x45 || // 'E'
    data[payloadStart + 1] !== 0x78 || // 'x'
    data[payloadStart + 2] !== 0x69 || // 'i'
    data[payloadStart + 3] !== 0x66 || // 'f'
    data[payloadStart + 4] !== 0x00 ||
    data[payloadStart + 5] !== 0x00
  ) {
    return null;
  }

  const tiffStart = payloadStart + 6;
  const payloadEnd = payloadStart + payloadLen;

  let littleEndian: boolean;
  if (data[tiffStart] === 0x49 && data[tiffStart + 1] === 0x49) {
    littleEndian = true; // "II"
  } else if (data[tiffStart] === 0x4d && data[tiffStart + 1] === 0x4d) {
    littleEndian = false; // "MM"
  } else {
    return null;
  }

  const readU16 = (pos: number): number =>
    littleEndian ? data[pos] | (data[pos + 1] << 8) : (data[pos] << 8) | data[pos + 1];
  const readU32 = (pos: number): number =>
    littleEndian
      ? (data[pos] | (data[pos + 1] << 8) | (data[pos + 2] << 16) | (data[pos + 3] << 24)) >>> 0
      : ((data[pos] << 24) | (data[pos + 1] << 16) | (data[pos + 2] << 8) | data[pos + 3]) >>> 0;

  if (readU16(tiffStart + 2) !== 0x002a) return null;

  const ifd0Offset = readU32(tiffStart + 4);
  if (ifd0Offset < 8 || tiffStart + ifd0Offset + 2 > payloadEnd) return null;

  const ifd0Pos = tiffStart + ifd0Offset;
  const entryCount = readU16(ifd0Pos);

  for (let e = 0; e < entryCount; e++) {
    const entryPos = ifd0Pos + 2 + e * 12;
    if (entryPos + 12 > payloadEnd) break;
    const tag = readU16(entryPos);
    if (tag === 0x0112) {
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
 * Scan JPEG markers before SOS/EOI to extract the EXIF Orientation value (1–8).
 * Returns null if no valid EXIF Orientation tag is present.
 */
function readJpegExifOrientation(data: Uint8Array): number | null {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null;

  let i = 2;
  while (i < data.length) {
    if (data[i] !== 0xff) return null;
    while (i < data.length && data[i] === 0xff) i++;
    if (i >= data.length) return null;

    const marker = data[i++];
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (marker === 0x00 || marker === 0xd9 || marker === 0xda) break;

    if (i + 2 > data.length) break;
    const segLen = (data[i] << 8) | data[i + 1];
    if (segLen < 2 || i + segLen > data.length) break;

    if (marker === 0xe1) {
      const orientation = parseExifOrientationFromApp1(data, i + 2, segLen - 2);
      if (orientation !== null) return orientation;
    }

    i += segLen;
  }

  return null;
}

/**
 * Build a synthesized minimal 36-byte JPEG APP1 EXIF segment containing ONLY
 * the Orientation tag (0x0112) in big-endian TIFF format — zero GPS, camera,
 * timestamp, thumbnail, XMP, or IPTC data.
 */
function buildMinimalExifOrientationSegment(orientation: number): Uint8Array {
  return new Uint8Array([
    0xff,
    0xe1, // APP1 marker
    0x00,
    0x22, // segment length = 34 bytes (2 length + 6 Exif\0\0 + 8 TIFF + 2 count + 12 entry + 4 nextIFD)
    0x45,
    0x78,
    0x69,
    0x66,
    0x00,
    0x00, // "Exif\0\0"
    0x4d,
    0x4d, // Big-endian ("MM")
    0x00,
    0x2a, // TIFF magic (42)
    0x00,
    0x00,
    0x00,
    0x08, // IFD0 offset (8)
    0x00,
    0x01, // 1 IFD0 entry
    0x01,
    0x12, // Tag: Orientation (0x0112)
    0x00,
    0x03, // Type: SHORT (3)
    0x00,
    0x00,
    0x00,
    0x01, // Count: 1
    0x00,
    orientation & 0xff,
    0x00,
    0x00, // Value: orientation (left-aligned uint16)
    0x00,
    0x00,
    0x00,
    0x00, // Next IFD offset: 0
  ]);
}

/**
 * Strips APP1–APP15 metadata segments from JPEG using Uint8Array views.
 * For EXIF orientations 2–8, preserves ONLY a synthesized minimal APP1
 * Orientation tag so portrait/rotated JPEGs still display upright without
 * leaking privacy-sensitive metadata or re-encoding pixels.
 */
function stripJpegMetadata(data: Uint8Array, preserveColorProfile: boolean): ArrayBuffer {
  // JPEG must start with FF D8
  if (data.length < 2 || data[0] !== 0xff || data[1] !== 0xd8) {
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  }

  const orientation = readJpegExifOrientation(data);
  const minimalApp1 =
    orientation !== null && orientation >= 2 && orientation <= 8
      ? buildMinimalExifOrientationSegment(orientation)
      : null;

  // Pre-allocate buffer (original size + optional 36-byte minimal APP1)
  const result = new Uint8Array(data.length + (minimalApp1 ? minimalApp1.length : 0));
  result[0] = 0xff;
  result[1] = 0xd8;
  let offset = 2;
  let i = 2;
  let orientationInserted = minimalApp1 === null;

  const insertMinimalApp1IfPending = () => {
    if (!orientationInserted && minimalApp1) {
      result.set(minimalApp1, offset);
      offset += minimalApp1.length;
      orientationInserted = true;
    }
  };

  while (i < data.length) {
    if (data[i] !== 0xff) {
      i++;
      continue;
    }

    // Collapse any 0xFF fill bytes preceding a marker
    let markerPos = i + 1;
    while (markerPos < data.length && data[markerPos] === 0xff) {
      markerPos++;
    }
    if (markerPos >= data.length) break;

    const marker = data[markerPos];
    if (marker === 0xd9) {
      // End of image
      insertMinimalApp1IfPending();
      result[offset++] = 0xff;
      result[offset++] = 0xd9;
      break;
    }

    // Standalone markers with no length field (TEM 0x01, RST0..RST7 0xD0..0xD7, SOI 0xD8)
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      insertMinimalApp1IfPending();
      result[offset++] = 0xff;
      result[offset++] = marker;
      i = markerPos + 1;
      continue;
    }

    // Segment length is next 2 bytes after marker
    const lenPos = markerPos + 1;
    if (lenPos + 2 > data.length) break;
    const length = (data[lenPos] << 8) | data[lenPos + 1];
    if (length < 2) break;

    // Check if it's an APP metadata segment (E1-EF). We keep E0 (JFIF),
    // and when preserveColorProfile is enabled we also keep APP2 (ICC_PROFILE\0) and APP14 (Adobe).
    const payloadStart = lenPos + 2;
    const payloadLen = length - 2;
    const isPreservedColorSegment =
      preserveColorProfile &&
      ((marker === 0xe2 && hasPrefixAt(data, payloadStart, payloadLen, JPEG_ICC_SIGNATURE)) ||
        (marker === 0xee && hasPrefixAt(data, payloadStart, payloadLen, JPEG_ADOBE_SIGNATURE)));
    const isMetadataSegment = marker >= 0xe1 && marker <= 0xef && !isPreservedColorSegment;

    if (!isMetadataSegment) {
      // Keep APP0 (JFIF) right after SOI; insert minimal APP1 right before the first non-APP0 segment
      if (marker !== 0xe0) {
        insertMinimalApp1IfPending();
      }
      const segmentEnd = lenPos + length;
      if (segmentEnd <= data.length) {
        result[offset++] = 0xff;
        result[offset++] = marker;
        result.set(data.subarray(lenPos, segmentEnd), offset);
        offset += length;
      }
    }

    i = lenPos + length;

    // SOS (Start of Scan) - image data starts after this, no more segments to parse
    if (marker === 0xda) {
      const remaining = data.length - i;
      if (remaining > 0) {
        result.set(data.subarray(i), offset);
        offset += remaining;
      }
      break;
    }
  }

  return result.buffer.slice(0, offset);
}

/**
 * Strips ancillary chunks (tEXt, zTXt, iTXt, pHYs) from PNG.
 */
function stripPngMetadata(data: Uint8Array, preserveColorProfile: boolean): ArrayBuffer {
  // PNG Signature: 89 50 4E 47 0D 0A 1A 0A
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (let i = 0; i < 8; i++) {
    if (data[i] !== signature[i]) return data.buffer as ArrayBuffer;
  }

  const result = new Uint8Array(data.length);
  result.set(signature, 0);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const chunksToStrip = new Set(
    preserveColorProfile
      ? ['tEXt', 'zTXt', 'iTXt', 'pHYs', 'tIME', 'eXIf']
      : ['tEXt', 'zTXt', 'iTXt', 'pHYs', 'tIME', 'iCCP', 'eXIf'],
  );
  let offset = 8;
  let i = 8;

  while (i < data.length) {
    if (i + 12 > data.length) break;
    const length = view.getUint32(i, false);

    // PNG spec limits chunk data length to 2^31 - 1; also guard against truncated/overflowing chunks
    if (length > 0x7fffffff || length > data.length - i - 12) break;

    // Get chunk type
    const type = String.fromCharCode(data[i + 4], data[i + 5], data[i + 6], data[i + 7]);

    // Ancillary chunks start with lowercase first letter.
    const isMetadataChunk = chunksToStrip.has(type);

    const chunkTotalLength = length + 12;
    if (chunkTotalLength < 12 || i + chunkTotalLength > data.length) break;

    if (!isMetadataChunk) {
      result.set(data.subarray(i, i + chunkTotalLength), offset);
      offset += chunkTotalLength;
    }

    i += chunkTotalLength;
    if (type === 'IEND') break;
  }

  return result.buffer.slice(0, offset);
}
