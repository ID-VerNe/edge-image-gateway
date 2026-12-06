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
 * Normalize raw query params into clamped integers + whitelisted fit.
 *
 * - non-numeric / empty  → parameter dropped (treated as "not requested")
 * - numeric but out of range → clamped to the nearest bound (intent preserved)
 */
export const normalizeTransformParams = (params: URLSearchParams): TransformParams => {
  const out: TransformParams = {};

  const w = parseDecimal(params.get('w'));
  if (w !== null) out.w = clampRound(w, MIN_DIM, MAX_DIM);

  const h = parseDecimal(params.get('h'));
  if (h !== null) out.h = clampRound(h, MIN_DIM, MAX_DIM);

  const q = parseDecimal(params.get('q'));
  if (q !== null) out.q = clampRound(q, MIN_QUALITY, MAX_QUALITY);

  const rawFit = params.get('fit');
  if (rawFit !== null) {
    const fit = rawFit.trim().toLowerCase();
    if ((ALLOWED_FITS as readonly string[]).includes(fit)) out.fit = fit as FitMode;
  }

  return out;
};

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
  return params;
};

/** True when at least one transform survives normalization. */
export const hasTransformParams = (transform: TransformParams): boolean =>
  transform.w !== undefined ||
  transform.h !== undefined ||
  transform.q !== undefined ||
  transform.fit !== undefined;

/**
 * Canonical variant URL: edge cache key + `cache_variants.variant_url`.
 * Built from the same normalized values as the R2 key, so the two never diverge.
 */
export const buildVariantUrl = (reqUrl: URL, transform: TransformParams): string => {
  const url = new URL(reqUrl.pathname, reqUrl.origin);
  for (const [k, v] of toSearchParams(transform)) url.searchParams.set(k, v);
  return url.toString();
};
