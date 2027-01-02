import { describe, it, expect } from 'vitest';
import {
  normalizeTransformParams,
  normalizeTransformParamsWithMeta,
  formatTransformAdjustments,
  toSearchParams,
  hasTransformParams,
  buildVariantUrl,
  MIN_DIM,
  MAX_DIM,
  MIN_QUALITY,
  MAX_QUALITY,
  ALLOWED_FITS,
  ALLOWED_GRAVITIES,
  MIN_DPR,
  MAX_DPR,
} from '../../src/utils/transformParams';
import { r2Cache } from '../../src/utils/r2Cache';

const norm = (qs: string) => normalizeTransformParams(new URLSearchParams(qs));
const normMeta = (qs: string) => normalizeTransformParamsWithMeta(new URLSearchParams(qs));

describe('transformParams 归一化与 clamp (#11)', () => {
  it('clamp w/h 到 [16, 4096] 并取整', () => {
    expect(norm('w=1').w).toBe(16);
    expect(norm('w=1').w).toBe(MIN_DIM);
    expect(norm('w=99999').w).toBe(MAX_DIM);
    expect(norm('h=2').h).toBe(16);
    expect(norm('h=99999').h).toBe(4096);
    expect(norm('w=100.6').w).toBe(101);
    expect(norm('w=16').w).toBe(16);
    expect(norm('w=4096').w).toBe(4096);
    expect(norm('w=2048').w).toBe(2048);
  });

  it('数值越界（0 / 负数）收敛到边界而非丢弃', () => {
    expect(norm('w=0').w).toBe(16);
    expect(norm('w=-10').w).toBe(16);
    expect(norm('q=0').q).toBe(1);
    expect(norm('q=-3').q).toBe(1);
  });

  it('clamp q 到 [1, 100]', () => {
    expect(norm('q=0').q).toBe(MIN_QUALITY);
    expect(norm('q=101').q).toBe(MAX_QUALITY);
    expect(norm('q=75').q).toBe(75);
    expect(norm('q=99.6').q).toBe(100);
  });

  it('非法（非数字）参数被丢弃，不透传后端', () => {
    for (const qs of [
      'w=abc',
      'w=',
      'w=12px',
      'w=0x10',
      'w=1e3',
      'w=Infinity',
      'h=NaN',
      'q=high',
    ]) {
      const t = norm(qs);
      expect(t).toEqual({});
      expect(hasTransformParams(t)).toBe(false);
    }
  });

  it('fit 只放行后端支持的枚举，且无 w/h 时被丢弃', () => {
    for (const fit of ALLOWED_FITS) {
      expect(norm(`w=100&fit=${fit}`).fit).toBe(fit);
      // 无尺寸时丢弃孤立 fit
      expect(norm(`fit=${fit}`)).toEqual({});
      expect(hasTransformParams(norm(`fit=${fit}`))).toBe(false);
    }
    expect(norm('w=100&fit=bogus')).toEqual({ w: 100 });
    // issue 建议里的 outside 两个后端都不支持（会 422），不纳入白名单
    expect(norm('w=100&fit=outside')).toEqual({ w: 100 });
    expect(norm('w=100&fit=COVER').fit).toBe('cover');
  });

  it('支持纯质量参数 ?q=80，同时丢弃孤立 fit/enlarge', () => {
    expect(norm('q=80')).toEqual({ q: 80 });
    expect(hasTransformParams(norm('q=80'))).toBe(true);
    expect(toSearchParams(norm('q=80')).toString()).toBe('q=80');

    expect(norm('q=80&fit=inside&enlarge=1')).toEqual({ q: 80 });
    expect(hasTransformParams(norm('q=80&fit=inside&enlarge=1'))).toBe(true);
  });

  it('enlarge 仅在有尺寸且为 1/true 时保留并序列化为 enlarge=1', () => {
    expect(norm('w=300&enlarge=1')).toEqual({ w: 300, enlarge: true });
    expect(norm('w=300&enlarge=true')).toEqual({ w: 300, enlarge: true });
    expect(norm('w=300&enlarge=TRUE')).toEqual({ w: 300, enlarge: true });
    expect(toSearchParams(norm('w=300&enlarge=true')).toString()).toBe('w=300&enlarge=1');

    expect(norm('w=300&enlarge=0')).toEqual({ w: 300 });
    expect(norm('w=300&enlarge=false')).toEqual({ w: 300 });
    expect(norm('w=300&enlarge=yes')).toEqual({ w: 300 });
    expect(toSearchParams(norm('w=300&enlarge=0')).toString()).toBe('w=300');

    // 无尺寸时丢弃 enlarge
    expect(norm('enlarge=1')).toEqual({});
    expect(hasTransformParams(norm('enlarge=1'))).toBe(false);
  });

  it('toSearchParams 只输出存活参数，顺序稳定', () => {
    expect(norm('fit=cover&q=0&h=1&w=1')).toEqual({
      w: 16,
      h: 16,
      q: 1,
      fit: 'cover',
    });
    expect(toSearchParams(norm('fit=cover&q=0&h=1&w=1')).toString()).toBe(
      'w=16&h=16&q=1&fit=cover',
    );
    expect(toSearchParams(norm('enlarge=true&fit=cover&q=80&h=200&w=300')).toString()).toBe(
      'w=300&h=200&q=80&fit=cover&enlarge=1',
    );
    expect(toSearchParams(norm('w=abc')).toString()).toBe('');
  });

  it('无变换参数时 hasTransformParams 为 false', () => {
    expect(hasTransformParams(norm(''))).toBe(false);
    expect(hasTransformParams(norm('w=800'))).toBe(true);
    expect(hasTransformParams(norm('q=80'))).toBe(true);
    expect(hasTransformParams(norm('fit=inside'))).toBe(false);
  });

  it('normalizeTransformParamsWithMeta 记录收敛/取整/丢弃诊断信息', () => {
    expect(normMeta('w=300&h=200&q=80&fit=cover&enlarge=1').adjustments).toEqual([]);
    expect(formatTransformAdjustments(normMeta('w=300').adjustments)).toBeNull();

    const clamped = normMeta('w=99999&h=1&q=0&fit=crop&enlarge=maybe');
    expect(clamped.params).toEqual({ w: 4096, h: 16, q: 1 });
    expect(clamped.adjustments).toEqual([
      'w:clamped=4096',
      'h:clamped=16',
      'q:clamped=1',
      'fit:dropped',
      'enlarge:dropped',
    ]);
    expect(formatTransformAdjustments(clamped.adjustments)).toBe(
      'w:clamped=4096, h:clamped=16, q:clamped=1, fit:dropped, enlarge:dropped',
    );

    const orphaned = normMeta('w=abc&fit=inside&enlarge=1');
    expect(orphaned.params).toEqual({});
    expect(orphaned.adjustments).toEqual([
      'w:dropped',
      'fit:dropped(no-dims)',
      'enlarge:dropped(no-dims)',
    ]);

    const rounded = normMeta('w=100.6&h=200.4&q=80.4');
    expect(rounded.params).toEqual({ w: 101, h: 200, q: 80 });
    expect(rounded.adjustments).toEqual(['w:rounded=101', 'h:rounded=200', 'q:rounded=80']);

    const droppedH = normMeta('h=not-a-number');
    expect(droppedH.params).toEqual({});
    expect(droppedH.adjustments).toEqual(['h:dropped']);

    // Out-of-range decimals must record clamped (not rounded)
    const outOfRangeDecimals = normMeta('w=15.6&h=4096.4&q=0.6');
    expect(outOfRangeDecimals.params).toEqual({ w: 16, h: 4096, q: 1 });
    expect(outOfRangeDecimals.adjustments).toEqual([
      'w:clamped=16',
      'h:clamped=4096',
      'q:clamped=1',
    ]);
  });
});

