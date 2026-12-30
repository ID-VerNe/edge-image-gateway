import { describe, it, expect } from 'vitest';
import { PARTIALS } from '../../src/routes/admin/partials';
import { FILE_ACTIONS } from '../../src/routes/admin/scripts/actions/fileActions';
import { EVENTS } from '../../src/routes/admin/scripts/events';
import { normalizeTransformParams, toSearchParams } from '../../src/utils/transformParams';

const loadBuildResizedImageUrl = () => {
  const fn = new Function(
    `
      ${FILE_ACTIONS}
      return { buildResizedImageUrl };
    `,
  );
  return fn().buildResizedImageUrl as (baseUrl: string, opts?: Record<string, unknown>) => string;
};

describe('Admin Lightbox Modern DOM APIs', () => {
  it('passes this explicitly to generateSignedUrlForLightbox in partials.ts', () => {
    expect(PARTIALS.modals).toContain('onclick="generateSignedUrlForLightbox(this)"');
    expect(PARTIALS.modals).not.toContain('onclick="generateSignedUrlForLightbox()"');
  });

  it('accepts btn parameter in generateSignedUrlForLightbox and avoids implicit global event.target', () => {
    expect(FILE_ACTIONS).toContain('async function generateSignedUrlForLightbox(btn)');
    expect(FILE_ACTIONS).not.toContain('event.target');
  });

  it('disables #btn-copy-signed when opening a new file in openLightbox', () => {
    expect(FILE_ACTIONS).toContain("document.getElementById('btn-copy-signed')");
    expect(FILE_ACTIONS).toContain('copySignedBtn.disabled = true');
  });

  it('uses async navigator.clipboard.writeText with error handling in copySignedUrlFromLightbox and removes execCommand', () => {
    expect(FILE_ACTIONS).toContain('async function copySignedUrlFromLightbox()');
    expect(FILE_ACTIONS).toContain('await navigator.clipboard.writeText(input.value)');
    expect(FILE_ACTIONS).toContain("showToast('Signed URL Copied')");
    expect(FILE_ACTIONS).toContain("showToast('Failed to copy')");
    expect(FILE_ACTIONS).not.toContain('execCommand');
  });

  it('renders lightbox loading/error states, prev/next navigation buttons, counter, and ArrowLeft/ArrowRight shortcuts', () => {
    expect(PARTIALS.modals).toContain('id="lightbox-loading"');
    expect(PARTIALS.modals).toContain('id="lightbox-error"');
    expect(PARTIALS.modals).toContain('id="lightbox-prev"');
    expect(PARTIALS.modals).toContain('id="lightbox-next"');
    expect(PARTIALS.modals).toContain('id="lightbox-counter"');
    expect(FILE_ACTIONS).toContain('function navigateLightbox(delta)');
    expect(FILE_ACTIONS).toContain('function retryLightboxImage()');
    expect(FILE_ACTIONS).toContain('if (currentLightboxPath !== p) return;');
    expect(EVENTS).toContain("e.key === 'ArrowLeft'");
    expect(EVENTS).toContain("e.key === 'ArrowRight'");
  });

  it('renders metadata strip, Download button, and interactive Resize Query Builder controls', () => {
    expect(PARTIALS.modals).toContain('id="lightbox-download"');
    expect(PARTIALS.modals).toContain('id="lightbox-meta"');
    expect(PARTIALS.modals).toContain('id="lightbox-meta-dims"');
    expect(PARTIALS.modals).toContain('id="lightbox-meta-size"');
    expect(PARTIALS.modals).toContain('id="lightbox-meta-format"');
    expect(PARTIALS.modals).toContain('id="lightbox-resize-builder"');
    for (const preset of ['Original', '320w', '640w', '1280w', '1920w']) {
      expect(PARTIALS.modals).toContain(preset);
    }
    for (const id of [
      'resize-w',
      'resize-h',
      'resize-q',
      'resize-fit',
      'resize-enlarge',
      'btn-resize-reset',
    ]) {
      expect(PARTIALS.modals).toContain(`id="${id}"`);
    }
    expect(EVENTS).toContain("getElementById('lightbox-resize-builder')");
    expect(EVENTS).toContain("if (lb && (lb.open || lb.hasAttribute('open')) && !editable)");
  });

  it('builds canonical resized URLs matching src/utils/transformParams.ts normalization rules', () => {
    const buildResizedImageUrl = loadBuildResizedImageUrl();
    const base = 'https://img.example.test/photos/cat.webp';

    const cases: Array<Record<string, unknown>> = [
      {},
      { w: '640' },
      { w: '1280', h: '720', q: '85', fit: 'cover', enlarge: true },
      // Clamping out-of-range values
      { w: '4', h: '9999', q: '0', fit: 'contain', enlarge: false },
      { w: '640.6', q: '150', fit: 'fill', enlarge: true },
      // Omit fit & enlarge when neither w nor h is set
      { q: '80', fit: 'cover', enlarge: true },
      { fit: 'inside', enlarge: true },
    ];

    for (const opts of cases) {
      const sp = new URLSearchParams();
      if (opts.w !== undefined) sp.set('w', String(opts.w));
      if (opts.h !== undefined) sp.set('h', String(opts.h));
      if (opts.q !== undefined) sp.set('q', String(opts.q));
      if (opts.fit !== undefined) sp.set('fit', String(opts.fit));
      if (opts.enlarge !== undefined) sp.set('enlarge', opts.enlarge ? '1' : '0');

      const expectedQs = toSearchParams(normalizeTransformParams(sp)).toString();
      const expectedUrl = expectedQs ? `${base}?${expectedQs}` : base;
      expect(buildResizedImageUrl(base, opts)).toBe(expectedUrl);
    }
  });
});
