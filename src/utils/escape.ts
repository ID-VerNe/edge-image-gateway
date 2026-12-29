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
