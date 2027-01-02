import { Bindings } from '../types/env';
import { dbService } from './database';

export interface RepoMeta {
  id: string;
  owner: string;
  name: string;
  branch: string;
  status: 'active' | 'readonly' | 'full' | 'draining' | 'inactive' | 'archived';
  createdAt: string;
  sizeBytes: number;
  fileCount: number;
  capacityLimitBytes: number;
  tokenSecretName: string;
}

export interface ReadRule {
  prefix: string;
  repo: string;
  since?: string;
}

export interface ResolvedRepo {
  meta: RepoMeta;
  token: string;
}

// In-memory cache for Worker lifecycle
let cachedRepos: Map<string, RepoMeta> = new Map();
let cachedReadRules: ReadRule[] | null = null;
let cachedCurrentWrite: string | null = null;
let lastCacheTime = 0;
let cacheInitialized = false;
let inflightRefresh: Promise<void> | null = null;
let cacheGeneration = 0;
const CACHE_TTL_MS = 30 * 1000;

const mapRepoRow = (r: any): RepoMeta => ({
  id: r.id,
  owner: r.owner,
  name: r.name,
  branch: r.branch,
  status: r.status,
  createdAt: r.created_at,
  sizeBytes: r.used_bytes,
  fileCount: r.file_count,
  capacityLimitBytes: r.capacity_limit_bytes,
  tokenSecretName: r.token_secret_name,
});

const ensureCache = async (env: Bindings, force: boolean = false) => {
  const now = Date.now();
  if (!force && cacheInitialized && now - lastCacheTime < CACHE_TTL_MS) {
    return;
  }

  if (!force && inflightRefresh) {
    return inflightRefresh;
  }

  const gen = cacheGeneration;
  let refreshPromise!: Promise<void>;
  refreshPromise = (async () => {
    try {
      let repos: RepoMeta[] = [];
      let readRules: ReadRule[] | null = null;
      let currentWrite: string | null = null;
      let loadedFromDb = false;

      // D1 is the only source of truth
      if (env.DB) {
        try {
          const batchResults = await env.DB.batch([
            env.DB.prepare('SELECT * FROM repos'),
            env.DB.prepare('SELECT value FROM system_config WHERE key = ?').bind(
              'route::read_rules',
            ),
            env.DB.prepare('SELECT value FROM system_config WHERE key = ?').bind(
              'route::current_write',
            ),
          ]);

          const repoRows = (batchResults[0]?.results || []) as any[];
          repos = repoRows.map(mapRepoRow);

          const rulesRow = batchResults[1]?.results?.[0] as { value?: string } | undefined;
          if (rulesRow?.value) {
            try {
              readRules = JSON.parse(rulesRow.value);
            } catch (parseErr) {
              console.error('Failed to parse route::read_rules JSON:', parseErr);
              readRules = null;
            }
          }

          const writeRow = batchResults[2]?.results?.[0] as { value?: string } | undefined;
          currentWrite = writeRow?.value ?? null;
          loadedFromDb = true;
        } catch (e) {
          console.error('D1 cache load failed:', e);
        }
      }

      if (gen === cacheGeneration && loadedFromDb) {
        cachedRepos.clear();
        for (const repo of repos) {
          cachedRepos.set(repo.id, repo);
        }
        cachedReadRules = readRules;
        cachedCurrentWrite = currentWrite;
        lastCacheTime = Date.now();
        cacheInitialized = true;
      }
    } catch (err) {
      console.error('Failed to load repo registry:', err);
    } finally {
      if (inflightRefresh === refreshPromise) {
        inflightRefresh = null;
      }
    }
  })();

  inflightRefresh = refreshPromise;
  return refreshPromise;
};

const getFallbackRepo = (env: Bindings): ResolvedRepo => {
  return {
    meta: {
      id: 'fallback',
      owner: env.GITHUB_USER,
      name: env.GITHUB_REPO,
      branch: env.GITHUB_BRANCH || 'main',
      status: 'active',
      createdAt: new Date().toISOString(),
      sizeBytes: 0,
      fileCount: 0,
      capacityLimitBytes: 5 * 1024 * 1024 * 1024, // 5GB default
      tokenSecretName: 'GITHUB_TOKEN',
    },
    token: env.GITHUB_TOKEN,
  };
};

export const ALLOWED_TOKEN_SECRET_NAME_REGEX = /^GITHUB_TOKEN(?:_[A-Z0-9_]+)?$/;

export const getTokenFromEnv = (env: Bindings, tokenSecretName: string): string => {
  if (
    typeof tokenSecretName !== 'string' ||
    !ALLOWED_TOKEN_SECRET_NAME_REGEX.test(tokenSecretName)
  ) {
    return env.GITHUB_TOKEN;
  }
  const envRecord = env as unknown as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(envRecord, tokenSecretName)) {
    return env.GITHUB_TOKEN;
  }
  const token = envRecord[tokenSecretName];
  return typeof token === 'string' && token.length > 0 ? token : env.GITHUB_TOKEN;
};

export const invalidateRepoCache = () => {
  cacheGeneration++;
  inflightRefresh = null;
  lastCacheTime = 0;
  cacheInitialized = false;
  cachedRepos.clear();
  cachedReadRules = null;
  cachedCurrentWrite = null;
};

