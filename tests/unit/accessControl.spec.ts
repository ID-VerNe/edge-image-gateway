import { describe, it, expect } from 'vitest';
import {
  parseAllowedDomains,
  matchAllowedReferer,
  isStrictSignedPath,
  isAdminRoutePath,
  isAdminApiRoutePath,
} from '../../src/utils/accessControl';

describe('accessControl helpers', () => {
  describe('parseAllowedDomains', () => {
    it('returns empty array for undefined, empty, or whitespace/comma-only values', () => {
      expect(parseAllowedDomains(undefined)).toEqual([]);
      expect(parseAllowedDomains('')).toEqual([]);
      expect(parseAllowedDomains('   ')).toEqual([]);
      expect(parseAllowedDomains(', , ,')).toEqual([]);
    });

    it('trims, lowercases, and drops empty entries including trailing commas', () => {
      expect(parseAllowedDomains(' Example.COM , sub.Blog.org, localhost:5173 , ')).toEqual([
        'example.com',
        'sub.blog.org',
        'localhost:5173',
      ]);
    });
  });

  describe('matchAllowedReferer', () => {
    const domains = parseAllowedDomains('example.com, localhost:5173');

    it('matches exact domain, subdomains, and host:port', () => {
      expect(matchAllowedReferer('https://example.com/page', domains)).toBe('allowed');
      expect(matchAllowedReferer('https://cdn.example.com/img', domains)).toBe('allowed');
      expect(matchAllowedReferer('https://example.com:8443/page', domains)).toBe('allowed');
      expect(matchAllowedReferer('http://localhost:5173/app', domains)).toBe('allowed');
      expect(matchAllowedReferer('HTTPS://SUB.EXAMPLE.COM/path', domains)).toBe('allowed');
    });

    it('rejects disallowed domains, suffix spoofing, and mismatched ports', () => {
      expect(matchAllowedReferer('https://evil.test/page', domains)).toBe('disallowed');
      expect(matchAllowedReferer('https://notexample.com/page', domains)).toBe('disallowed');
      expect(matchAllowedReferer('http://localhost:5174/app', domains)).toBe('disallowed');
      expect(matchAllowedReferer('https://example.com/page', [])).toBe('disallowed');
    });

    it('returns invalid for malformed URLs', () => {
      expect(matchAllowedReferer('not-a-url', domains)).toBe('invalid');
      expect(matchAllowedReferer('', domains)).toBe('invalid');
      expect(matchAllowedReferer('://missing-scheme', domains)).toBe('invalid');
    });
  });

  describe('isStrictSignedPath', () => {
    it('identifies /private/, /draft/, and /raw/ prefixes', () => {
      expect(isStrictSignedPath('/private/a.png')).toBe(true);
      expect(isStrictSignedPath('/draft/sub/b.jpg')).toBe(true);
      expect(isStrictSignedPath('/raw/c.webp')).toBe(true);
    });

    it('returns false for non-strict paths or partial prefix matches without trailing slash', () => {
      expect(isStrictSignedPath('/public/a.png')).toBe(false);
      expect(isStrictSignedPath('/private')).toBe(false);
      expect(isStrictSignedPath('/private-docs/a.png')).toBe(false);
      expect(isStrictSignedPath('/drafts/a.png')).toBe(false);
      expect(isStrictSignedPath('/rawdata/a.png')).toBe(false);
    });
  });

  describe('isAdminRoutePath', () => {
    it('matches exact /admin and /admin/* paths', () => {
      expect(isAdminRoutePath('/admin')).toBe(true);
      expect(isAdminRoutePath('/admin/')).toBe(true);
      expect(isAdminRoutePath('/admin/assets/app.js')).toBe(true);
      expect(isAdminRoutePath('/admin/api/stats')).toBe(true);
    });

    it('rejects non-admin paths sharing the /admin prefix', () => {
      expect(isAdminRoutePath('/admin-probe.png')).toBe(false);
      expect(isAdminRoutePath('/admin_backup/secret.png')).toBe(false);
      expect(isAdminRoutePath('/administrator')).toBe(false);
      expect(isAdminRoutePath('/public/admin')).toBe(false);
    });
  });

  describe('isAdminApiRoutePath', () => {
    it('matches exact /admin/api and /admin/api/* paths', () => {
      expect(isAdminApiRoutePath('/admin/api')).toBe(true);
      expect(isAdminApiRoutePath('/admin/api/')).toBe(true);
      expect(isAdminApiRoutePath('/admin/api/stats')).toBe(true);
    });

    it('rejects non-API admin paths or prefix lookalikes', () => {
      expect(isAdminApiRoutePath('/admin')).toBe(false);
      expect(isAdminApiRoutePath('/admin/assets/app.js')).toBe(false);
      expect(isAdminApiRoutePath('/admin/api-docs')).toBe(false);
      expect(isAdminApiRoutePath('/admin-api/stats')).toBe(false);
    });
  });
});