describe('clamp 后 key / URL / 后端参数一致 (#11)', () => {
  it('?w=1 与 ?w=16 收敛到同一个 R2 key', () => {
    const keyRaw = r2Cache.generateKey('/a.jpg', toSearchParams(norm('w=1')));
    const keyClamped = r2Cache.generateKey('/a.jpg', toSearchParams(norm('w=16')));
    expect(keyRaw).toBe(keyClamped);
    expect(keyRaw).toBe('v2/a.jpg?w=16');
  });

  it('非法参数不进入 R2 key', () => {
    // w=abc 全量丢弃 → 退化为无变换的原图 key
    expect(r2Cache.generateKey('/a.jpg', toSearchParams(norm('w=abc')))).toBe('v2/a.jpg');
    // 混合场景：只剩 q=1
    expect(r2Cache.generateKey('/a.jpg', toSearchParams(norm('w=abc&q=0&fit=bogus')))).toBe(
      'v2/a.jpg?q=1',
    );
  });

  it('变体 URL 的 query 与 R2 key 完全一致（同源保证，含 enlarge=1）', () => {
    const reqUrl = new URL(
      'https://img.example.com/a.jpg?w=1&h=99999&q=0&fit=bogus&enlarge=true&foo=bar',
    );
    const t = normalizeTransformParams(reqUrl.searchParams);
    const variantUrl = buildVariantUrl(reqUrl, t);
    const key = r2Cache.generateKey('/a.jpg', toSearchParams(t));

    // 非变换参数不进入缓存 key，被丢弃的非法值同样不进入
    expect(variantUrl).toBe('https://img.example.com/a.jpg?w=16&h=4096&q=1&enlarge=1');

    const keyQuery = key
      .slice(key.indexOf('?') + 1)
      .split('&')
      .sort();
    const urlQuery = new URL(variantUrl).searchParams;
    const urlPairs = [...urlQuery.entries()].map(([k, v]) => `${k}=${v}`).sort();
    expect(urlPairs).toEqual(keyQuery);
  });
});

