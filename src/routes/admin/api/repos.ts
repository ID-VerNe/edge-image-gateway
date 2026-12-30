import { Hono } from 'hono';
import { AppEnvironment } from '../../../types/env';
import {
  listAllRepos,
  RepoMeta,
  getCurrentWriteId,
  getRepoSnapshot,
  getTokenFromEnv,
  getRepoById,
  invalidateRepoCache,
} from '../../../services/repoRouter';
import { Buffer } from 'node:buffer';
import { githubService } from '../../../services/github';
import { logger } from '../../../utils/logger';
import { dbService } from '../../../services/database';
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
  c.executionCtx.waitUntil(logger.recordAudit(c, 'SWITCH_WRITE_REPO', { target: repo }));
  const { repos, currentWriteId } = await getRepoSnapshot(c.env, true);
  return c.json({ success: true, currentWriteId, repos });
});

repoApi.post('/', requireD1, async (c) => {
  const body = (await c.req.json()) as any;
  const { id, owner, name, branch, capacityLimitBytes, tokenSecretName } = body;

  if (!id || !owner || !name) return c.json({ error: 'Missing required fields' }, 400);

  const token = getTokenFromEnv(c.env, tokenSecretName || 'GITHUB_TOKEN');

  // Use a temporary ResolvedRepo object for GitHubService
  const tempRepo = {
    meta: { owner, name, branch: branch || 'main' } as any,
    token,
  };

  // 1. Check if physical repo exists
  const exists = await githubService.fileExists('', tempRepo);

  if (!exists) {
    // 2. Try to create the repo if missing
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

    // 3. Initialize with .keep file to create the branch
    await githubService.putFile(
      '.keep',
      tempRepo,
      Buffer.from('Storage initialized').toString('base64'),
      'Initial commit via Edge Image Gateway',
    );
  }

  // 4. Register in D1 (Phase 3 primary)
  const allRepos = await listAllRepos(c.env, true);
  const existsInRegistry = allRepos.some((r) => r.id === id);
  if (existsInRegistry) return c.json({ error: 'Repository ID already exists' }, 400);

  // Check for duplicate physical repository (owner/name)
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

  const newRepo: RepoMeta = {
    id,
    owner,
    name,
    branch: branch || 'main',
    status: 'active',
    createdAt: new Date().toISOString(),
    sizeBytes: 0,
    fileCount: 0,
    capacityLimitBytes: capacityLimitBytes || 5 * 1024 * 1024 * 1024, // 5GB
    tokenSecretName: tokenSecretName || 'GITHUB_TOKEN',
  };

  await dbService.upsertRepo(c.env.DB!, newRepo);

  c.executionCtx.waitUntil(logger.recordAudit(c, 'CREATE_REPO', { id, owner, name }));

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

  const allRepos = await listAllRepos(c.env, true);
  const repo = allRepos.find((r) => r.id === oldId);
  if (!repo) return c.json({ error: 'Repo not found' }, 404);

  // If ID changed, check if new ID exists
  if (newId && newId !== oldId) {
    const conflict = allRepos.find((r) => r.id === newId);
    if (conflict) return c.json({ error: 'New Repository ID already exists' }, 400);
  }

  const updatedRepo: RepoMeta = {
    ...repo,
    id: newId || repo.id,
    owner: owner || repo.owner,
    name: name || repo.name,
    branch: branch || repo.branch,
    capacityLimitBytes: capacityLimitBytes || repo.capacityLimitBytes,
    tokenSecretName: tokenSecretName || repo.tokenSecretName,
    status: (status as RepoMeta['status']) || repo.status,
  };

  if (newId && newId !== oldId) {
    await c.env.DB!.prepare('DELETE FROM repos WHERE id = ?').bind(oldId).run();
    const currentWrite = await getCurrentWriteId(c.env);
    if (currentWrite === oldId) {
      await dbService.setConfig(c.env.DB!, 'route::current_write', newId);
    }
  }
  await dbService.upsertRepo(c.env.DB!, updatedRepo);

  c.executionCtx.waitUntil(logger.recordAudit(c, 'UPDATE_REPO', { id: oldId, ...body }));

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
    repo.meta.status = 'active';

    await dbService.upsertRepo(c.env.DB!, repo.meta);

    c.executionCtx.waitUntil(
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
