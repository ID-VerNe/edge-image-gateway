import { describe, it, expect } from 'vitest';
import { normalizePath } from '../../src/utils/path';

describe('Security Utilities & Protections', () => {
  describe('normalizePath Path Traversal Protections', () => {
    it('拒绝包含 .. 的路径', () => {
      expect(normalizePath('/foo/../bar')).toBeNull();
      expect(normalizePath('../etc/passwd')).toBeNull();
      expect(normalizePath('foo/bar/..')).toBeNull();
    });

    it('拒绝包含 . 或 .. 路径段（含编码与反斜杠形式）', () => {
      expect(normalizePath('/./private/canary.png')).toBeNull();
      expect(normalizePath('/%2e/private/canary.png')).toBeNull();
      expect(normalizePath('/%2E/private/canary.png')).toBeNull();
      expect(normalizePath('/%252e/private/canary.png')).toBeNull();
      expect(normalizePath('/.%2fprivate/canary.png')).toBeNull();
      expect(normalizePath('/\\.\\private/canary.png')).toBeNull();
      expect(normalizePath('/private/.')).toBeNull();
      expect(normalizePath('/private/%252e/file.png')).toBeNull();
      expect(normalizePath('/.')).toBeNull();
      expect(normalizePath('.')).toBeNull();
      expect(normalizePath('/%252e/draft/secret.png')).toBeNull();
      expect(normalizePath('/%252e/raw/secret.png')).toBeNull();
    });

    it('正确规范化合法路径并保留文件名中的点号', () => {
      expect(normalizePath('foo/bar')).toBe('/foo/bar');
      expect(normalizePath('//foo///bar/')).toBe('/foo/bar');
      expect(normalizePath('/')).toBe('/');
      expect(normalizePath('/public/my.image.png')).toBe('/public/my.image.png');
      expect(normalizePath('/public/v1.2.webp')).toBe('/public/v1.2.webp');
      expect(normalizePath('/public/.hidden')).toBe('/public/.hidden');
    });
  });
});
