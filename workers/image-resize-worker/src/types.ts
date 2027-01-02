/**
 * Image Resize Worker — types
 *
 * Internal Worker, invoked by img-proxy via service binding.
 * No outbound bindings of its own.
 */
export interface Env {
  /**
   * Shared secret used to authenticate requests. img-proxy injects this
   * as `X-Api-Key` on service-binding calls; the public route
   * (resize.img.yuuverne.site) must present the same key.
   */
  RESIZE_API_KEY?: string;
  /**
   * Explicit local-dev bypass flag ('true' or '1'). When RESIZE_API_KEY is
   * unset, requests fail closed unless this flag is explicitly enabled.
   */
  ALLOW_UNAUTHENTICATED_DEV?: string;
}

export type InputFormat = 'jpeg' | 'png' | 'webp';

export type FitMode = 'cover' | 'contain' | 'fill' | 'inside';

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

export type ResizeFilter = 'box' | 'hamming' | 'lanczos2' | 'lanczos3' | 'mks2013';

export interface ResizeRequest {
  /** Source image bytes (raw JPEG/PNG). */
  image: ArrayBuffer | Uint8Array;
  /** Source format hint. If omitted, detected from magic bytes. */
  format?: InputFormat;
  /** Target width. At least one of width, height, quality, or lossless required. */
  width?: number;
  /** Target height. Omit to preserve aspect ratio. */
  height?: number;
  /** WebP quality 1-100. Default 80. Ignored when lossless=true. */
  quality?: number;
  /** Scaling mode. Default 'cover'. */
  fit?: FitMode;
  /** Crop gravity anchor for fit=cover. Default 'ce'. */
  gravity?: Gravity | string;
  /** Device pixel ratio multiplier (> 0). Default 1. */
  dpr?: number;
  /** Allow upscaling beyond source dimensions. Default false. */
  enlarge?: boolean;
  /** Resampling filter. Default 'lanczos3'. */
  filter?: ResizeFilter;
  /** Lossless WebP output. Default false. */
  lossless?: boolean;
  /** Unsharp mask amount 0-100. 0 disables. Default 0. */
  unsharpAmount?: number;
  /** Unsharp radius in px. Default 0.6. */
  unsharpRadius?: number;
  /** Unsharp threshold 0-255. Default 0. */
  unsharpThreshold?: number;
  /** Static-frame extraction opt-in for animated WebP (0 = first frame). */
  page?: number;
}

export interface DecodedImage {
  data: Uint8Array; // RGBA, 4 bytes/pixel
  width: number;
  height: number;
}
