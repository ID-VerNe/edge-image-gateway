/**
 * Transform query parameter normalization (issue #11).
 *
 * Every distinct `w`/`h`/`q`/`fit` combination produces one R2 variant object
 * (`v2/<path>?w=…`) plus one `cache_variants` row, so unbounded transform
 * values are a cheap way to flood both stores. The resize backends only
 * enforce an upper bound (`MAX_DIM = 8000`), never a lower one, and do not
 * reject non-numeric input — garbage values just burn a backend call and end
 * up in the 60s fallback path.
 *
 * This module is the single place where values get sanity-checked, so the
 * edge cache URL, the R2 key and the backend request all see the *same*
 * normalized numbers (otherwise a key would describe content it does not hold).
 */

import { normalizePath } from './path';

/** Smallest useful rendered dimension: below this a variant has no display value. */
export const MIN_DIM = 16;
/** 4096 covers 4K@1x / 2K@2x. Deliberately below the backend's MAX_DIM (8000). */
export const MAX_DIM = 4096;

/** libwebp / GD quality domain (see workers/image-resize-worker/src/types.ts). */
export const MIN_QUALITY = 1;
export const MAX_QUALITY = 100;

/** Whitelist mirrored from the backends' FitMode — `outside` is NOT supported. */
export const ALLOWED_FITS = ['cover', 'contain', 'inside', 'fill'] as const;
export type FitMode = (typeof ALLOWED_FITS)[number];

/** 9-point directional gravity anchors matching imgproxy directional codes. */
export const ALLOWED_GRAVITIES = [
  'ce',
  'no',
  'so',
  'ea',
  'we',
  'noea',
  'nowe',
  'soea',
  'sowe',
] as const;
export type Gravity = (typeof ALLOWED_GRAVITIES)[number];

/** Device pixel ratio bounds for HiDPI / Retina scaling. */
export const MIN_DPR = 1;
export const MAX_DPR = 4;

export interface TransformParams {
  w?: number;
  h?: number;
  q?: number;
  fit?: FitMode;
  g?: Gravity;
  enlarge?: boolean;
  page?: 0;
}

export interface NormalizedTransformResult {
  params: TransformParams;
  adjustments: string[];
}

// Plain decimal only: rejects 'abc', '', '12px', '0x10', '1e3', 'Infinity'.
const DECIMAL_RE = /^[+-]?\d+(?:\.\d+)?$/;

/** Parse a decimal string; returns null when it carries no usable numeric intent. */
const parseDecimal = (raw: string | null): number | null => {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!DECIMAL_RE.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
};

const clampRound = (n: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.round(n)));

const clampParsedInt = (
  parsed: number,
  name: string,
  min: number,
  max: number,
  adjustments: string[],
): number => {
  const clamped = clampRound(parsed, min, max);
  if (parsed < min || parsed > max) {
    adjustments.push(`${name}:clamped=${clamped}`);
  } else if (Math.round(parsed) !== parsed) {
    adjustments.push(`${name}:rounded=${clamped}`);
  }
  return clamped;
};

const parseClampedInt = (
  params: URLSearchParams,
  name: string,
  min: number,
  max: number,
  adjustments: string[],
): number | undefined => {
  const raw = params.get(name);
  if (raw === null) return undefined;

  const parsed = parseDecimal(raw);
  if (parsed === null) {
    adjustments.push(`${name}:dropped`);
    return undefined;
  }

  return clampParsedInt(parsed, name, min, max, adjustments);
};

/**
 * Parse boolean query flag (`1`/`true` → true, `0`/`false` → false, else null).
 */
const parseBooleanFlag = (raw: string): boolean | null => {
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') return true;
  if (normalized === '0' || normalized === 'false') return false;
  return null;
};

/**
 * Normalize raw query params into clamped integers + whitelisted fit + gravity + enlarge,
 * folding DPR into canonical pixel dimensions, and record any adjustments made during
 * normalization for diagnostic headers.
 *
 * - non-numeric / empty  → parameter dropped (treated as "not requested")
 * - numeric but out of range → clamped to the nearest bound (intent preserved)
 * - `dpr` → positive decimal clamped to [1, 4], folded into `w`/`h` before [16, 4096] clamping,
 *   dropped when both `w` and `h` are absent, default `1` omitted
 * - `g` / `gravity` → 9 imgproxy directional codes normalized to `g`, default `ce` omitted,
 *   dropped when dimensions are absent or `fit` is not `cover`
 * - `fit` / `enlarge` without `w` or `h` → dropped (no resize target to apply to)
 * - `q` alone is preserved so quality-only WebP re-encoding works cleanly
 */
