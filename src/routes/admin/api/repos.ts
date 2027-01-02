import { Hono } from 'hono';
import { AppEnvironment } from '../../../types/env';
import {
  ALLOWED_TOKEN_SECRET_NAME_REGEX,
  listAllRepos,
  RepoMeta,
  ReadRule,
  getCurrentWriteId,
  getRepoSnapshot,
  getTokenFromEnv,
  getRepoById,
  invalidateRepoCache,
} from '../../../services/repoRouter';
import { Buffer } from 'node:buffer';
import { githubService } from '../../../services/github';
import { logger } from '../../../utils/logger';
import {
  buildSetConfigStatement,
  buildUpsertRepoStatement,
  dbService,
} from '../../../services/database';
import { requireD1 } from '../../../middleware/requireD1';
import {
  areSamePhysicalRepo,
  migrateRepo,
  parseMigrationErrors,
  rehydrateMigrationJob,
  RepoMigrationJob,
  saveJob,
} from '../../../services/repoMigration';

const repoApi = new Hono<AppEnvironment>();

const REPO_ID_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const GITHUB_OWNER_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_NAME_REGEX = /^[A-Za-z0-9._-]{1,100}$/;

const RESERVED_REPO_IDS = new Set(['fallback']);

const scheduleWaitUntil = (c: any, promise: Promise<unknown>) => {
  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    void promise;
  }
};

export const isValidRepoId = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  if (RESERVED_REPO_IDS.has(value.toLowerCase())) return false;
  if (value === '.' || value === '..') return false;
  return REPO_ID_REGEX.test(value);
};

export const isValidGitHubOwner = (value: unknown): value is string =>
  typeof value === 'string' && GITHUB_OWNER_REGEX.test(value);

export const isValidGitHubRepoName = (value: unknown): value is string =>
  typeof value === 'string' &&
  value !== '.' &&
  value !== '..' &&
  GITHUB_REPO_NAME_REGEX.test(value);

