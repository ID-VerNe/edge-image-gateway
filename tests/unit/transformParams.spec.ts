import { describe, it, expect } from 'vitest';
import {
  normalizeTransformParams,
  toSearchParams,
  hasTransformParams,
  buildVariantUrl,
  MIN_DIM,
  MAX_DIM,
  MIN_QUALITY,
  MAX_QUALITY,
  ALLOWED_FITS,
} from '../../src/utils/transformParams';
import { r2Cache } from '../../src/utils/r2Cache';

const norm = (qs: string) => normalizeTransformParams(new URLSearchParams(qs));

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
    for (const qs of ['w=abc', 'w=', 'w=12px', 'w=0x10', 'w=1e3', 'w=Infinity', 'h=NaN', 'q=high']) {
      const t = norm(qs);
      expect(t).toEqual({});
      expect(hasTransformParams(t)).toBe(false);
    }
  });

  it('fit 只放行后端支持的枚举', () => {
    for (const fit of ALLOWED_FITS) {
      expect(norm(`fit=${fit}`).fit).toBe(fit);
    }
    expect(norm('fit=bogus')).toEqual({});
    // issue 建议里的 outside 两个后端都不支持（会 422），不纳入白名单
    expect(norm('fit=outside')).toEqual({});
    expect(norm('fit=COVER').fit).toBe('cover');
  });

  it('toSearchParams 只输出存活参数，顺序稳定', () => {
    expect(norm('fit=cover&q=0&h=1&w=1')).toEqual({ w: 16, h: 16, q: 1, fit: 'cover' });
    expect(toSearchParams(norm('fit=cover&q=0&h=1&w=1')).toString()).toBe('w=16&h=16&q=1&fit=cover');
    expect(toSearchParams(norm('w=abc')).toString()).toBe('');
  });

  it('无变换参数时 hasTransformParams 为 false', () => {
    expect(hasTransformParams(norm(''))).toBe(false);
    expect(hasTransformParams(norm('w=800'))).toBe(true);
  });
});

describe('clamp 后 key / URL / 后端参数一致 (#11)', () => {
  it('?w=1 与 ?w=16 收敛到同一个 R2 key', () => {
    const keyRaw = r2Cache.generateKey('/a.jpg', toSearchParams(norm('w=1')));
    const keyClamped = r2Cache.generateKey('/a.jpg', toSearchParams(norm('w=16')));
    expect(keyRaw).toBe(keyClamped);
    expect(keyRaw).toBe('v2//a.jpg?w=16');
  });

  it('非法参数不进入 R2 key', () => {
    // w=abc 全量丢弃 → 退化为无变换的原图 key
    expect(r2Cache.generateKey('/a.jpg', toSearchParams(norm('w=abc')))).toBe('v2//a.jpg');
    // 混合场景：只剩 q=1
    expect(r2Cache.generateKey('/a.jpg', toSearchParams(norm('w=abc&q=0&fit=bogus')))).toBe(
      'v2//a.jpg?q=1',
    );
  });

  it('变体 URL 的 query 与 R2 key 完全一致（同源保证）', () => {
    const reqUrl = new URL('https://img.example.com/a.jpg?w=1&h=99999&q=0&fit=bogus&foo=bar');
    const t = normalizeTransformParams(reqUrl.searchParams);
    const variantUrl = buildVariantUrl(reqUrl, t);
    const key = r2Cache.generateKey('/a.jpg', toSearchParams(t));

    // 非变换参数不进入缓存 key，被丢弃的非法值同样不进入
    expect(variantUrl).toBe('https://img.example.com/a.jpg?w=16&h=4096&q=1');

    const keyQuery = key.slice(key.indexOf('?') + 1).split('&').sort();
    const urlQuery = new URL(variantUrl).searchParams;
    const urlPairs = [...urlQuery.entries()].map(([k, v]) => `${k}=${v}`).sort();
    expect(urlPairs).toEqual(keyQuery);
  });
});