export const normalizeTransformParamsWithMeta = (
  params: URLSearchParams,
): NormalizedTransformResult => {
  const out: TransformParams = {};
  const adjustments: string[] = [];

  const rawW = params.get('w');
  const parsedW = rawW !== null ? parseDecimal(rawW) : null;
  if (rawW !== null && parsedW === null) {
    adjustments.push('w:dropped');
  }

  const rawH = params.get('h');
  const parsedH = rawH !== null ? parseDecimal(rawH) : null;
  if (rawH !== null && parsedH === null) {
    adjustments.push('h:dropped');
  }

  const hasDims = parsedW !== null || parsedH !== null;
  const hasBothDims = parsedW !== null && parsedH !== null;

  let dpr = 1;
  let dprAdjustment: string | null = null;
  const rawDpr = params.get('dpr');
  if (rawDpr !== null) {
    const parsedDpr = parseDecimal(rawDpr);
    if (parsedDpr === null || parsedDpr <= 0) {
      dprAdjustment = 'dpr:dropped';
    } else if (!hasDims) {
      dprAdjustment = 'dpr:dropped(no-dims)';
    } else if (parsedDpr < MIN_DPR || parsedDpr > MAX_DPR) {
      dpr = Math.min(MAX_DPR, Math.max(MIN_DPR, parsedDpr));
      dprAdjustment = `dpr:clamped=${dpr}`;
    } else {
      dpr = parsedDpr;
    }
  }

  if (parsedW !== null) {
    out.w = clampParsedInt(parsedW * dpr, 'w', MIN_DIM, MAX_DIM, adjustments);
  }
  if (parsedH !== null) {
    out.h = clampParsedInt(parsedH * dpr, 'h', MIN_DIM, MAX_DIM, adjustments);
  }

  const q = parseClampedInt(params, 'q', MIN_QUALITY, MAX_QUALITY, adjustments);
  if (q !== undefined) out.q = q;

  const rawFit = params.get('fit');
  if (rawFit !== null) {
    const fit = rawFit.trim().toLowerCase();
    if (!(ALLOWED_FITS as readonly string[]).includes(fit)) {
      adjustments.push('fit:dropped');
    } else if (!hasDims) {
      adjustments.push('fit:dropped(no-dims)');
    } else {
      out.fit = fit as FitMode;
    }
  }

  const effectiveFit: FitMode = out.fit ?? 'cover';
  const rawGravity = params.get('g') !== null ? params.get('g') : params.get('gravity');
  if (rawGravity !== null) {
    const gravity = rawGravity.trim().toLowerCase();
    if (!(ALLOWED_GRAVITIES as readonly string[]).includes(gravity)) {
      adjustments.push('g:dropped');
    } else if (!hasBothDims) {
      adjustments.push('g:dropped(no-dims)');
    } else if (effectiveFit !== 'cover') {
      adjustments.push('g:dropped(fit)');
    } else if (gravity !== 'ce') {
      out.g = gravity as Gravity;
    }
  }

  const rawEnlarge = params.get('enlarge');
  if (rawEnlarge !== null) {
    const parsed = parseBooleanFlag(rawEnlarge);
    if (parsed === null) {
      adjustments.push('enlarge:dropped');
    } else if (!hasDims) {
      adjustments.push('enlarge:dropped(no-dims)');
    } else if (parsed) {
      out.enlarge = true;
    }
  }

  if (dprAdjustment !== null) {
    adjustments.push(dprAdjustment);
  }

  // Static-frame opt-in for animated WebP: canonical `page=0`, with `frame=1` accepted as an alias.
  const hasAnyTransform = hasDims || out.q !== undefined;
  const rawPage = params.get('page');
  const rawFrame = params.get('frame');
  if (rawPage !== null) {
    const parsedPage = parseDecimal(rawPage);
    if (parsedPage !== 0) {
      adjustments.push('page:dropped');
    } else if (!hasAnyTransform) {
      adjustments.push('page:dropped(no-transform)');
    } else {
      out.page = 0;
    }
  } else if (rawFrame !== null) {
    const parsedFrame = parseDecimal(rawFrame);
    if (parsedFrame !== 1) {
      adjustments.push('frame:dropped');
    } else if (!hasAnyTransform) {
      adjustments.push('frame:dropped(no-transform)');
    } else {
      out.page = 0;
    }
  }

  return { params: out, adjustments };
};

/** Format normalization adjustments for the `X-Transform-Adjusted` header. */
export const formatTransformAdjustments = (adjustments: readonly string[]): string | null =>
  adjustments.length > 0 ? adjustments.join(', ') : null;

/**
 * Normalize raw query params into clamped integers + whitelisted fit + gravity + enlarge.
 */
export const normalizeTransformParams = (params: URLSearchParams): TransformParams =>
  normalizeTransformParamsWithMeta(params).params;

/**
 * Rebuild a canonical, ordered URLSearchParams from normalized values.
 * This is what feeds `r2Cache.generateKey`, the edge cache URL and the backend URL.
 */
export const toSearchParams = (transform: TransformParams): URLSearchParams => {
  const params = new URLSearchParams();
  if (transform.w !== undefined) params.set('w', String(transform.w));
  if (transform.h !== undefined) params.set('h', String(transform.h));
  if (transform.q !== undefined) params.set('q', String(transform.q));
  if (transform.fit !== undefined) params.set('fit', transform.fit);
  if (transform.g !== undefined) params.set('g', transform.g);
  if (transform.enlarge === true) params.set('enlarge', '1');
  if (transform.page !== undefined) params.set('page', String(transform.page));
  return params;
};

/** True when at least one transform survives normalization. */
export const hasTransformParams = (transform: TransformParams): boolean =>
  transform.w !== undefined ||
  transform.h !== undefined ||
  transform.q !== undefined ||
  transform.fit !== undefined ||
  transform.g !== undefined ||
  transform.enlarge === true;

/**
 * Canonical variant URL: edge cache key + `cache_variants.variant_url`.
 * Built from the same normalized values as the R2 key, so the two never diverge.
 */
export const buildVariantUrl = (reqUrl: URL, transform: TransformParams): string => {
  const canonicalPath = normalizePath(reqUrl.pathname) || reqUrl.pathname;
  const url = new URL(canonicalPath, reqUrl.origin);
  for (const [k, v] of toSearchParams(transform)) url.searchParams.set(k, v);
  return url.toString();
};
