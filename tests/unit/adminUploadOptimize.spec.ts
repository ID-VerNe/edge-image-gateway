import { describe, it, expect } from 'vitest';
import { PARTIALS } from '../../src/routes/admin/partials';
import { STATE } from '../../src/routes/admin/scripts/state';
import { EVENTS } from '../../src/routes/admin/scripts/events';

const loadUploadHelpers = (initialOptimize = false) => {
  const storage = new Map<string, string>();
  if (initialOptimize) storage.set('gateway_upload_optimize', 'true');
  const attrs: Record<string, string> = {};
  const classes = new Set<string>();
  const announcements: string[] = [];

  const mockBtn = {
    setAttribute: (k: string, v: string) => {
      attrs[k] = v;
    },
    classList: {
      toggle: (cls: string, force: boolean) => {
        if (force) classes.add(cls);
        else classes.delete(cls);
      },
    },
  };

  const mockDocument = {
    addEventListener: () => {},
    getElementById: (id: string) => (id === 'toggle-optimize-btn' ? mockBtn : null),
  };

  const mockLocalStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
  };

  const fn = new Function(
    'document',
    'localStorage',
    'window',
    'init',
    'announceStatus',
    'formatBytes',
    `
      ${STATE}
      ${EVENTS}
      return {
        getUploadOptimize: () => uploadOptimize,
        toggleUploadOptimize,
        updateUploadOptimizeButton,
        getFileExtension,
        replaceExtensionWithWebp,
        computeTargetDimensions,
        validateUploadFile,
        optimizeImageFile,
      };
    `,
  );

  const api = fn(
    mockDocument,
    mockLocalStorage,
    { location: { origin: 'https://img.example.test' } },
    () => {},
    (msg: string) => announcements.push(msg),
    (b: number) => `${b} Bytes`,
  );

  return { api, storage, attrs, classes, announcements };
};

describe('Admin Client Pre-Validation & Inline WebP Compression Toggle', () => {
  it('renders accept attribute with 10 allowed extensions on #fileInput and Optimize (WebP) toggle in toolbar', () => {
    expect(PARTIALS.modals).toContain(
      'id="fileInput" accept=".png,.jpg,.jpeg,.gif,.webp,.avif,.svg,.bmp,.ico,.tiff"',
    );
    expect(PARTIALS.mainFiles).toContain('id="toggle-optimize-btn"');
    expect(PARTIALS.mainFiles).toContain('aria-pressed="false"');
    expect(PARTIALS.mainFiles).toContain('Optimize (WebP)');
    expect(STATE).toContain("localStorage.getItem('gateway_upload_optimize')");
  });

  it('persists Optimize (WebP) toggle state in localStorage and updates aria-pressed', () => {
    const { api, storage, attrs, classes, announcements } = loadUploadHelpers(false);
    expect(api.getUploadOptimize()).toBe(false);

    api.toggleUploadOptimize();
    expect(api.getUploadOptimize()).toBe(true);
    expect(storage.get('gateway_upload_optimize')).toBe('true');
    expect(attrs['aria-pressed']).toBe('true');
    expect(classes.has('is-active')).toBe(true);
    expect(announcements.at(-1)).toContain('enabled');

    api.toggleUploadOptimize();
    expect(api.getUploadOptimize()).toBe(false);
    expect(storage.get('gateway_upload_optimize')).toBe('false');
    expect(attrs['aria-pressed']).toBe('false');
    expect(classes.has('is-active')).toBe(false);
  });

  it('validates allowed extensions and 25MB limit locally before network transfer', () => {
    const { api } = loadUploadHelpers(false);
    const over25MB = 26 * 1024 * 1024;

    expect(api.validateUploadFile({ name: 'photo.png', size: 1024 }, false)).toEqual({
      ok: true,
      ext: 'png',
    });
    expect(api.validateUploadFile({ name: 'malware.exe', size: 1024 }, true).ok).toBe(false);
    expect(api.validateUploadFile({ name: 'doc.pdf', size: 1024 }, false).ok).toBe(false);
    expect(api.validateUploadFile({ name: 'noext', size: 1024 }, false).ok).toBe(false);

    // Oversized file rejected immediately when optimization is off
    expect(api.validateUploadFile({ name: 'huge.png', size: over25MB }, false).ok).toBe(false);
    // Oversized non-compressible file rejected immediately even when optimization is on
    expect(api.validateUploadFile({ name: 'huge.gif', size: over25MB }, true).ok).toBe(false);
    expect(api.validateUploadFile({ name: 'huge.svg', size: over25MB }, true).ok).toBe(false);
    expect(api.validateUploadFile({ name: 'huge.avif', size: over25MB }, true).ok).toBe(false);
    // Oversized compressible raster file allowed to attempt WebP compression first
    expect(api.validateUploadFile({ name: 'huge.png', size: over25MB }, true).ok).toBe(true);
  });

  it('computes aspect-ratio-preserving target dimensions within 8MP and 8000px per side', () => {
    const { api } = loadUploadHelpers(true);

    // Small image untouched
    expect(api.computeTargetDimensions(1920, 1080)).toEqual({
      width: 1920,
      height: 1080,
      resized: false,
    });

    // Exceeds 8MP (4000 x 3000 = 12MP)
    const down8mp = api.computeTargetDimensions(4000, 3000);
    expect(down8mp.resized).toBe(true);
    expect(down8mp.width * down8mp.height).toBeLessThanOrEqual(8_000_000);
    expect(down8mp.width / down8mp.height).toBeCloseTo(4000 / 3000, 2);

    // Exceeds 8000px side (10000 x 400 = 4MP, but width > 8000)
    const downSide = api.computeTargetDimensions(10000, 400);
    expect(downSide.resized).toBe(true);
    expect(downSide.width).toBeLessThanOrEqual(8000);
    expect(downSide.height).toBe(320);

    // Extension replacement
    expect(api.replaceExtensionWithWebp('photo.JPG')).toBe('photo.webp');
    expect(api.replaceExtensionWithWebp('my.holiday.png')).toBe('my.holiday.webp');
  });

  it('skips browser re-encoding for gif, svg, ico, and avif even when optimization is enabled', async () => {
    const { api } = loadUploadHelpers(true);
    for (const name of ['anim.gif', 'icon.svg', 'fav.ico', 'photo.avif']) {
      const mockFile = { name, size: 10_000 };
      const res = await api.optimizeImageFile(mockFile);
      expect(res.file).toBe(mockFile);
      expect(res.compressed).toBe(false);
      expect(res.savedBytes).toBe(0);
    }
  });
});
