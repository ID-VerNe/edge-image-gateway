import { describe, it, expect, beforeEach, vi } from 'vitest';
import { makeMockD1 } from '../helpers/mockDB';
import {
  resolveForWrite,
  resolveForRead,
  listAllRepos,
  getRepoSnapshot,
  getTokenFromEnv,
  invalidateRepoCache,
} from '../../src/services/repoRouter';
import repoApi from '../../src/routes/admin/api/repos';

describe('repoRouter', () => {
  beforeEach(() => {
    invalidateRepoCache();
  });

  const baseEnv: any = {
    GITHUB_USER: 'default-user',
    GITHUB_REPO: 'default-repo',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 'default-token',
  };

  describe('resolveForWrite', () => {
    it('当前写仓库未满 → 返回当前写仓库', async () => {
      const db = makeMockD1({
        repos: [
          {
            id: 'repo-a',
            owner: 'u',
            name: 'r-a',
            sizeBytes: 1e9,
            capacityLimitBytes: 5e9,
            status: 'active',
            tokenSecretName: 'GITHUB_TOKEN_A',
          },
          {
            id: 'repo-b',
            owner: 'u',
            name: 'r-b',
            sizeBytes: 0,
            capacityLimitBytes: 5e9,
            status: 'active',
            tokenSecretName: 'GITHUB_TOKEN_B',
          },
        ],
        configs: {
          'route::current_write': 'repo-a',
        },
      });
      const env = { ...baseEnv, DB: db, GITHUB_TOKEN_A: 'token-a' };
      const result = await resolveForWrite(env, 1e9); // Needs 1GB
      expect(result.meta.id).toBe('repo-a');
      expect(result.token).toBe('token-a');
    });

    it('当前写仓库已满 → 自动切换到下一个 active 仓库', async () => {
      const db = makeMockD1({
        repos: [
          {
            id: 'repo-a',
            owner: 'u',
            name: 'r-a',
            sizeBytes: 5e9,
            capacityLimitBytes: 5e9,
            status: 'active',
            tokenSecretName: 'GITHUB_TOKEN_A',
          },
          {
            id: 'repo-b',
            owner: 'u',
            name: 'r-b',
            sizeBytes: 0,
            capacityLimitBytes: 5e9,
            status: 'active',
            tokenSecretName: 'GITHUB_TOKEN_B',
          },
        ],
        configs: {
          'route::current_write': 'repo-a',
        },
      });
      const env = { ...baseEnv, DB: db, GITHUB_TOKEN_B: 'token-b' };

      const result = await resolveForWrite(env, 100); // repo-a is full
      expect(result.meta.id).toBe('repo-b');
      expect(result.token).toBe('token-b');
    });

    it('DB 不可用 → 回退到环境变量默认仓库', async () => {
      const env = { ...baseEnv };
      const result = await resolveForWrite(env, 100);
      expect(result.meta.id).toBe('fallback');
      expect(result.meta.owner).toBe('default-user');
      expect(result.token).toBe('default-token');
    });
  });

  describe('resolveForRead', () => {
    it('命中 path 精确索引 → 直接定位仓库', async () => {
      const db = makeMockD1({
        repos: [
          {
            id: 'repo-a',
            owner: 'u',
            name: 'r-a',
            status: 'active',
            tokenSecretName: 'GITHUB_TOKEN_A',
          },
          {
            id: 'repo-b',
            owner: 'u',
            name: 'r-b',
            status: 'active',
            tokenSecretName: 'GITHUB_TOKEN_B',
          },
        ],
        paths: {
          '/images/test.jpg': 'repo-b',
        },
      });
      const env = { ...baseEnv, DB: db, GITHUB_TOKEN_B: 'token-b' };
      const result = await resolveForRead('/images/test.jpg', env);
      expect(result.meta.id).toBe('repo-b');
      expect(result.token).toBe('token-b');
    });

    it('未命中索引但命中 read_rules 前缀 → 走前缀规则', async () => {
      const db = makeMockD1({
        repos: [
          {
            id: 'repo-c',
            owner: 'u',
            name: 'r-c',
            status: 'readonly',
            tokenSecretName: 'TOKEN_C',
          },
        ],
        configs: {
          'route::read_rules': JSON.stringify([{ prefix: '/docs/', repo: 'repo-c' }]),
        },
      });
      const env = { ...baseEnv, DB: db, TOKEN_C: 'token-c' };
      const result = await resolveForRead('/docs/readme.md', env);
      expect(result.meta.id).toBe('repo-c');
    });

    it('全部未命中 → 兜底到当前写仓库', async () => {
      const db = makeMockD1({
        repos: [
          {
            id: 'repo-default',
            owner: 'u',
            name: 'r-d',
            status: 'active',
            tokenSecretName: 'TOKEN_D',
          },
        ],
        configs: {
          'route::current_write': 'repo-default',
        },
      });
      const env = { ...baseEnv, DB: db, TOKEN_D: 'token-d' };
      const result = await resolveForRead('/unknown/path.jpg', env);
      expect(result.meta.id).toBe('repo-default');
    });

    it('冷缓存并发 10 次 resolveForRead → 仅触发 1 次 db.batch (singleflight)', async () => {
      const db = makeMockD1({
        repos: [
          {
            id: 'repo-a',
            owner: 'u',
            name: 'r-a',
            status: 'active',
            tokenSecretName: 'TOKEN_A',
          },
          {
            id: 'repo-b',
            owner: 'u',
            name: 'r-b',
            status: 'active',
            tokenSecretName: 'TOKEN_B',
          },
        ],
        configs: {
          'route::current_write': 'repo-a',
        },
      });
      const origBatch = db.batch.bind(db);
      const batchSpy = vi.fn(async (stmts: any[]) => {
        await new Promise((r) => setTimeout(r, 10));
        return origBatch(stmts);
      });
      db.batch = batchSpy;

      const env = {
        ...baseEnv,
        DB: db,
        TOKEN_A: 'token-a',
        TOKEN_B: 'token-b',
      };
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) => resolveForRead(`/img-${i}.jpg`, env)),
      );

      expect(batchSpy).toHaveBeenCalledTimes(1);
      for (const res of results) {
        expect(res.meta.id).toBe('repo-a');
      }
    });

    it('单仓库快路径 → 跳过 paths 表查询；多仓库 → 正常查询 paths 表', async () => {
      const singleDb = makeMockD1({
        repos: [
          {
            id: 'only-repo',
            owner: 'u',
            name: 'r-only',
            status: 'active',
            tokenSecretName: 'TOKEN_ONLY',
          },
        ],
      });
      const singlePrepareSpy = vi.spyOn(singleDb, 'prepare');
      const singleEnv = { ...baseEnv, DB: singleDb, TOKEN_ONLY: 'token-only' };

      const singleRes = await resolveForRead('/any/file.jpg', singleEnv);
      expect(singleRes.meta.id).toBe('only-repo');
      const singlePathQueries = singlePrepareSpy.mock.calls.filter(([sql]) =>
        String(sql).includes('FROM paths'),
      );
      expect(singlePathQueries).toHaveLength(0);

      // 切换为多仓库后，应当查询 paths 表
      invalidateRepoCache();
      const multiDb = makeMockD1({
        repos: [
          {
            id: 'repo-1',
            owner: 'u',
            name: 'r-1',
            status: 'active',
            tokenSecretName: 'TOKEN_1',
          },
          {
            id: 'repo-2',
            owner: 'u',
            name: 'r-2',
            status: 'active',
            tokenSecretName: 'TOKEN_2',
          },
        ],
        paths: {
          '/other/file.jpg': 'repo-2',
        },
      });
      const multiPrepareSpy = vi.spyOn(multiDb, 'prepare');
      const multiEnv = {
        ...baseEnv,
        DB: multiDb,
        TOKEN_1: 't1',
        TOKEN_2: 't2',
      };

      const multiRes = await resolveForRead('/other/file.jpg', multiEnv);
      expect(multiRes.meta.id).toBe('repo-2');
      const multiPathQueries = multiPrepareSpy.mock.calls.filter(([sql]) =>
        String(sql).includes('FROM paths'),
      );
      expect(multiPathQueries).toHaveLength(1);
    });

    it('route::read_rules 为非法 JSON 时安全降级且不卡死 singleflight', async () => {
      const db = makeMockD1({
        repos: [
          {
            id: 'repo-a',
            owner: 'u',
            name: 'r-a',
            status: 'active',
            tokenSecretName: 'TOKEN_A',
          },
          {
            id: 'repo-b',
            owner: 'u',
            name: 'r-b',
            status: 'active',
            tokenSecretName: 'TOKEN_B',
          },
        ],
        configs: {
          'route::read_rules': '{invalid-json',
          'route::current_write': 'repo-b',
        },
      });
      const env = { ...baseEnv, DB: db, TOKEN_B: 'token-b' };

      const res = await resolveForRead('/unknown.jpg', env);
      expect(res.meta.id).toBe('repo-b');

      // 失效后再次加载应正常执行，不会卡在旧的 promise
      invalidateRepoCache();
      const res2 = await resolveForRead('/unknown2.jpg', env);
      expect(res2.meta.id).toBe('repo-b');
    });

    it('repos 表为空时缓存空结果：TTL 内多次查询仅执行 1 次 db.batch，invalidateRepoCache 后重新加载', async () => {
      const db = makeMockD1({ repos: [] });
      const batchSpy = vi.spyOn(db, 'batch');
      const env = { ...baseEnv, DB: db };

      const r1 = await resolveForRead('/a.jpg', env);
      const r2 = await resolveForRead('/b.jpg', env);
      const w1 = await resolveForWrite(env, 1024);
      const list = await listAllRepos(env);
      const snap = await getRepoSnapshot(env);

      expect(r1.meta.id).toBe('fallback');
      expect(r2.meta.id).toBe('fallback');
      expect(w1.meta.id).toBe('fallback');
      expect(list).toHaveLength(1);
      expect(list[0].id).toBe('fallback');
      expect(snap.currentWriteId).toBe('fallback');
      expect(batchSpy).toHaveBeenCalledTimes(1);

      // 显式失效后应触发新的 D1 batch 查询
      invalidateRepoCache();
      const r3 = await resolveForRead('/c.jpg', env);
      expect(r3.meta.id).toBe('fallback');
      expect(batchSpy).toHaveBeenCalledTimes(2);
    });

    it('D1 batch 抛错时不缓存失败结果 → 下一次请求立即重试 D1', async () => {
      const db = makeMockD1({ repos: [] });
      const origBatch = db.batch.bind(db);
      const batchSpy = vi
        .fn()
        .mockRejectedValueOnce(new Error('D1 transient failure'))
        .mockImplementation((stmts: any[]) => origBatch(stmts));
      db.batch = batchSpy;

      const env = { ...baseEnv, DB: db };

      // 第一次失败，回退 fallback 且不写入缓存
      const r1 = await resolveForRead('/a.jpg', env);
      expect(r1.meta.id).toBe('fallback');
      expect(batchSpy).toHaveBeenCalledTimes(1);

      // 第二次立即重试并成功后缓存空结果
      const r2 = await resolveForRead('/b.jpg', env);
      expect(r2.meta.id).toBe('fallback');
      expect(batchSpy).toHaveBeenCalledTimes(2);

      // 第三次命中空结果缓存，不再重复查询 D1
      const r3 = await resolveForRead('/c.jpg', env);
      expect(r3.meta.id).toBe('fallback');
      expect(batchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('GET /admin/api/repos', () => {
    it('单次请求仅触发 1 次 D1 batch 查询并返回 repos 与 currentWriteId', async () => {
      const db = makeMockD1({
        repos: [
          {
            id: 'repo-a',
            owner: 'u',
            name: 'r-a',
            status: 'active',
            tokenSecretName: 'TOKEN_A',
          },
          {
            id: 'repo-b',
            owner: 'u',
            name: 'r-b',
            status: 'readonly',
            tokenSecretName: 'TOKEN_B',
          },
        ],
        configs: {
          'route::current_write': 'repo-a',
        },
      });
      const batchSpy = vi.spyOn(db, 'batch');
      const env = { ...baseEnv, DB: db };

      const res = await repoApi.fetch(new Request('http://localhost/'), env);
      expect(res.status).toBe(200);
      const data = (await res.json()) as any;
      expect(data.repos).toHaveLength(2);
      expect(data.currentWriteId).toBe('repo-a');
      expect(batchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('getTokenFromEnv allowlist enforcement', () => {
    it('allows GITHUB_TOKEN and GITHUB_TOKEN_* string bindings and falls back for disallowed or non-string bindings', () => {
      const env: any = {
        ...baseEnv,
        GITHUB_TOKEN: 'default-gh-token',
        GITHUB_TOKEN_BACKUP_1: 'backup-gh-token',
        GITHUB_TOKEN_OBJ: { notAString: true },
        SIGN_SECRET: 'super-secret-signing-key',
        CF_API_TOKEN: 'cf-api-secret',
        TOKEN_A: 'legacy-non-allowlisted',
      };

      expect(getTokenFromEnv(env, 'GITHUB_TOKEN')).toBe('default-gh-token');
      expect(getTokenFromEnv(env, 'GITHUB_TOKEN_BACKUP_1')).toBe('backup-gh-token');
      expect(getTokenFromEnv(env, 'SIGN_SECRET')).toBe('default-gh-token');
      expect(getTokenFromEnv(env, 'CF_API_TOKEN')).toBe('default-gh-token');
      expect(getTokenFromEnv(env, 'TOKEN_A')).toBe('default-gh-token');
      expect(getTokenFromEnv(env, 'GITHUB_TOKEN_OBJ')).toBe('default-gh-token');
      expect(getTokenFromEnv(env, 'GITHUB_TOKEN_MISSING')).toBe('default-gh-token');
      expect(getTokenFromEnv(env, 'toString')).toBe('default-gh-token');
      expect(getTokenFromEnv(env, '__proto__')).toBe('default-gh-token');
    });
  });
});
