/**
 * Server-side utilities for safe HTML / JS string interpolation.
 * Use in admin.ts, partials.ts, and all admin script template generators.
 */

/**
 * Escape a string for safe insertion into HTML text content or attributes.
 * Converts & " ' < > to their HTML entities.
 */
export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const strictEncodeURIComponent = (str: string): string =>
  encodeURIComponent(str).replace(/[!'()*~]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/**
 * Encode a string value for safe interpolation into a JavaScript string literal
 * that lives inside a single- or double-quoted HTML attribute.
 *
 * Uses RFC 3986 strict percent-encoding (encodeURIComponent plus `[!'()*~]`)
 * so single quotes and other unsafe characters are percent-encoded.
 * The receiving JS function must call decodeURIComponent on the argument.
 */
export function encodeJsAttr(str: string): string {
  return strictEncodeURIComponent(str);
}

/**
 * Encode a JSON-serializable value for safe use inside an inline JS context.
 * Uses RFC 3986 strict percent-encoding (including single quotes) and returns
 * a string ready for direct interpolation. The receiving side must
 * JSON.parse(decodeURIComponent(...)).
 */
export function encodeJsAttrJson(value: unknown): string {
  return strictEncodeURIComponent(JSON.stringify(value));
}