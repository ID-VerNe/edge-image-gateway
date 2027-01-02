#!/usr/bin/env node
/**
 * Deterministic, zero-dependency builder for `src/resize/convolve_simd.wasm`.
 *
 * Emits a self-contained WebAssembly SIMD128 binary implementing the four
 * fixed-point separable convolution passes matching `src/resize/convolve.ts`
 * and the packed `Int16Array` filter format from `src/resize/filter_gen.ts`:
 *
 *   - `convolve_hor_rgb(srcPtr, destPtr, srcW, srcH, destW, filtersPtr)`
 *   - `convolve_vert_rgb(srcPtr, destPtr, srcW, srcH, destW, filtersPtr)`
 *   - `convolve_hor_pre(srcPtr, destPtr, srcW, srcH, destW, filtersPtr)`
 *   - `convolve_vert_pre(srcPtr, destPtr, srcW, srcH, destW, filtersPtr)`
 *
 * Memory: exports linear `memory` with 64 pages (4 MiB) initial size so
 * strip-tiled calls reuse fixed scratch offsets without unbounded heap growth.
 *
 * Usage:
 *   node scripts/build-convolve-wasm.mjs [--check]
 *
 * License: MIT.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// --- Binary encoding helpers ---

function uleb(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function sleb(value) {
  const out = [];
  let v = value | 0;
  let more = true;
  while (more) {
    let b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      more = false;
    } else {
      b |= 0x80;
    }
    out.push(b);
  }
  return out;
}

function strBytes(s) {
  const bytes = [...Buffer.from(s, 'utf8')];
  return [...uleb(bytes.length), ...bytes];
}

function section(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}

function vec(items) {
  const flat = [];
  for (const item of items) flat.push(...item);
  return [...uleb(items.length), ...flat];
}

// --- WASM types & opcode helpers ---

const I32 = 0x7f;
const V128 = 0x7b;
const VOID = 0x40;

const OP = {
  block: (t = VOID) => [0x02, t],
  loop: (t = VOID) => [0x03, t],
  if_: (t = VOID) => [0x04, t],
  end: () => [0x0b],
  br: (l) => [0x0c, ...uleb(l)],
  br_if: (l) => [0x0d, ...uleb(l)],
  local_get: (i) => [0x20, ...uleb(i)],
  local_set: (i) => [0x21, ...uleb(i)],
  local_tee: (i) => [0x22, ...uleb(i)],
  i32_load8_u: (off = 0, align = 0) => [0x2d, align, ...uleb(off)],
  i32_load16_s: (off = 0, align = 1) => [0x2e, align, ...uleb(off)],
  i32_store: (off = 0, align = 2) => [0x36, align, ...uleb(off)],
  i32_store16: (off = 0, align = 1) => [0x3b, align, ...uleb(off)],
  i32_const: (n) => [0x41, ...sleb(n)],
  i32_lt_s: () => [0x48],
  i32_gt_s: () => [0x4a],
  i32_ge_s: () => [0x4e],
  i32_add: () => [0x6a],
  i32_sub: () => [0x6b],
  i32_mul: () => [0x6c],
  i32_div_s: () => [0x6d],
  i32_or: () => [0x72],
  i32_shl: () => [0x74],
  i32_shr_s: () => [0x75],
  select: () => [0x1b],
  // SIMD128 (0xFD prefix)
  v128_const_zero: () => [0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  v128_load32_zero: (off = 0, align = 2) => [0xfd, ...uleb(0x5c), align, ...uleb(off)],
  v128_load64_zero: (off = 0, align = 2) => [0xfd, ...uleb(0x5d), align, ...uleb(off)],
  i32x4_splat: () => [0xfd, ...uleb(0x11)],
  i32x4_extract_lane: (lane) => [0xfd, ...uleb(0x1b), lane],
  i16x8_extend_low_u_i8x16: () => [0xfd, ...uleb(0x89)],
  i32x4_extend_low_u_i16x8: () => [0xfd, ...uleb(0xa9)],
  i32x4_extend_high_u_i16x8: () => [0xfd, ...uleb(0xaa)],
  i32x4_shr_s: () => [0xfd, ...uleb(0xac)],
  i32x4_add: () => [0xfd, ...uleb(0xae)],
  i32x4_mul: () => [0xfd, ...uleb(0xb5)],
  i32x4_min_s: () => [0xfd, ...uleb(0xb6)],
  i32x4_max_s: () => [0xfd, ...uleb(0xb8)],
};

function emit(...chunks) {
  const out = [];
  for (const c of chunks) {
    if (Array.isArray(c)) out.push(...c);
    else out.push(c);
  }
  return out;
}

function makeFuncBody(localsSpec, bodyBytes) {
  const localsEnc = vec(localsSpec.map(([count, type]) => [...uleb(count), type]));
  const full = [...localsEnc, ...bodyBytes, ...OP.end()];
  return [...uleb(full.length), ...full];
}

// Clean clamp helpers using local_set:
function clampNegativeToLocal(localIdx) {
  // local = local < 0 ? 0 : local
  return emit(
    OP.i32_const(0),
    OP.local_get(localIdx),
    OP.local_get(localIdx),
    OP.i32_const(0),
    OP.i32_lt_s(),
    OP.select(),
    OP.local_set(localIdx),
  );
}

function clampTo8InLocal(localIdx) {
  return emit(
    // local = local < 0 ? 0 : local
    OP.i32_const(0),
    OP.local_get(localIdx),
    OP.local_get(localIdx),
    OP.i32_const(0),
    OP.i32_lt_s(),
    OP.select(),
    OP.local_set(localIdx),
    // local = local > 255 ? 255 : local
    OP.i32_const(255),
    OP.local_get(localIdx),
    OP.local_get(localIdx),
    OP.i32_const(255),
    OP.i32_gt_s(),
    OP.select(),
    OP.local_set(localIdx),
  );
}

// --- 1. convolve_hor_rgb(srcPtr, destPtr, srcW, srcH, destW, filtersPtr) ---
function buildConvolveHorRgb() {
  // Params: 0:srcPtr, 1:destPtr, 2:srcW, 3:srcH, 4:destW, 5:filtersPtr
  // Locals (i32): 6:srcY, 7:destX, 8:srcOffset, 9:dOff, 10:fPtr, 11:sPtr,
  //               12:size, 13:rowStride, 14:colStride
  // Locals (v128): 15:acc, 16:zero, 17:px8
  const p = {
    srcPtr: 0,
    destPtr: 1,
    srcW: 2,
    srcH: 3,
    destW: 4,
    filtersPtr: 5,
    srcY: 6,
    destX: 7,
    srcOffset: 8,
    dOff: 9,
    fPtr: 10,
    sPtr: 11,
    size: 12,
    rowStride: 13,
    colStride: 14,
    acc: 15,
    zero: 16,
    px8: 17,
  };

  const body = emit(
    // rowStride = srcW * 4
    OP.local_get(p.srcW),
    OP.i32_const(2),
    OP.i32_shl(),
    OP.local_set(p.rowStride),
    // colStride = srcH * 6
    OP.local_get(p.srcH),
    OP.i32_const(6),
    OP.i32_mul(),
    OP.local_set(p.colStride),
    // zero = v128(0)
    OP.v128_const_zero(),
    OP.local_set(p.zero),
    // srcOffset = srcPtr
    OP.local_get(p.srcPtr),
    OP.local_set(p.srcOffset),
    // srcY = 0
    OP.i32_const(0),
    OP.local_set(p.srcY),

    // Outer loop: srcY < srcH
    OP.block(),
    OP.loop(),
    OP.local_get(p.srcY),
    OP.local_get(p.srcH),
    OP.i32_ge_s(),
    OP.br_if(1),

    // fPtr = filtersPtr; dOff = destPtr + srcY * 6; destX = 0
    OP.local_get(p.filtersPtr),
    OP.local_set(p.fPtr),
    OP.local_get(p.destPtr),
    OP.local_get(p.srcY),
    OP.i32_const(6),
    OP.i32_mul(),
    OP.i32_add(),
    OP.local_set(p.dOff),
    OP.i32_const(0),
    OP.local_set(p.destX),

    // Middle loop: destX < destW
    OP.block(),
    OP.loop(),
    OP.local_get(p.destX),
    OP.local_get(p.destW),
    OP.i32_ge_s(),
    OP.br_if(1),

    // sPtr = srcOffset + (load16_s(fPtr) << 2)
    OP.local_get(p.srcOffset),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(0),
    OP.i32_const(2),
    OP.i32_shl(),
    OP.i32_add(),
    OP.local_set(p.sPtr),
    // size = load16_s(fPtr + 2)
    OP.local_get(p.fPtr),
    OP.i32_load16_s(2),
    OP.local_set(p.size),
    // fPtr += 4
    OP.local_get(p.fPtr),
    OP.i32_const(4),
    OP.i32_add(),
    OP.local_set(p.fPtr),
    // acc = zero
    OP.local_get(p.zero),
    OP.local_set(p.acc),

    // Inner loop (2 taps per iteration): while size >= 2
    OP.block(),
    OP.loop(),
    OP.local_get(p.size),
    OP.i32_const(2),
    OP.i32_lt_s(),
    OP.br_if(1),

    // px8 = i16x8.extend_low_u_i8x16(v128.load64_zero(sPtr))
    OP.local_get(p.sPtr),
    OP.v128_load64_zero(0, 2),
    OP.i16x8_extend_low_u_i8x16(),
    OP.local_tee(p.px8),
    // tap 0: extend_low_u_i16x8(px8) * splat(load16_s(fPtr))
    OP.i32x4_extend_low_u_i16x8(),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(0),
    OP.i32x4_splat(),
    OP.i32x4_mul(),
    OP.local_get(p.acc),
    OP.i32x4_add(),
    // tap 1: extend_high_u_i16x8(px8) * splat(load16_s(fPtr + 2))
    OP.local_get(p.px8),
    OP.i32x4_extend_high_u_i16x8(),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(2),
    OP.i32x4_splat(),
    OP.i32x4_mul(),
    OP.i32x4_add(),
    OP.local_set(p.acc),

    // sPtr += 8; fPtr += 4; size -= 2
    OP.local_get(p.sPtr),
    OP.i32_const(8),
    OP.i32_add(),
    OP.local_set(p.sPtr),
    OP.local_get(p.fPtr),
    OP.i32_const(4),
    OP.i32_add(),
    OP.local_set(p.fPtr),
    OP.local_get(p.size),
    OP.i32_const(2),
    OP.i32_sub(),
    OP.local_set(p.size),
    OP.br(0),
    OP.end(), // loop
    OP.end(), // block

    // Tail tap: if size > 0
    OP.local_get(p.size),
    OP.i32_const(0),
    OP.i32_gt_s(),
    OP.if_(),
    OP.local_get(p.sPtr),
    OP.v128_load32_zero(0, 2),
    OP.i16x8_extend_low_u_i8x16(),
    OP.i32x4_extend_low_u_i16x8(),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(0),
    OP.i32x4_splat(),
    OP.i32x4_mul(),
    OP.local_get(p.acc),
    OP.i32x4_add(),
    OP.local_set(p.acc),
    OP.local_get(p.fPtr),
    OP.i32_const(2),
    OP.i32_add(),
    OP.local_set(p.fPtr),
    OP.end(),

    // acc = max_s(shr_s(acc, 7), zero)
    OP.local_get(p.acc),
    OP.i32_const(7),
    OP.i32x4_shr_s(),
    OP.local_get(p.zero),
    OP.i32x4_max_s(),
    OP.local_set(p.acc),

    // store R, G, B as 3 uint16s at dOff
    OP.local_get(p.dOff),
    OP.local_get(p.acc),
    OP.i32x4_extract_lane(0),
    OP.i32_store16(0),
    OP.local_get(p.dOff),
    OP.local_get(p.acc),
    OP.i32x4_extract_lane(1),
    OP.i32_store16(2),
    OP.local_get(p.dOff),
    OP.local_get(p.acc),
    OP.i32x4_extract_lane(2),
    OP.i32_store16(4),

    // dOff += colStride; destX++
    OP.local_get(p.dOff),
    OP.local_get(p.colStride),
    OP.i32_add(),
    OP.local_set(p.dOff),
    OP.local_get(p.destX),
    OP.i32_const(1),
    OP.i32_add(),
    OP.local_set(p.destX),
    OP.br(0),
    OP.end(), // middle loop
    OP.end(), // middle block

    // srcOffset += rowStride; srcY++
    OP.local_get(p.srcOffset),
    OP.local_get(p.rowStride),
    OP.i32_add(),
    OP.local_set(p.srcOffset),
    OP.local_get(p.srcY),
    OP.i32_const(1),
    OP.i32_add(),
    OP.local_set(p.srcY),
    OP.br(0),
    OP.end(), // outer loop
    OP.end(), // outer block
  );

  return makeFuncBody(
    [
      [9, I32],
      [3, V128],
    ],
    body,
  );
}

// --- 2. convolve_vert_rgb(srcPtr, destPtr, srcW, srcH, destW, filtersPtr) ---
function buildConvolveVertRgb() {
  // Params: 0:srcPtr, 1:destPtr, 2:srcW (=stripSrcH), 3:srcH (=destW cols), 4:destW (=stripDestH), 5:filtersPtr
  // Locals (i32): 6:col, 7:dy, 8:srcOffset, 9:dOff, 10:fPtr, 11:sPtr,
  //               12:size, 13:rowStride, 14:colDestStride
  // Locals (v128): 15:acc, 16:zero, 17:roundConst, 18:max255
  const p = {
    srcPtr: 0,
    destPtr: 1,
    srcW: 2,
    srcH: 3,
    destW: 4,
    filtersPtr: 5,
    col: 6,
    dy: 7,
    srcOffset: 8,
    dOff: 9,
    fPtr: 10,
    sPtr: 11,
    size: 12,
    rowStride: 13,
    colDestStride: 14,
    acc: 15,
    zero: 16,
    roundConst: 17,
    max255: 18,
  };

  const cleanBody = emit(
    OP.local_get(p.srcW),
    OP.i32_const(6),
    OP.i32_mul(),
    OP.local_set(p.rowStride),
    OP.local_get(p.srcH),
    OP.i32_const(2),
    OP.i32_shl(),
    OP.local_set(p.colDestStride),
    OP.v128_const_zero(),
    OP.local_set(p.zero),
    OP.i32_const(1 << 13),
    OP.i32x4_splat(),
    OP.local_set(p.roundConst),
    OP.i32_const(255),
    OP.i32x4_splat(),
    OP.local_set(p.max255),

    OP.local_get(p.srcPtr),
    OP.local_set(p.srcOffset),
    OP.i32_const(0),
    OP.local_set(p.col),

    // Outer loop: col < srcH
    OP.block(),
    OP.loop(),
    OP.local_get(p.col),
    OP.local_get(p.srcH),
    OP.i32_ge_s(),
    OP.br_if(1),

    OP.local_get(p.filtersPtr),
    OP.local_set(p.fPtr),
    OP.local_get(p.destPtr),
    OP.local_get(p.col),
    OP.i32_const(2),
    OP.i32_shl(),
    OP.i32_add(),
    OP.local_set(p.dOff),
    OP.i32_const(0),
    OP.local_set(p.dy),

    // Middle loop: dy < destW
    OP.block(),
    OP.loop(),
    OP.local_get(p.dy),
    OP.local_get(p.destW),
    OP.i32_ge_s(),
    OP.br_if(1),

    // sPtr = srcOffset + load16_s(fPtr) * 6
    OP.local_get(p.srcOffset),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(0),
    OP.i32_const(6),
    OP.i32_mul(),
    OP.i32_add(),
    OP.local_set(p.sPtr),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(2),
    OP.local_set(p.size),
    OP.local_get(p.fPtr),
    OP.i32_const(4),
    OP.i32_add(),
    OP.local_set(p.fPtr),
    OP.local_get(p.zero),
    OP.local_set(p.acc),

    // Inner loop: while size > 0
    OP.block(),
    OP.loop(),
    OP.local_get(p.size),
    OP.i32_const(1),
    OP.i32_lt_s(),
    OP.br_if(1),

    // acc += extend_low_u_i16x8(load64_zero(sPtr)) * splat(load16_s(fPtr))
    OP.local_get(p.sPtr),
    OP.v128_load64_zero(0, 1),
    OP.i32x4_extend_low_u_i16x8(),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(0),
    OP.i32x4_splat(),
    OP.i32x4_mul(),
    OP.local_get(p.acc),
    OP.i32x4_add(),
    OP.local_set(p.acc),

    OP.local_get(p.sPtr),
    OP.i32_const(6),
    OP.i32_add(),
    OP.local_set(p.sPtr),
    OP.local_get(p.fPtr),
    OP.i32_const(2),
    OP.i32_add(),
    OP.local_set(p.fPtr),
    OP.local_get(p.size),
    OP.i32_const(1),
    OP.i32_sub(),
    OP.local_set(p.size),
    OP.br(0),
    OP.end(), // inner loop
    OP.end(), // inner block

    // acc = min_s(max_s(shr_s(add(shr_s(acc, 7), roundConst), 14), zero), max255)
    OP.local_get(p.acc),
    OP.i32_const(7),
    OP.i32x4_shr_s(),
    OP.local_get(p.roundConst),
    OP.i32x4_add(),
    OP.i32_const(14),
    OP.i32x4_shr_s(),
    OP.local_get(p.zero),
    OP.i32x4_max_s(),
    OP.local_get(p.max255),
    OP.i32x4_min_s(),
    OP.local_set(p.acc),

    // Pack R | (G << 8) | (B << 16) | 0xFF000000 and store i32 at dOff
    OP.local_get(p.dOff),
    OP.local_get(p.acc),
    OP.i32x4_extract_lane(0),
    OP.local_get(p.acc),
    OP.i32x4_extract_lane(1),
    OP.i32_const(8),
    OP.i32_shl(),
    OP.i32_or(),
    OP.local_get(p.acc),
    OP.i32x4_extract_lane(2),
    OP.i32_const(16),
    OP.i32_shl(),
    OP.i32_or(),
    OP.i32_const(-16777216), // 0xFF000000
    OP.i32_or(),
    OP.i32_store(0, 2),

    OP.local_get(p.dOff),
    OP.local_get(p.colDestStride),
    OP.i32_add(),
    OP.local_set(p.dOff),
    OP.local_get(p.dy),
    OP.i32_const(1),
    OP.i32_add(),
    OP.local_set(p.dy),
    OP.br(0),
    OP.end(), // middle loop
    OP.end(), // middle block

    OP.local_get(p.srcOffset),
    OP.local_get(p.rowStride),
    OP.i32_add(),
    OP.local_set(p.srcOffset),
    OP.local_get(p.col),
    OP.i32_const(1),
    OP.i32_add(),
    OP.local_set(p.col),
    OP.br(0),
    OP.end(), // outer loop
    OP.end(), // outer block
  );

  return makeFuncBody(
    [
      [9, I32],
      [4, V128],
    ],
    cleanBody,
  );
}

// --- 3. convolve_hor_pre(srcPtr, destPtr, srcW, srcH, destW, filtersPtr) ---
function buildConvolveHorPre() {
  // Params: 0:srcPtr, 1:destPtr, 2:srcW, 3:srcH, 4:destW, 5:filtersPtr
  // Locals (i32): 6:srcY, 7:destX, 8:srcOffset, 9:dOff, 10:fPtr, 11:sPtr,
  //               12:size, 13:rowStride, 14:colStride, 15:alpha, 16:fa, 17:accA, 18:ch
  // Locals (v128): 19:accRgb, 20:zero
  const p = {
    srcPtr: 0,
    destPtr: 1,
    srcW: 2,
    srcH: 3,
    destW: 4,
    filtersPtr: 5,
    srcY: 6,
    destX: 7,
    srcOffset: 8,
    dOff: 9,
    fPtr: 10,
    sPtr: 11,
    size: 12,
    rowStride: 13,
    colStride: 14,
    alpha: 15,
    fa: 16,
    accA: 17,
    ch: 18,
    accRgb: 19,
    zero: 20,
  };

  const storeDiv255Shr7 = (lane, byteOff) =>
    emit(
      OP.local_get(p.accRgb),
      OP.i32x4_extract_lane(lane),
      OP.i32_const(255),
      OP.i32_div_s(),
      OP.i32_const(7),
      OP.i32_shr_s(),
      OP.local_set(p.ch),
      clampNegativeToLocal(p.ch),
      OP.local_get(p.dOff),
      OP.local_get(p.ch),
      OP.i32_store16(byteOff),
    );

  const body = emit(
    OP.local_get(p.srcW),
    OP.i32_const(2),
    OP.i32_shl(),
    OP.local_set(p.rowStride),
    OP.local_get(p.srcH),
    OP.i32_const(3),
    OP.i32_shl(), // srcH * 8
    OP.local_set(p.colStride),
    OP.v128_const_zero(),
    OP.local_set(p.zero),
    OP.local_get(p.srcPtr),
    OP.local_set(p.srcOffset),
    OP.i32_const(0),
    OP.local_set(p.srcY),

    // Outer loop: srcY < srcH
    OP.block(),
    OP.loop(),
    OP.local_get(p.srcY),
    OP.local_get(p.srcH),
    OP.i32_ge_s(),
    OP.br_if(1),

    OP.local_get(p.filtersPtr),
    OP.local_set(p.fPtr),
    OP.local_get(p.destPtr),
    OP.local_get(p.srcY),
    OP.i32_const(3),
    OP.i32_shl(),
    OP.i32_add(),
    OP.local_set(p.dOff),
    OP.i32_const(0),
    OP.local_set(p.destX),

    // Middle loop: destX < destW
    OP.block(),
    OP.loop(),
    OP.local_get(p.destX),
    OP.local_get(p.destW),
    OP.i32_ge_s(),
    OP.br_if(1),

    OP.local_get(p.srcOffset),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(0),
    OP.i32_const(2),
    OP.i32_shl(),
    OP.i32_add(),
    OP.local_set(p.sPtr),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(2),
    OP.local_set(p.size),
    OP.local_get(p.fPtr),
    OP.i32_const(4),
    OP.i32_add(),
    OP.local_set(p.fPtr),
    OP.local_get(p.zero),
    OP.local_set(p.accRgb),
    OP.i32_const(0),
    OP.local_set(p.accA),

    // Inner loop: while size > 0
    OP.block(),
    OP.loop(),
    OP.local_get(p.size),
    OP.i32_const(1),
    OP.i32_lt_s(),
    OP.br_if(1),

    OP.local_get(p.sPtr),
    OP.i32_load8_u(3),
    OP.local_tee(p.alpha),
    OP.if_(),
    // fa = load16_s(fPtr) * alpha
    OP.local_get(p.fPtr),
    OP.i32_load16_s(0),
    OP.local_get(p.alpha),
    OP.i32_mul(),
    OP.local_tee(p.fa),
    // accA += fa
    OP.local_get(p.accA),
    OP.i32_add(),
    OP.local_set(p.accA),
    // accRgb += extend(load32_zero(sPtr)) * splat(fa)
    OP.local_get(p.sPtr),
    OP.v128_load32_zero(0, 2),
    OP.i16x8_extend_low_u_i8x16(),
    OP.i32x4_extend_low_u_i16x8(),
    OP.local_get(p.fa),
    OP.i32x4_splat(),
    OP.i32x4_mul(),
    OP.local_get(p.accRgb),
    OP.i32x4_add(),
    OP.local_set(p.accRgb),
    OP.end(),

    OP.local_get(p.sPtr),
    OP.i32_const(4),
    OP.i32_add(),
    OP.local_set(p.sPtr),
    OP.local_get(p.fPtr),
    OP.i32_const(2),
    OP.i32_add(),
    OP.local_set(p.fPtr),
    OP.local_get(p.size),
    OP.i32_const(1),
    OP.i32_sub(),
    OP.local_set(p.size),
    OP.br(0),
    OP.end(), // inner loop
    OP.end(), // inner block

    // Store R, G, B, A
    storeDiv255Shr7(0, 0),
    storeDiv255Shr7(1, 2),
    storeDiv255Shr7(2, 4),
    OP.local_get(p.accA),
    OP.i32_const(7),
    OP.i32_shr_s(),
    OP.local_set(p.ch),
    clampNegativeToLocal(p.ch),
    OP.local_get(p.dOff),
    OP.local_get(p.ch),
    OP.i32_store16(6),

    OP.local_get(p.dOff),
    OP.local_get(p.colStride),
    OP.i32_add(),
    OP.local_set(p.dOff),
    OP.local_get(p.destX),
    OP.i32_const(1),
    OP.i32_add(),
    OP.local_set(p.destX),
    OP.br(0),
    OP.end(), // middle loop
    OP.end(), // middle block

    OP.local_get(p.srcOffset),
    OP.local_get(p.rowStride),
    OP.i32_add(),
    OP.local_set(p.srcOffset),
    OP.local_get(p.srcY),
    OP.i32_const(1),
    OP.i32_add(),
    OP.local_set(p.srcY),
    OP.br(0),
    OP.end(), // outer loop
    OP.end(), // outer block
  );

  return makeFuncBody(
    [
      [13, I32],
      [2, V128],
    ],
    body,
  );
}

// --- 4. convolve_vert_pre(srcPtr, destPtr, srcW, srcH, destW, filtersPtr) ---
function buildConvolveVertPre() {
  // Params: 0:srcPtr, 1:destPtr, 2:srcW (=stripSrcH), 3:srcH (=destW cols), 4:destW (=stripDestH), 5:filtersPtr
  // Locals (i32): 6:col, 7:dy, 8:srcOffset, 9:dOff, 10:fPtr, 11:sPtr,
  //               12:size, 13:rowStride, 14:colDestStride, 15:r, 16:g, 17:b, 18:a
  // Locals (v128): 19:acc, 20:zero
  const p = {
    srcPtr: 0,
    destPtr: 1,
    srcW: 2,
    srcH: 3,
    destW: 4,
    filtersPtr: 5,
    col: 6,
    dy: 7,
    srcOffset: 8,
    dOff: 9,
    fPtr: 10,
    sPtr: 11,
    size: 12,
    rowStride: 13,
    colDestStride: 14,
    r: 15,
    g: 16,
    b: 17,
    a: 18,
    acc: 19,
    zero: 20,
  };

  const unpremulChannel = (chLocal) =>
    emit(
      OP.local_get(chLocal),
      OP.i32_const(255),
      OP.i32_mul(),
      OP.local_get(p.a),
      OP.i32_div_s(),
      OP.local_set(chLocal),
    );

  const finalizeChannel = (chLocal) =>
    emit(
      OP.local_get(chLocal),
      OP.i32_const(1 << 13),
      OP.i32_add(),
      OP.i32_const(14),
      OP.i32_shr_s(),
      OP.local_set(chLocal),
      clampTo8InLocal(chLocal),
    );

  const body = emit(
    // rowStride = srcW * 8
    OP.local_get(p.srcW),
    OP.i32_const(3),
    OP.i32_shl(),
    OP.local_set(p.rowStride),
    // colDestStride = srcH * 4
    OP.local_get(p.srcH),
    OP.i32_const(2),
    OP.i32_shl(),
    OP.local_set(p.colDestStride),
    OP.v128_const_zero(),
    OP.local_set(p.zero),
    OP.local_get(p.srcPtr),
    OP.local_set(p.srcOffset),
    OP.i32_const(0),
    OP.local_set(p.col),

    // Outer loop: col < srcH
    OP.block(),
    OP.loop(),
    OP.local_get(p.col),
    OP.local_get(p.srcH),
    OP.i32_ge_s(),
    OP.br_if(1),

    OP.local_get(p.filtersPtr),
    OP.local_set(p.fPtr),
    OP.local_get(p.destPtr),
    OP.local_get(p.col),
    OP.i32_const(2),
    OP.i32_shl(),
    OP.i32_add(),
    OP.local_set(p.dOff),
    OP.i32_const(0),
    OP.local_set(p.dy),

    // Middle loop: dy < destW
    OP.block(),
    OP.loop(),
    OP.local_get(p.dy),
    OP.local_get(p.destW),
    OP.i32_ge_s(),
    OP.br_if(1),

    // sPtr = srcOffset + (load16_s(fPtr) << 3)
    OP.local_get(p.srcOffset),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(0),
    OP.i32_const(3),
    OP.i32_shl(),
    OP.i32_add(),
    OP.local_set(p.sPtr),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(2),
    OP.local_set(p.size),
    OP.local_get(p.fPtr),
    OP.i32_const(4),
    OP.i32_add(),
    OP.local_set(p.fPtr),
    OP.local_get(p.zero),
    OP.local_set(p.acc),

    // Inner loop: while size > 0
    OP.block(),
    OP.loop(),
    OP.local_get(p.size),
    OP.i32_const(1),
    OP.i32_lt_s(),
    OP.br_if(1),

    OP.local_get(p.sPtr),
    OP.v128_load64_zero(0, 2),
    OP.i32x4_extend_low_u_i16x8(),
    OP.local_get(p.fPtr),
    OP.i32_load16_s(0),
    OP.i32x4_splat(),
    OP.i32x4_mul(),
    OP.local_get(p.acc),
    OP.i32x4_add(),
    OP.local_set(p.acc),

    OP.local_get(p.sPtr),
    OP.i32_const(8),
    OP.i32_add(),
    OP.local_set(p.sPtr),
    OP.local_get(p.fPtr),
    OP.i32_const(2),
    OP.i32_add(),
    OP.local_set(p.fPtr),
    OP.local_get(p.size),
    OP.i32_const(1),
    OP.i32_sub(),
    OP.local_set(p.size),
    OP.br(0),
    OP.end(), // inner loop
    OP.end(), // inner block

    // acc = shr_s(acc, 7)
    OP.local_get(p.acc),
    OP.i32_const(7),
    OP.i32x4_shr_s(),
    OP.local_set(p.acc),

    // Extract r, g, b, a
    OP.local_get(p.acc),
    OP.i32x4_extract_lane(0),
    OP.local_set(p.r),
    OP.local_get(p.acc),
    OP.i32x4_extract_lane(1),
    OP.local_set(p.g),
    OP.local_get(p.acc),
    OP.i32x4_extract_lane(2),
    OP.local_set(p.b),
    OP.local_get(p.acc),
    OP.i32x4_extract_lane(3),
    OP.local_set(p.a),

    // a = clampTo8((a + (1 << 13)) >> 14)
    finalizeChannel(p.a),

    // if (a > 0) un-premultiply r, g, b
    OP.local_get(p.a),
    OP.i32_const(0),
    OP.i32_gt_s(),
    OP.if_(),
    unpremulChannel(p.r),
    unpremulChannel(p.g),
    unpremulChannel(p.b),
    OP.end(),

    finalizeChannel(p.r),
    finalizeChannel(p.g),
    finalizeChannel(p.b),

    // Store packed RGBA i32 at dOff
    OP.local_get(p.dOff),
    OP.local_get(p.r),
    OP.local_get(p.g),
    OP.i32_const(8),
    OP.i32_shl(),
    OP.i32_or(),
    OP.local_get(p.b),
    OP.i32_const(16),
    OP.i32_shl(),
    OP.i32_or(),
    OP.local_get(p.a),
    OP.i32_const(24),
    OP.i32_shl(),
    OP.i32_or(),
    OP.i32_store(0, 2),

    OP.local_get(p.dOff),
    OP.local_get(p.colDestStride),
    OP.i32_add(),
    OP.local_set(p.dOff),
    OP.local_get(p.dy),
    OP.i32_const(1),
    OP.i32_add(),
    OP.local_set(p.dy),
    OP.br(0),
    OP.end(), // middle loop
    OP.end(), // middle block

    OP.local_get(p.srcOffset),
    OP.local_get(p.rowStride),
    OP.i32_add(),
    OP.local_set(p.srcOffset),
    OP.local_get(p.col),
    OP.i32_const(1),
    OP.i32_add(),
    OP.local_set(p.col),
    OP.br(0),
    OP.end(), // outer loop
    OP.end(), // outer block
  );

  return makeFuncBody(
    [
      [13, I32],
      [2, V128],
    ],
    body,
  );
}

// --- Assemble WASM module ---

// Type 0: (i32, i32, i32, i32, i32, i32) -> ()
const typeSec = section(
  1,
  vec([[0x60, 6, I32, I32, I32, I32, I32, I32, 0]]),
);

// 4 functions, all type 0
const funcSec = section(3, vec([[0], [0], [0], [0]]));

// Memory: initial 64 pages (4 MiB), max 256 pages (16 MiB)
const memSec = section(5, vec([[0x01, ...uleb(64), ...uleb(256)]]));

// Exports
const exportSec = section(
  7,
  vec([
    [...strBytes('memory'), 0x02, 0x00],
    [...strBytes('convolve_hor_rgb'), 0x00, 0x00],
    [...strBytes('convolve_vert_rgb'), 0x00, 0x01],
    [...strBytes('convolve_hor_pre'), 0x00, 0x02],
    [...strBytes('convolve_vert_pre'), 0x00, 0x03],
  ]),
);

// Code section
const codeSec = section(
  10,
  vec([
    buildConvolveHorRgb(),
    buildConvolveVertRgb(),
    buildConvolveHorPre(),
    buildConvolveVertPre(),
  ]),
);

const wasmBytes = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, // "\0asm"
  0x01, 0x00, 0x00, 0x00, // version 1
  ...typeSec,
  ...funcSec,
  ...memSec,
  ...exportSec,
  ...codeSec,
]);

// Validate module immediately using Node's WebAssembly engine
const mod = new WebAssembly.Module(wasmBytes);
const inst = new WebAssembly.Instance(mod);
const exported = Object.keys(inst.exports);
for (const name of [
  'memory',
  'convolve_hor_rgb',
  'convolve_vert_rgb',
  'convolve_hor_pre',
  'convolve_vert_pre',
]) {
  if (!(name in inst.exports)) {
    throw new Error(`Missing expected export: ${name}`);
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(here, '../src/resize/convolve_simd.wasm');
const isCheckMode = process.argv.includes('--check');

if (isCheckMode) {
  if (!existsSync(outPath)) {
    console.error(
      `ERROR: ${outPath} is missing. Run \`pnpm build:wasm\` in workers/image-resize-worker to generate it.`,
    );
    process.exit(1);
  }
  const actual = readFileSync(outPath);
  if (!Buffer.from(wasmBytes).equals(actual)) {
    console.error(
      `ERROR: ${outPath} is out of date with scripts/build-convolve-wasm.mjs. Run \`pnpm build:wasm\` in workers/image-resize-worker and commit the updated file.`,
    );
    process.exit(1);
  }
  console.log(
    `OK: ${outPath} is up to date (${wasmBytes.byteLength} bytes, exports: ${exported.join(', ')})`,
  );
} else {
  writeFileSync(outPath, wasmBytes);
  console.log(
    `Built ${outPath} (${wasmBytes.byteLength} bytes, exports: ${exported.join(', ')})`,
  );
}
