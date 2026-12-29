/**
 * Lightweight image metadata stripping for Cloudflare Workers.
 * Optimized for performance and memory usage.
 * Supports JPEG and PNG.
 */

// @lat: [[imageProcessor]]
export async function stripMetadata(buffer: ArrayBuffer, mimeType: string): Promise<ArrayBuffer> {
  const uint8 = new Uint8Array(buffer);

  try {
    if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') {
      return stripJpegMetadata(uint8);
    } else if (mimeType === 'image/png') {
      return stripPngMetadata(uint8);
    }
  } catch (e) {
    console.error('Metadata stripping failed, returning original buffer:', e);
  }

  return buffer;
}

/**
 * Strips APPn segments (like EXIF) from JPEG using Uint8Array views.
 */
function stripJpegMetadata(data: Uint8Array): ArrayBuffer {
  // JPEG must start with FF D8
  if (data[0] !== 0xff || data[1] !== 0xd8) return data.buffer as ArrayBuffer;

  // Pre-allocate a buffer of the same size (worst case)
  const result = new Uint8Array(data.length);
  result[0] = 0xff;
  result[1] = 0xd8;
  let offset = 2;
  let i = 2;

  while (i < data.length) {
    if (data[i] !== 0xff) {
      i++;
      continue;
    }

    const marker = data[i + 1];
    if (marker === 0xd9) {
      // End of image
      result[offset++] = 0xff;
      result[offset++] = 0xd9;
      break;
    }

    // Segment length is next 2 bytes
    if (i + 3 >= data.length) break;
    const length = (data[i + 2] << 8) | data[i + 3];

    // Check if it's an APP segment (E1-EF). We keep E0 (JFIF).
    const isMetadataSegment = marker >= 0xe1 && marker <= 0xef;

    if (!isMetadataSegment) {
      const segmentTotalLength = length + 2;
      if (i + segmentTotalLength <= data.length) {
        result.set(data.subarray(i, i + segmentTotalLength), offset);
        offset += segmentTotalLength;
      }
    }

    i += length + 2;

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
function stripPngMetadata(data: Uint8Array): ArrayBuffer {
  // PNG Signature: 89 50 4E 47 0D 0A 1A 0A
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (let i = 0; i < 8; i++) {
    if (data[i] !== signature[i]) return data.buffer as ArrayBuffer;
  }

  const result = new Uint8Array(data.length);
  result.set(signature, 0);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const chunksToStrip = new Set(['tEXt', 'zTXt', 'iTXt', 'pHYs', 'tIME', 'iCCP', 'eXIf']);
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
