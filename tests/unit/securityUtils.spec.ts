import { describe, it, expect } from 'vitest';
import { normalizePath } from '../../src/utils/path';

describe('Security Utilities & Protections', () => {
  describe('normalizePath Path Traversal Protections', () => {
    it('拒绝包含 .. 的路径', () => {
      expect(normalizePath('/foo/../bar')).toBeNull();
      expect(normalizePath('../etc/passwd')).toBeNull();
      expect(normalizePath('foo/bar/..')).toBeNull();
    });

    it('正确规范化合法路径', () => {
      expect(normalizePath('foo/bar')).toBe('/foo/bar');
      expect(normalizePath('//foo///bar/')).toBe('/foo/bar');
      expect(normalizePath('/')).toBe('/');
    });
  });
});