export const isValidGitHubBranch = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 255) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//')) return false;
  if (value.includes('..') || value.includes('@{')) return false;
  if (/[?#%\s\\~^:*[\]]/.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  const segments = value.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) return false;
  return true;
};

export const isValidTokenSecretName = (value: unknown): value is string =>
  typeof value === 'string' && ALLOWED_TOKEN_SECRET_NAME_REGEX.test(value);

repoApi.get('/', async (c) => {
  const { repos, currentWriteId } = await getRepoSnapshot(c.env, true);
  return c.json({ repos, currentWriteId });
});

repoApi.post('/route/write', requireD1, async (c) => {
  const { repo } = (await c.req.json()) as any;
  if (!repo || typeof repo !== 'string') return c.json({ error: 'Repo ID is required' }, 400);

  if (repo !== 'fallback') {
    const existingRepos = await listAllRepos(c.env, true);
    const targetRepo = existingRepos.find((r) => r.id === repo);
    if (!targetRepo) {
      return c.json({ error: 'Repo not found' }, 404);
    }
    if (targetRepo.status !== 'active') {
      return c.json({ error: 'Only an active repository can be set as the write target' }, 400);
    }
  }

  await dbService.setConfig(c.env.DB!, 'route::current_write', repo === 'fallback' ? '' : repo);

  invalidateRepoCache();
  scheduleWaitUntil(c, logger.recordAudit(c, 'SWITCH_WRITE_REPO', { target: repo }));
  const { repos, currentWriteId } = await getRepoSnapshot(c.env, true);
  return c.json({ success: true, currentWriteId, repos });
});

repoApi.post('/', requireD1, async (c) => {
  const body = (await c.req.json()) as any;
  const { id, owner, name, branch, capacityLimitBytes, tokenSecretName } = body;

  if (!id || !owner || !name) return c.json({ error: 'Missing required fields' }, 400);

  if (!isValidRepoId(id)) {
    return c.json(
      {
        error:
          'Invalid repository ID. Must start with an alphanumeric character, use only letters, numbers, ".", "_", or "-", and cannot be reserved (e.g. "fallback").',
      },
      400,
    );
  }
  if (!isValidGitHubOwner(owner)) {
    return c.json({ error: 'Invalid GitHub owner format' }, 400);
  }
  if (!isValidGitHubRepoName(name)) {
    return c.json({ error: 'Invalid GitHub repository name format' }, 400);
  }
  const resolvedBranch = branch === undefined || branch === '' ? 'main' : branch;
  if (!isValidGitHubBranch(resolvedBranch)) {
    return c.json({ error: 'Invalid GitHub branch name format' }, 400);
  }
  const resolvedTokenSecretName =
    tokenSecretName === undefined || tokenSecretName === '' ? 'GITHUB_TOKEN' : tokenSecretName;
  if (!isValidTokenSecretName(resolvedTokenSecretName)) {
    return c.json(
      {
        error:
          'Invalid tokenSecretName. Must be "GITHUB_TOKEN" or match "GITHUB_TOKEN_<SUFFIX>" (uppercase letters, digits, underscores).',
      },
      400,
    );
  }

  // 1. Validate D1 duplicates BEFORE any outbound GitHub API calls
  const allRepos = await listAllRepos(c.env, true);
  const existsInRegistry = allRepos.some((r) => r.id === id);
  if (existsInRegistry) return c.json({ error: 'Repository ID already exists' }, 400);

  const isDuplicateRepo = allRepos.some(
    (r) =>
      r.owner.toLowerCase() === owner.toLowerCase() &&
      r.name.toLowerCase() === name.toLowerCase() &&
      r.id !== 'fallback',
  );
  if (isDuplicateRepo) {
    return c.json(
      {
        error: 'This physical repository is already registered with another ID',
      },
      400,
    );
  }

  const token = getTokenFromEnv(c.env, resolvedTokenSecretName);

  // Use a temporary ResolvedRepo object for GitHubService
  const tempRepo = {
    meta: { owner, name, branch: resolvedBranch } as any,
    token,
  };

  // 2. Check if physical repo exists
  const exists = await githubService.fileExists('', tempRepo);

  if (!exists) {
    // 3. Try to create the repo if missing
    const createRes = await githubService.createRepository(name, token);

    if (!createRes.ok) {
      return c.json(
        {
          error: `Repository "${owner}/${name}" not found and auto-creation failed.`,
          suggestion:
            'Please create the private repository manually on GitHub or check your Token permissions (needs "repo" scope).',
        },
        400,
      );
    }

    // 4. Initialize with .keep file to create the branch
    await githubService.putFile(
      '.keep',
      tempRepo,
      Buffer.from('Storage initialized').toString('base64'),
      'Initial commit via Edge Image Gateway',
    );
  }

  const newRepo: RepoMeta = {
    id,
    owner,
    name,
    branch: resolvedBranch,
    status: 'active',
    createdAt: new Date().toISOString(),
    sizeBytes: 0,
    fileCount: 0,
    capacityLimitBytes: capacityLimitBytes || 5 * 1024 * 1024 * 1024, // 5GB
    tokenSecretName: resolvedTokenSecretName,
  };

  await dbService.upsertRepo(c.env.DB!, newRepo);

  scheduleWaitUntil(c, logger.recordAudit(c, 'ADD_REPO', { id, owner, name }));

  invalidateRepoCache();
  const { repos, currentWriteId } = await getRepoSnapshot(c.env, true);
  return c.json({ success: true, repo: newRepo, repos, currentWriteId });
});

const VALID_REPO_STATUSES = [
  'active',
  'readonly',
  'full',
  'draining',
  'inactive',
  'archived',
] as const;

repoApi.put('/:id', requireD1, async (c) => {
  const oldId = c.req.param('id');
  const body = (await c.req.json()) as any;
  const { newId, owner, name, branch, capacityLimitBytes, tokenSecretName, status } = body;

  if (
    status !== undefined &&
    (typeof status !== 'string' || !(VALID_REPO_STATUSES as readonly string[]).includes(status))
  ) {
    return c.json(
      {
        error: `Invalid status. Must be one of: ${VALID_REPO_STATUSES.join(', ')}`,
      },
      400,
    );
  }

  if (newId !== undefined && newId !== oldId) {
    if (!isValidRepoId(newId)) {
      return c.json(
        {
          error:
            'Invalid newId. Must be non-empty, start with an alphanumeric character, use only letters, numbers, ".", "_", or "-", and cannot be reserved (e.g. "fallback").',
        },
        400,
      );
    }
  }
  if (owner !== undefined && !isValidGitHubOwner(owner)) {
    return c.json({ error: 'Invalid GitHub owner format' }, 400);
  }
  if (name !== undefined && !isValidGitHubRepoName(name)) {
    return c.json({ error: 'Invalid GitHub repository name format' }, 400);
  }
  if (branch !== undefined && !isValidGitHubBranch(branch)) {
    return c.json({ error: 'Invalid GitHub branch name format' }, 400);
  }
  if (tokenSecretName !== undefined && !isValidTokenSecretName(tokenSecretName)) {
    return c.json(
      {
        error:
          'Invalid tokenSecretName. Must be "GITHUB_TOKEN" or match "GITHUB_TOKEN_<SUFFIX>" (uppercase letters, digits, underscores).',
      },
      400,
    );
  }

  const allRepos = await listAllRepos(c.env, true);
  const repo = allRepos.find((r) => r.id === oldId);
  if (!repo) return c.json({ error: 'Repo not found' }, 404);

  const isRename = typeof newId === 'string' && newId !== oldId;
  if (isRename) {
    const conflict = allRepos.find((r) => r.id === newId);
    if (conflict) return c.json({ error: 'New Repository ID already exists' }, 400);
  }

  const targetOwner = owner !== undefined ? owner : repo.owner;
  const targetName = name !== undefined ? name : repo.name;
  const isDuplicatePhysical = allRepos.some(
    (r) =>
      r.id !== oldId &&
      r.id !== 'fallback' &&
      r.owner.toLowerCase() === targetOwner.toLowerCase() &&
      r.name.toLowerCase() === targetName.toLowerCase(),
  );
  if (isDuplicatePhysical) {
    return c.json({ error: 'This physical repository is already registered with another ID' }, 400);
  }

  const updatedRepo: RepoMeta = {
    ...repo,
    id: isRename ? newId : repo.id,
    owner: targetOwner,
    name: targetName,
    branch: branch !== undefined ? branch : repo.branch,
    capacityLimitBytes: capacityLimitBytes || repo.capacityLimitBytes,
    tokenSecretName: tokenSecretName !== undefined ? tokenSecretName : repo.tokenSecretName,
    status: (status as RepoMeta['status']) || repo.status,
  };

  const db = c.env.DB!;
  if (isRename) {
    const [currentWrite, readRulesRow] = await Promise.all([
      getCurrentWriteId(c.env, true),
      db
        .prepare('SELECT value FROM system_config WHERE key = ?')
        .bind('route::read_rules')
        .first<{ value?: string }>(),
    ]);

    const batch: D1PreparedStatement[] = [
      // 1. Insert newId first so FK references from paths.repo_id stay valid
      buildUpsertRepoStatement(db, updatedRepo),
      // 2. Re-point all referencing tables from oldId to newId
      db.prepare('UPDATE paths SET repo_id = ? WHERE repo_id = ?').bind(newId, oldId),
      db.prepare('UPDATE path_providers SET repo_id = ? WHERE repo_id = ?').bind(newId, oldId),
      db
        .prepare('UPDATE migration_tasks SET source_repo_id = ? WHERE source_repo_id = ?')
        .bind(newId, oldId),
      db
        .prepare('UPDATE migration_tasks SET target_repo_id = ? WHERE target_repo_id = ?')
        .bind(newId, oldId),
    ];

    if (currentWrite === oldId) {
      batch.push(buildSetConfigStatement(db, 'route::current_write', newId));
    }

    if (readRulesRow?.value) {
      try {
        const parsedRules = JSON.parse(readRulesRow.value) as ReadRule[];
        if (Array.isArray(parsedRules) && parsedRules.some((r) => r && r.repo === oldId)) {
          const updatedRules = parsedRules.map((r) =>
            r && r.repo === oldId ? { ...r, repo: newId } : r,
          );
          batch.push(
            buildSetConfigStatement(db, 'route::read_rules', JSON.stringify(updatedRules)),
          );
        }
      } catch (parseErr) {
        console.error('Failed to parse route::read_rules during repo rename:', parseErr);
      }
    }

    // 3. Delete oldId last once all foreign-key references point to newId
    batch.push(db.prepare('DELETE FROM repos WHERE id = ?').bind(oldId));

    await db.batch(batch);
  } else {
    await dbService.upsertRepo(db, updatedRepo);
  }

  scheduleWaitUntil(c, logger.recordAudit(c, 'UPDATE_REPO', { id: oldId, ...body }));

  invalidateRepoCache();
  const { repos, currentWriteId } = await getRepoSnapshot(c.env, true);
  return c.json({ success: true, repo: updatedRepo, repos, currentWriteId });
});

repoApi.post('/:id/sync', requireD1, async (c) => {
  const id = c.req.param('id');
  const repo = await getRepoById(id, c.env);
  if (!repo) return c.json({ error: 'Repository not found' }, 404);

  try {
    const treeData = await githubService.getTree(repo, true);
    if (!treeData || !treeData.tree)
      return c.json({ error: 'GitHub API returned invalid data' }, 500);

    const blobs = treeData.tree.filter((item: any) => item.type === 'blob');
    let totalSize = 0;
    for (const item of blobs) {
      totalSize += item.size || 0;
    }

    repo.meta.fileCount = blobs.length;
    repo.meta.sizeBytes = totalSize;

    await dbService.upsertRepo(c.env.DB!, repo.meta);

    scheduleWaitUntil(
      c,
      logger.recordAudit(c, 'SYNC_REPO', {
        id,
        fileCount: blobs.length,
        sizeBytes: totalSize,
      }),
    );

    invalidateRepoCache();
    const { repos, currentWriteId } = await getRepoSnapshot(c.env, true);
    return c.json({
      success: true,
      fileCount: blobs.length,
      sizeBytes: totalSize,
      repos,
      currentWriteId,
    });
  } catch (err: any) {
    return c.json({ error: 'Sync failed' }, 500);
  }
});

repoApi.delete('/:id', requireD1, async (c) => {
  const id = c.req.param('id');
  if (id === 'fallback') return c.json({ error: 'Cannot delete fallback repo' }, 400);

  const allRepos = await listAllRepos(c.env, true);
  const exists = allRepos.some((r) => r.id === id);
  if (!exists) return c.json({ error: 'Repo not found' }, 404);

  await c.env.DB!.prepare('DELETE FROM paths WHERE repo_id = ?').bind(id).run();
  await c.env.DB!.prepare('DELETE FROM path_providers WHERE repo_id = ?').bind(id).run();
  await c.env.DB!.prepare('DELETE FROM repos WHERE id = ?').bind(id).run();
  const currentWrite = await getCurrentWriteId(c.env);
  if (currentWrite === id) {
    await dbService.setConfig(c.env.DB!, 'route::current_write', 'fallback');
  }

  c.executionCtx.waitUntil(logger.recordAudit(c, 'DELETE_REPO', { id }));

  invalidateRepoCache();
  const { repos, currentWriteId } = await getRepoSnapshot(c.env, true);
  return c.json({ success: true, repos, currentWriteId });
});

repoApi.post('/:id/migrate', requireD1, async (c) => {
  const sourceRepo = c.req.param('id');
  const body = (await c.req.json()) as any;
  const rawTargetRepo = body?.targetRepo;

  if (typeof rawTargetRepo !== 'string' || !rawTargetRepo.trim()) {
    return c.json({ error: 'targetRepo must be a non-empty string' }, 400);
  }
  const targetRepo = rawTargetRepo.trim();

  if (sourceRepo === targetRepo) {
    return c.json({ error: 'Source and target repositories must be different' }, 400);
  }

  const [sourceRepoObj, targetRepoObj] = await Promise.all([
    getRepoById(sourceRepo, c.env),
    getRepoById(targetRepo, c.env),
  ]);

  if (!sourceRepoObj) {
    return c.json({ error: 'Source repository not found' }, 404);
  }
  if (!targetRepoObj) {
    return c.json({ error: 'Target repository not found' }, 404);
  }
  if (areSamePhysicalRepo(sourceRepoObj.meta, targetRepoObj.meta)) {
    return c.json(
      { error: 'Source and target repositories point to the same physical repository' },
      400,
    );
  }
  if (targetRepoObj.meta.status !== 'active') {
    return c.json({ error: 'Target repository must have status active' }, 400);
  }

  const jobId = crypto.randomUUID();
  const job: RepoMigrationJob = {
    jobId,
    sourceRepo,
    targetRepo,
    status: 'running',
    cursor: null,
    total: 0,
    migrated: 0,
    failed: 0,
    errors: [],
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };

  await saveJob(job, c.env);

  sourceRepoObj.meta.status = 'draining';
  await dbService.upsertRepo(c.env.DB!, sourceRepoObj.meta);
  invalidateRepoCache();

  // Start migration async
  c.executionCtx.waitUntil(migrateRepo(job, c.env));

  return c.json({ success: true, jobId });
});

repoApi.get('/migrations/:jobId', requireD1, async (c) => {
  const jobId = c.req.param('jobId');

  const task = await dbService.getTask(c.env.DB!, jobId);
  if (!task) {
    return c.json({ error: 'Migration job not found' }, 404);
  }

  const cursor =
    typeof task.sourcePath === 'string' && task.sourcePath.length > 0 ? task.sourcePath : null;
  const errors = parseMigrationErrors(task.error);
  const failed = Math.max(task.failedFiles ?? 0, errors.length);

  return c.json({
    jobId: task.id,
    sourceRepo: task.sourceRepoId || '',
    targetRepo: task.targetRepoId || '',
    status: task.status,
    cursor,
    total: task.totalFiles ?? 0,
    migrated: task.migratedFiles ?? 0,
    failed,
    errors,
    errorCount: errors.length,
    startedAt: task.startTime,
    updatedAt: task.lastUpdate,
  });
});

repoApi.post('/migrations/:jobId/resume', requireD1, async (c) => {
  const jobId = c.req.param('jobId');

  const task = await dbService.getTask(c.env.DB!, jobId);
  if (!task) {
    return c.json({ error: 'Migration job not found' }, 404);
  }

  if (task.status !== 'paused') {
    return c.json({ error: `Migration job is not paused (current status: ${task.status})` }, 400);
  }

  const job = rehydrateMigrationJob(task, 'running');

  await saveJob(job, c.env);
  c.executionCtx.waitUntil(migrateRepo(job, c.env));

  return c.json({
    success: true,
    jobId: job.jobId,
    status: job.status,
    cursor: job.cursor,
  });
});

export default repoApi;