describe('9-point directional gravity (g / gravity) & gateway-normalized DPR', () => {
  it('accepts all 9 imgproxy directional gravity codes under fit=cover and omits default ce', () => {
    expect(ALLOWED_GRAVITIES).toEqual([
      'ce',
      'no',
      'so',
      'ea',
      'we',
      'noea',
      'nowe',
      'soea',
      'sowe',
    ]);

    for (const g of ALLOWED_GRAVITIES) {
      const res = normMeta(`w=300&h=300&fit=cover&g=${g}`);
      expect(res.adjustments).toEqual([]);
      if (g === 'ce') {
        expect(res.params).toEqual({ w: 300, h: 300, fit: 'cover' });
        expect(toSearchParams(res.params).toString()).toBe('w=300&h=300&fit=cover');
      } else {
        expect(res.params).toEqual({ w: 300, h: 300, fit: 'cover', g });
        expect(toSearchParams(res.params).toString()).toBe(`w=300&h=300&fit=cover&g=${g}`);
      }
    }
  });

  it('normalizes gravity alias and case to canonical g, preferring g over gravity', () => {
    const alias = normMeta('w=300&h=300&fit=cover&gravity=NOEA');
    expect(alias.params).toEqual({ w: 300, h: 300, fit: 'cover', g: 'noea' });
    expect(alias.adjustments).toEqual([]);
    expect(toSearchParams(alias.params).toString()).toBe('w=300&h=300&fit=cover&g=noea');

    const defaultAlias = normMeta('w=300&h=300&fit=cover&gravity=CE');
    expect(defaultAlias.params).toEqual({ w: 300, h: 300, fit: 'cover' });
    expect(defaultAlias.adjustments).toEqual([]);

    const precedence = normMeta('w=300&h=300&fit=cover&g=no&gravity=so');
    expect(precedence.params).toEqual({ w: 300, h: 300, fit: 'cover', g: 'no' });
  });

  it('accepts gravity when fit is omitted with both w and h, drops unknown/single-dim/non-cover gravity', () => {
    const unknown = normMeta('w=300&h=300&fit=cover&g=sm');
    expect(unknown.params).toEqual({ w: 300, h: 300, fit: 'cover' });
    expect(unknown.adjustments).toEqual(['g:dropped']);

    const noDims = normMeta('g=no');
    expect(noDims.params).toEqual({});
    expect(noDims.adjustments).toEqual(['g:dropped(no-dims)']);

    // Single-dimension requests never crop, so gravity is dropped to avoid cache splits
    const singleW = normMeta('w=400&g=no');
    expect(singleW.params).toEqual({ w: 400 });
    expect(singleW.adjustments).toEqual(['g:dropped(no-dims)']);

    const singleHWithCover = normMeta('h=400&fit=cover&g=no');
    expect(singleHWithCover.params).toEqual({ h: 400, fit: 'cover' });
    expect(singleHWithCover.adjustments).toEqual(['g:dropped(no-dims)']);

    // Omitted fit defaults to cover on both backends, so gravity is preserved when both w & h are set
    const omittedFit = normMeta('w=300&h=300&g=no');
    expect(omittedFit.params).toEqual({ w: 300, h: 300, g: 'no' });
    expect(omittedFit.adjustments).toEqual([]);

    const omittedFitDefaultGravity = normMeta('w=300&h=300&g=ce');
    expect(omittedFitDefaultGravity.params).toEqual({ w: 300, h: 300 });
    expect(omittedFitDefaultGravity.adjustments).toEqual([]);

    for (const nonCoverFit of ['contain', 'inside', 'fill'] as const) {
      const res = normMeta(`w=300&h=300&fit=${nonCoverFit}&g=no`);
      expect(res.params).toEqual({ w: 300, h: 300, fit: nonCoverFit });
      expect(res.adjustments).toEqual(['g:dropped(fit)']);
    }

    // buildVariantUrl normalizes non-canonical paths to match purgeFileCache
    const nonCanonical = new URL('https://img.example.com//images//photo.jpg?w=400&h=400&g=no');
    expect(buildVariantUrl(nonCanonical, normalizeTransformParams(nonCanonical.searchParams))).toBe(
      'https://img.example.com/images/photo.jpg?w=400&h=400&g=no',
    );
  });

  it('scales w and h by dpr before clamping to [16, 4096], clamps dpr to [1, 4], and omits dpr=1', () => {
    expect(MIN_DPR).toBe(1);
    expect(MAX_DPR).toBe(4);

    // Basic Retina scaling
    const retina = normMeta('w=400&h=300&fit=cover&g=no&dpr=2');
    expect(retina.params).toEqual({ w: 800, h: 600, fit: 'cover', g: 'no' });
    expect(retina.adjustments).toEqual([]);
    expect(toSearchParams(retina.params).toString()).toBe('w=800&h=600&fit=cover&g=no');

    // Fractional DPR scaling with rounding
    const fractional = normMeta('w=333&dpr=1.5');
    expect(fractional.params).toEqual({ w: 500 });
    expect(fractional.adjustments).toEqual(['w:rounded=500']);

    // DPR multiplied before clamping (10 * 2 = 20 stays within [16, 4096]; 3000 * 2 = 6000 clamps to 4096)
    const minBeforeClamp = normMeta('w=10&dpr=2');
    expect(minBeforeClamp.params).toEqual({ w: 20 });
    expect(minBeforeClamp.adjustments).toEqual([]);

    const maxAfterScale = normMeta('w=3000&dpr=2');
    expect(maxAfterScale.params).toEqual({ w: 4096 });
    expect(maxAfterScale.adjustments).toEqual(['w:clamped=4096']);

    // Clamp dpr to [1, 4]
    const dprHigh = normMeta('w=400&dpr=6');
    expect(dprHigh.params).toEqual({ w: 1600 });
    expect(dprHigh.adjustments).toEqual(['dpr:clamped=4']);

    const dprLow = normMeta('w=400&dpr=0.5');
    expect(dprLow.params).toEqual({ w: 400 });
    expect(dprLow.adjustments).toEqual(['dpr:clamped=1']);

    // Default dpr=1 omitted cleanly without adjustments
    const dprDefault = normMeta('w=400&dpr=1');
    expect(dprDefault.params).toEqual({ w: 400 });
    expect(dprDefault.adjustments).toEqual([]);

    // Non-positive or invalid dpr dropped
    for (const bad of ['0', '-2', 'abc', '']) {
      const res = normMeta(`w=400&dpr=${bad}`);
      expect(res.params).toEqual({ w: 400 });
      expect(res.adjustments).toEqual(['dpr:dropped']);
    }

    // Orphaned dpr without dimensions dropped
    const noDims = normMeta('dpr=2');
    expect(noDims.params).toEqual({});
    expect(noDims.adjustments).toEqual(['dpr:dropped(no-dims)']);

    const qOnlyDpr = normMeta('q=80&dpr=2');
    expect(qOnlyDpr.params).toEqual({ q: 80 });
    expect(qOnlyDpr.adjustments).toEqual(['dpr:dropped(no-dims)']);
  });

  it('deduplicates ?w=400&dpr=2 with ?w=800 in R2 cache key and variant URL, preserving legacy keys', () => {
    const reqDpr = new URL('https://img.example.com/a.jpg?w=400&dpr=2');
    const reqPlain = new URL('https://img.example.com/a.jpg?w=800');
    const tDpr = normalizeTransformParams(reqDpr.searchParams);
    const tPlain = normalizeTransformParams(reqPlain.searchParams);

    expect(buildVariantUrl(reqDpr, tDpr)).toBe(buildVariantUrl(reqPlain, tPlain));
    expect(r2Cache.generateKey('/a.jpg', toSearchParams(tDpr))).toBe('v2/a.jpg?w=800');
    expect(r2Cache.generateKey('/a.jpg', toSearchParams(tPlain))).toBe('v2/a.jpg?w=800');

    // Legacy key compatibility: g=ce & dpr=1 produce exact existing R2 key and variant URL
    const reqLegacy = new URL('https://img.example.com/a.jpg?w=300&h=300&fit=cover');
    const reqDefaults = new URL('https://img.example.com/a.jpg?w=300&h=300&fit=cover&g=ce&dpr=1');
    const tLegacy = normalizeTransformParams(reqLegacy.searchParams);
    const tDefaults = normalizeTransformParams(reqDefaults.searchParams);

    expect(buildVariantUrl(reqDefaults, tDefaults)).toBe(buildVariantUrl(reqLegacy, tLegacy));
    expect(r2Cache.generateKey('/a.jpg', toSearchParams(tDefaults))).toBe(
      'v2/a.jpg?fit=cover&h=300&w=300',
    );
    expect(r2Cache.generateKey('/a.jpg', toSearchParams(tLegacy))).toBe(
      'v2/a.jpg?fit=cover&h=300&w=300',
    );

    // Non-default gravity enters R2 key and variant URL in alignment
    const reqGravity = new URL('https://img.example.com/a.jpg?w=400&h=300&fit=cover&g=no&dpr=2');
    const tGravity = normalizeTransformParams(reqGravity.searchParams);
    expect(buildVariantUrl(reqGravity, tGravity)).toBe(
      'https://img.example.com/a.jpg?w=800&h=600&fit=cover&g=no',
    );
    expect(r2Cache.generateKey('/a.jpg', toSearchParams(tGravity))).toBe(
      'v2/a.jpg?fit=cover&g=no&h=600&w=800',
    );
  });

  it('normalizes canonical page=0 and alias frame=1, dropping invalid or standalone values', () => {
    expect(normMeta('w=300&page=0')).toEqual({
      params: { w: 300, page: 0 },
      adjustments: [],
    });
    expect(normMeta('w=300&frame=1')).toEqual({
      params: { w: 300, page: 0 },
      adjustments: [],
    });
    expect(toSearchParams(norm('w=300&frame=1')).toString()).toBe('w=300&page=0');

    // Equivalent URLs map to identical variant URL and R2 key
    const reqPage = new URL('https://img.example.com/anim.webp?w=300&page=0');
    const reqFrame = new URL('https://img.example.com/anim.webp?w=300&frame=1');
    const tPage = normalizeTransformParams(reqPage.searchParams);
    const tFrame = normalizeTransformParams(reqFrame.searchParams);
    expect(buildVariantUrl(reqPage, tPage)).toBe(buildVariantUrl(reqFrame, tFrame));
    expect(r2Cache.generateKey('/anim.webp', toSearchParams(tPage))).toBe(
      'v2/anim.webp?page=0&w=300',
    );
    expect(r2Cache.generateKey('/anim.webp', toSearchParams(tFrame))).toBe(
      'v2/anim.webp?page=0&w=300',
    );

    // Invalid page / frame values are dropped and recorded in adjustments
    expect(normMeta('w=300&page=1')).toEqual({
      params: { w: 300 },
      adjustments: ['page:dropped'],
    });
    expect(normMeta('w=300&page=abc')).toEqual({
      params: { w: 300 },
      adjustments: ['page:dropped'],
    });
    expect(normMeta('w=300&frame=2')).toEqual({
      params: { w: 300 },
      adjustments: ['frame:dropped'],
    });
    expect(normMeta('w=300&frame=0')).toEqual({
      params: { w: 300 },
      adjustments: ['frame:dropped'],
    });

    // Standalone page=0 / frame=1 without w/h/q is dropped
    expect(normMeta('page=0')).toEqual({
      params: {},
      adjustments: ['page:dropped(no-transform)'],
    });
    expect(normMeta('frame=1')).toEqual({
      params: {},
      adjustments: ['frame:dropped(no-transform)'],
    });
  });
});
