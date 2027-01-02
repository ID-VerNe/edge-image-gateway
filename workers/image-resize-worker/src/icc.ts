/**
 * Lightweight ICC color profile extraction (JPEG APP2, PNG iCCP, WebP ICCP)
 * and extended WebP (VP8X + ICCP) container muxing.
 *
 * Enforces a strict 1MB profile size cap to protect Worker isolate memory.
 */

import type { InputFormat } from './types';

export const MAX_ICC_PROFILE_BYTES = 1024 * 1024; // 1MB safety cap

const JPEG_ICC_SIG = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00]; // "ICC_PROFILE\0"
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function matchesBytes(data: Uint8Array, offset: number, sig: number[]): boolean {
  if (offset + sig.length > data.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (data[offset + i] !== sig[i]) return false;
  }
  return true;
}

/**
 * Extract and reassemble ICC profile bytes from JPEG APP2 `ICC_PROFILE\0` segments.
 */
export function extractJpegIccProfile(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;

  const chunks = new Map<number, Uint8Array>();
  let expectedTotal: number | null = null;
  let totalSize = 0;
  let i = 2;

  while (i < bytes.length) {
    if (bytes[i] !== 0xff) break;
    while (i < bytes.length && bytes[i] === 0xff) i++;
    if (i >= bytes.length) break;

    const marker = bytes[i++];
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (marker === 0x00 || marker === 0xd9 || marker === 0xda) break;

    if (i + 2 > bytes.length) break;
    const segLen = (bytes[i] << 8) | bytes[i + 1];
    if (segLen < 2 || i + segLen > bytes.length) break;

    const payloadStart = i + 2;
    const payloadLen = segLen - 2;

    if (marker === 0xe2 && payloadLen > 14 && matchesBytes(bytes, payloadStart, JPEG_ICC_SIG)) {
      const seqNum = bytes[payloadStart + 12];
      const totalChunks = bytes[payloadStart + 13];
      if (seqNum < 1 || totalChunks < 1 || seqNum > totalChunks) {
        return null;
      }
      if (expectedTotal === null) {
        expectedTotal = totalChunks;
      } else if (expectedTotal !== totalChunks) {
        return null;
      }
      if (chunks.has(seqNum)) {
        return null;
      }
      const chunkData = bytes.subarray(payloadStart + 14, payloadStart + payloadLen);
      totalSize += chunkData.byteLength;
      if (totalSize > MAX_ICC_PROFILE_BYTES) {
        return null;
      }
      chunks.set(seqNum, chunkData);
    }

    i += segLen;
  }

  if (expectedTotal === null || chunks.size !== expectedTotal || totalSize === 0) {
    return null;
  }

  const out = new Uint8Array(totalSize);
  let offset = 0;
  for (let seq = 1; seq <= expectedTotal; seq++) {
    const part = chunks.get(seq);
    if (!part) return null;
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/**
 * Inflate a zlib-compressed byte stream (RFC 1950) with a hard output size cap.
 */
async function inflateZlibCapped(
  compressed: Uint8Array,
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === 'undefined') return null;

  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  const writePromise = (async () => {
    try {
      await writer.write(compressed);
      await writer.close();
    } catch {
      // Ignore write errors; reader will observe stream failure
    }
  })();

  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        await writePromise;
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await writePromise;
    return null;
  }

  await writePromise;
  if (total === 0) return null;

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Extract and inflate ICC profile bytes from a PNG `iCCP` chunk.
 */
export async function extractPngIccProfile(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (bytes.length < 8 || !matchesBytes(bytes, 0, PNG_SIG)) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let i = 8;

  while (i + 12 <= bytes.length) {
    const length = view.getUint32(i, false);
    if (length > 0x7fffffff || length > bytes.length - i - 12) break;

    const type = String.fromCharCode(bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]);
    if (type === 'iCCP') {
      const payloadStart = i + 8;
      const payloadEnd = payloadStart + length;
      // Find null terminator after profile name (1..79 bytes)
      let nulIdx = -1;
      const maxNameEnd = Math.min(payloadEnd, payloadStart + 80);
      for (let p = payloadStart; p < maxNameEnd; p++) {
        if (bytes[p] === 0x00) {
          nulIdx = p;
          break;
        }
      }
      if (nulIdx <= payloadStart || nulIdx + 2 >= payloadEnd) return null;
      const compressionMethod = bytes[nulIdx + 1];
      if (compressionMethod !== 0) return null; // Only zlib deflate (method 0) is valid in PNG
      const compressed = bytes.subarray(nulIdx + 2, payloadEnd);
      if (compressed.byteLength === 0) return null;
      return await inflateZlibCapped(compressed, MAX_ICC_PROFILE_BYTES);
    }

    if (type === 'IEND' || type === 'IDAT') break;
    i += length + 12;
  }

  return null;
}

/**
 * Extract an existing `ICCP` chunk from a WebP container.
 */
export function extractWebpIccProfile(bytes: Uint8Array): Uint8Array | null {
  if (
    bytes.length < 12 ||
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const fourcc = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const chunkSize = view.getUint32(pos + 4, true);
    const dataStart = pos + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > bytes.length) break;

    if (fourcc === 'ICCP') {
      if (chunkSize === 0 || chunkSize > MAX_ICC_PROFILE_BYTES) return null;
      return bytes.slice(dataStart, dataEnd);
    }
    pos = dataEnd + (chunkSize & 1);
  }
  return null;
}

