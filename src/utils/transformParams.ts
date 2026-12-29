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

export interface TransformParams {
  w?: number;
  h?: number;
  q?: number;
  fit?: FitMode;
  enlarge?: boolean;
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
 * Normalize raw query params into clamped integers + whitelisted fit + enlarge,
 * and record any adjustments made during normalization for diagnostic headers.
 *
 * - non-numeric / empty  → parameter dropped (treated as "not requested")
 * - numeric but out of range → clamped to the nearest bound (intent preserved)
 * - `fit` / `enlarge` without `w` or `h` → dropped (no resize target to apply to)
 * - `q` alone is preserved so quality-only WebP re-encoding works cleanly
 */
export const normalizeTransformParamsWithMeta = (
  params: URLSearchParams,
): NormalizedTransformResult => {
  const out: TransformParams = {};
  const adjustments: string[] = [];

  const rawW = params.get('w');
  if (rawW !== null) {
    const w = parseDecimal(rawW);
    if (w === null) {
      adjustments.push('w:dropped');
    } else {
      const clamped = clampRound(w, MIN_DIM, MAX_DIM);
      out.w = clamped;
      if (w < MIN_DIM || w > MAX_DIM) {
        adjustments.push(`w:clamped=${clamped}`);
      } else if (Math.round(w) !== w) {
        adjustments.push(`w:rounded=${clamped}`);
      }
    }
  }

  const rawH = params.get('h');
  if (rawH !== null) {
    const h = parseDecimal(rawH);
    if (h === null) {
      adjustments.push('h:dropped');
    } else {
      const clamped = clampRound(h, MIN_DIM, MAX_DIM);
      out.h = clamped;
      if (h < MIN_DIM || h > MAX_DIM) {
        adjustments.push(`h:clamped=${clamped}`);
      } else if (Math.round(h) !== h) {
        adjustments.push(`h:rounded=${clamped}`);
      }
    }
  }

  const rawQ = params.get('q');
  if (rawQ !== null) {
    const q = parseDecimal(rawQ);
    if (q === null) {
      adjustments.push('q:dropped');
    } else {
      const clamped = clampRound(q, MIN_QUALITY, MAX_QUALITY);
      out.q = clamped;
      if (q < MIN_QUALITY || q > MAX_QUALITY) {
        adjustments.push(`q:clamped=${clamped}`);
      } else if (Math.round(q) !== q) {
        adjustments.push(`q:rounded=${clamped}`);
      }
    }
  }

  const hasDims = out.w !== undefined || out.h !== undefined;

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

  return { params: out, adjustments };
};

/** Format normalization adjustments for the `X-Transform-Adjusted` header. */
export const formatTransformAdjustments = (adjustments: readonly string[]): string | null =>
  adjustments.length > 0 ? adjustments.join(', ') : null;

/**
 * Normalize raw query params into clamped integers + whitelisted fit + enlarge.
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
  if (transform.enlarge === true) params.set('enlarge', '1');
  return params;
};

/** True when at least one transform survives normalization. */
export const hasTransformParams = (transform: TransformParams): boolean =>
  transform.w !== undefined ||
  transform.h !== undefined ||
  transform.q !== undefined ||
  transform.fit !== undefined ||
  transform.enlarge === true;

/**
 * Canonical variant URL: edge cache key + `cache_variants.variant_url`.
 * Built from the same normalized values as the R2 key, so the two never diverge.
 */
export const buildVariantUrl = (reqUrl: URL, transform: TransformParams): string => {
  const url = new URL(reqUrl.pathname, reqUrl.origin);
  for (const [k, v] of toSearchParams(transform)) url.searchParams.set(k, v);
  return url.toString();
};