// @lat: [[repoRouter#Read Resolution Priority]]
export const resolveForRead = async (path: string, env: Bindings): Promise<ResolvedRepo> => {
  await ensureCache(env);

  if (cachedRepos.size === 0) {
    return getFallbackRepo(env);
  }

  // Single-repo fast path: skip D1 paths lookup when only one repository exists
  if (cachedRepos.size === 1) {
    const onlyRepo = cachedRepos.values().next().value as RepoMeta;
    return {
      meta: onlyRepo,
      token: getTokenFromEnv(env, onlyRepo.tokenSecretName),
    };
  }

  // 1. Check exact path in D1
  if (env.DB) {
    try {
      const repoId = await dbService.getPathRepoId(env.DB, path);
      if (repoId && cachedRepos.has(repoId)) {
        const repo = cachedRepos.get(repoId)!;
        return {
          meta: repo,
          token: getTokenFromEnv(env, repo.tokenSecretName),
        };
      }
    } catch (e) {
      console.error('d1_read_failed', { path, error: String(e) });
    }
  }

  // 2. Check read rules
  let matchedRepoId: string | null = null;
  if (cachedReadRules && cachedReadRules.length > 0) {
    const matchPath = path.startsWith('/') ? path : `/${path}`;
    for (const rule of cachedReadRules) {
      if (matchPath.startsWith(rule.prefix)) {
        if (cachedRepos.has(rule.repo)) {
          matchedRepoId = rule.repo;
          break;
        }
      }
    }
  }

  // 3. Fallback to current write repo
  if (!matchedRepoId && cachedCurrentWrite && cachedRepos.has(cachedCurrentWrite)) {
    matchedRepoId = cachedCurrentWrite;
  }

  // 4. Final fallback: first available
  if (!matchedRepoId) {
    const firstRepo = cachedRepos.values().next().value as RepoMeta;
    if (firstRepo) matchedRepoId = firstRepo.id;
  }

  if (matchedRepoId && cachedRepos.has(matchedRepoId)) {
    const repo = cachedRepos.get(matchedRepoId)!;
    return { meta: repo, token: getTokenFromEnv(env, repo.tokenSecretName) };
  }

  return getFallbackRepo(env);
};

// @lat: [[repoRouter#Write Resolution]]
export const resolveForWrite = async (
  env: Bindings,
  requiredBytes: number = 0,
): Promise<ResolvedRepo> => {
  await ensureCache(env);

  if (cachedRepos.size === 0) {
    return getFallbackRepo(env);
  }

  let currentRepo: RepoMeta | undefined;
  if (cachedCurrentWrite && cachedRepos.has(cachedCurrentWrite)) {
    currentRepo = cachedRepos.get(cachedCurrentWrite);
  }

  // If current write repo is active and has space, use it
  if (currentRepo && currentRepo.status === 'active') {
    if (currentRepo.sizeBytes + requiredBytes <= currentRepo.capacityLimitBytes) {
      return {
        meta: currentRepo,
        token: getTokenFromEnv(env, currentRepo.tokenSecretName),
      };
    }

    // Current is full, try to find another active one with space
    for (const repo of cachedRepos.values()) {
      if (
        repo.id !== currentRepo.id &&
        repo.status === 'active' &&
        repo.sizeBytes + requiredBytes <= repo.capacityLimitBytes
      ) {
        // Automatic switch to new repository with space
        if (env.DB) {
          await dbService.setConfig(env.DB, 'route::current_write', repo.id);
          cachedCurrentWrite = repo.id;
        }
        return {
          meta: repo,
          token: getTokenFromEnv(env, repo.tokenSecretName),
        };
      }
    }
  }

  // If current_write was not set or invalid, find any active repo
  if (!currentRepo || currentRepo.status !== 'active') {
    for (const repo of cachedRepos.values()) {
      if (repo.status === 'active') {
        // If we found an active one, check its space
        if (repo.sizeBytes + requiredBytes <= repo.capacityLimitBytes) {
          return {
            meta: repo,
            token: getTokenFromEnv(env, repo.tokenSecretName),
          };
        }
      }
    }
  }

  // Fallback: Only return if it's active. Otherwise use getFallbackRepo.
  const finalRepo = currentRepo || (cachedRepos.values().next().value as RepoMeta);
  if (finalRepo && finalRepo.status === 'active') {
    return {
      meta: finalRepo,
      token: getTokenFromEnv(env, finalRepo.tokenSecretName),
    };
  }

  return getFallbackRepo(env);
};

export const listAllRepos = async (env: Bindings, force: boolean = false): Promise<RepoMeta[]> => {
  await ensureCache(env, force);
  if (cachedRepos.size === 0) {
    return [getFallbackRepo(env).meta];
  }
  return Array.from(cachedRepos.values());
};

export const getRepoById = async (id: string, env: Bindings): Promise<ResolvedRepo | null> => {
  await ensureCache(env);
  if (id === 'fallback') {
    return getFallbackRepo(env);
  }

  if (cachedRepos.has(id)) {
    const repo = cachedRepos.get(id)!;
    return { meta: repo, token: getTokenFromEnv(env, repo.tokenSecretName) };
  }

  return null;
};

export const getCurrentWriteId = async (env: Bindings, force: boolean = false): Promise<string> => {
  await ensureCache(env, force);
  return cachedCurrentWrite || 'fallback';
};

export const getRepoSnapshot = async (
  env: Bindings,
  force: boolean = false,
): Promise<{ repos: RepoMeta[]; currentWriteId: string }> => {
  await ensureCache(env, force);
  const repos =
    cachedRepos.size === 0 ? [getFallbackRepo(env).meta] : Array.from(cachedRepos.values());
  return {
    repos,
    currentWriteId: cachedCurrentWrite || 'fallback',
  };
};