/**
 * Extract ICC profile from JPEG, PNG, or WebP input bytes.
 */
export async function extractIccProfile(
  bytes: Uint8Array,
  format: InputFormat,
): Promise<Uint8Array | null> {
  if (format === 'jpeg') return extractJpegIccProfile(bytes);
  if (format === 'png') return await extractPngIccProfile(bytes);
  if (format === 'webp') return extractWebpIccProfile(bytes);
  return null;
}

function writeFourCC(out: Uint8Array, offset: number, fourcc: string): void {
  out[offset] = fourcc.charCodeAt(0);
  out[offset + 1] = fourcc.charCodeAt(1);
  out[offset + 2] = fourcc.charCodeAt(2);
  out[offset + 3] = fourcc.charCodeAt(3);
}

/**
 * Mux an ICC profile into a WebP container by emitting an extended `VP8X` header
 * (with the ICC bit 0x20 set, preserving alpha flag if present) followed by an `ICCP` chunk
 * and the original bitstream chunks.
 */
export function muxWebpIccProfile(
  webpBytes: Uint8Array,
  iccProfile: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  if (
    iccProfile.byteLength === 0 ||
    iccProfile.byteLength > MAX_ICC_PROFILE_BYTES ||
    width < 1 ||
    height < 1 ||
    width > 0x1000000 ||
    height > 0x1000000
  ) {
    return webpBytes;
  }

  if (
    webpBytes.length < 12 ||
    webpBytes[0] !== 0x52 ||
    webpBytes[1] !== 0x49 ||
    webpBytes[2] !== 0x46 ||
    webpBytes[3] !== 0x46 ||
    webpBytes[8] !== 0x57 ||
    webpBytes[9] !== 0x45 ||
    webpBytes[10] !== 0x42 ||
    webpBytes[11] !== 0x50
  ) {
    return webpBytes;
  }

  const view = new DataView(webpBytes.buffer, webpBytes.byteOffset, webpBytes.byteLength);
  const preservedChunks: Uint8Array[] = [];
  let vp8xFlags = 0;
  let hasAlpha = false;

  let pos = 12;
  while (pos + 8 <= webpBytes.length) {
    const fourcc = String.fromCharCode(
      webpBytes[pos],
      webpBytes[pos + 1],
      webpBytes[pos + 2],
      webpBytes[pos + 3],
    );
    const chunkSize = view.getUint32(pos + 4, true);
    const paddedEnd = pos + 8 + chunkSize + (chunkSize & 1);
    if (paddedEnd > webpBytes.length) return webpBytes;

    if (fourcc === 'VP8X') {
      if (chunkSize >= 10) {
        vp8xFlags = webpBytes[pos + 8];
      }
    } else if (fourcc === 'ICCP') {
      // Replace any existing ICCP chunk with the new one
    } else {
      if (fourcc === 'ALPH') {
        hasAlpha = true;
      } else if (fourcc === 'VP8L' && chunkSize >= 5 && webpBytes[pos + 8] === 0x2f) {
        // VP8L bitstream: byte 4 bit 4 (0x10) indicates alpha is used
        if ((webpBytes[pos + 8 + 4] & 0x10) !== 0) {
          hasAlpha = true;
        }
      }
      preservedChunks.push(webpBytes.subarray(pos, paddedEnd));
    }

    pos = paddedEnd;
  }

  if (preservedChunks.length === 0) return webpBytes;

  // VP8X flags: bit 5 (0x20) = ICC profile present, bit 4 (0x10) = alpha present
  const flags = vp8xFlags | 0x20 | (hasAlpha ? 0x10 : 0);
  const vp8xChunk = new Uint8Array(18);
  writeFourCC(vp8xChunk, 0, 'VP8X');
  new DataView(vp8xChunk.buffer).setUint32(4, 10, true);
  vp8xChunk[8] = flags;
  vp8xChunk[9] = 0;
  vp8xChunk[10] = 0;
  vp8xChunk[11] = 0;
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  vp8xChunk[12] = wMinus1 & 0xff;
  vp8xChunk[13] = (wMinus1 >> 8) & 0xff;
  vp8xChunk[14] = (wMinus1 >> 16) & 0xff;
  vp8xChunk[15] = hMinus1 & 0xff;
  vp8xChunk[16] = (hMinus1 >> 8) & 0xff;
  vp8xChunk[17] = (hMinus1 >> 16) & 0xff;

  const iccpPad = iccProfile.byteLength & 1;
  const iccpChunk = new Uint8Array(8 + iccProfile.byteLength + iccpPad);
  writeFourCC(iccpChunk, 0, 'ICCP');
  new DataView(iccpChunk.buffer).setUint32(4, iccProfile.byteLength, true);
  iccpChunk.set(iccProfile, 8);

  let totalSize = 12 + vp8xChunk.byteLength + iccpChunk.byteLength;
  for (const chunk of preservedChunks) {
    totalSize += chunk.byteLength;
  }

  const out = new Uint8Array(totalSize);
  writeFourCC(out, 0, 'RIFF');
  new DataView(out.buffer).setUint32(4, totalSize - 8, true);
  writeFourCC(out, 8, 'WEBP');

  let offset = 12;
  out.set(vp8xChunk, offset);
  offset += vp8xChunk.byteLength;
  out.set(iccpChunk, offset);
  offset += iccpChunk.byteLength;
  for (const chunk of preservedChunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
}
