import { describe, it, expect } from 'vitest';
import { PARTIALS } from '../../src/routes/admin/partials';
import { FILE_ACTIONS } from '../../src/routes/admin/scripts/actions/fileActions';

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
});
