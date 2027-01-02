import { Hono } from 'hono';
import { Buffer } from 'node:buffer';
import { AppEnvironment } from '../../../../types/env';
import {
  getRepoById,
  listAllRepos,
  resolveForRead,
  resolveForWrite,
  ResolvedRepo,
} from '../../../../services/repoRouter';
import { githubService } from '../../../../services/github';
import { purgeBatchFilesCache, purgeDirectoryCache, purgeFileCache } from '../../../../utils/cache';
import { logger } from '../../../../utils/logger';
import {
  buildDecrementRepoUsageStatement,
  buildDeletePathStatement,
  buildIncrementRepoUsageStatement,
  buildUpsertPathStatement,
  dbService,
} from '../../../../services/database';
import { normalizePath } from '../../../../utils/path';
import { checkPathPrefix } from '../../../../middleware/adminAuth';
import { requireD1 } from '../../../../middleware/requireD1';
import { mapGitHubError, sanitizeErrorMessage } from '../../../../utils/githubError';

const mutateApi = new Hono<AppEnvironment>();

const MAX_DELETE_BATCH = 50;

const isAdminUser = (c: any): boolean => {
  const user = c.get('user');
  return user && !user.email.startsWith('token:');
};

mutateApi.post('/mkdir', async (c) => {
  try {
    const body = (await c.req.json()) as any;
    let path = (body.path || '').replace(/^\/+|\/+$/g, '');
    if (!path) return c.json({ error: 'Path is required' }, 400);
    if (!normalizePath('/' + path))
      return c.json({ error: 'Invalid path or path traversal detected' }, 400);

    const tokenInfo = c.get('tokenInfo' as any);
    const prefixCheck = checkPathPrefix(tokenInfo, path);
    if (!prefixCheck.ok) return c.json({ error: prefixCheck.error }, 403);

    const fullPath = `${path}/.keep`;
    const repo = await resolveForWrite(c.env);

    const githubRes = await githubService.putFile(
      fullPath,
      repo,
      Buffer.from('Folder kept alive by Edge Image Gateway').toString('base64'),
      `Create folder ${path} via Admin UI`,
    );

    if (!githubRes.ok) {
      const mapped = mapGitHubError(githubRes.status, 'Failed to create folder');
      return c.json({ error: mapped.error }, mapped.status as any);
    }

    if (c.env.DB) {
      await dbService.recordFileAddition(c.env.DB, fullPath, repo.meta.id, 0);
      await dbService.upsertRepo(c.env.DB, repo.meta);
    }

    c.executionCtx.waitUntil(logger.recordAudit(c, 'MKDIR', { path }));

    return c.json({ success: true, path });
  } catch (err: any) {
    logger.captureError(c, err, { event: 'mkdir_failed' });
    return c.json({ error: 'Failed to create folder' }, 500);
  }
});

const scheduleWaitUntil = (c: any, promise: Promise<unknown>) => {
  try {
    c.executionCtx.waitUntil(promise);
  } catch {
    void promise;
  }
};

mutateApi.post('/batch-delete', async (c) => {
  try {
    const body = (await c.req.json().catch(() => null)) as {
      paths?: unknown;
      repoId?: unknown;
    } | null;

    if (!body || !Array.isArray(body.paths) || body.paths.length === 0) {
      return c.json({ error: 'Non-empty paths array is required' }, 400);
    }

    if (body.paths.length > MAX_DELETE_BATCH) {
      return c.json(
        {
          error: `Too many files to delete (${body.paths.length}). Maximum is ${MAX_DELETE_BATCH} per request.`,
        },
        400,
      );
    }

    const tokenInfo = c.get('tokenInfo' as any);
    const seen = new Set<string>();
    const validPaths: string[] = [];

    for (const raw of body.paths) {
      if (typeof raw !== 'string') {
        return c.json({ error: 'Invalid path entry in paths array' }, 400);
      }
      const trimmed = raw.replace(/^\/+|\/+$/g, '');
      const normalized = trimmed ? normalizePath('/' + trimmed) : null;
      if (!trimmed || !normalized || normalized === '/') {
        return c.json({ error: `Invalid path or path traversal detected: ${raw}` }, 400);
      }
      const cleanPath = normalized.replace(/^\/+/, '');
      const prefixCheck = checkPathPrefix(tokenInfo, cleanPath);
      if (!prefixCheck.ok) {
        return c.json({ error: prefixCheck.error }, 403);
      }
      if (!seen.has(cleanPath)) {
        seen.add(cleanPath);
        validPaths.push(cleanPath);
      }
    }

    const requestedRepoId = typeof body.repoId === 'string' ? body.repoId.trim() : '';
    let explicitRepo: ResolvedRepo | null = null;
    if (requestedRepoId) {
      explicitRepo = await getRepoById(requestedRepoId, c.env);
      if (!explicitRepo) {
        return c.json({ error: `Repository '${requestedRepoId}' not found` }, 404);
      }
    }

    // Group paths by target repository (single-repo fast path or batched D1 lookup)
    const groups = new Map<
      string,
      { repo: ResolvedRepo; items: Array<{ path: string; sizeBytes: number }> }
    >();

    const dbMetaMap = c.env.DB
      ? await dbService.getPathMetadataBatch(c.env.DB, validPaths).catch(() => new Map())
      : new Map<string, { repoId: string; sizeBytes: number }>();

    if (explicitRepo) {
      groups.set(explicitRepo.meta.id, {
        repo: explicitRepo,
        items: validPaths.map((p) => ({
          path: p,
          sizeBytes: dbMetaMap.get(p)?.sizeBytes || 0,
        })),
      });
    } else {
      const allRepos = await listAllRepos(c.env);
      if (allRepos.length <= 1) {
        const singleRepo = await resolveForRead(validPaths[0], c.env);
        groups.set(singleRepo.meta.id, {
          repo: singleRepo,
          items: validPaths.map((p) => ({
            path: p,
            sizeBytes: dbMetaMap.get(p)?.sizeBytes || 0,
          })),
        });
      } else {
        const repoCache = new Map<string, ResolvedRepo>();
        for (const p of validPaths) {
          const meta = dbMetaMap.get(p);
          let resolved: ResolvedRepo | null = null;
          if (meta?.repoId) {
            resolved = repoCache.get(meta.repoId) || (await getRepoById(meta.repoId, c.env));
            if (resolved) repoCache.set(meta.repoId, resolved);
          }
          if (!resolved) {
            resolved = await resolveForRead(p, c.env);
            repoCache.set(resolved.meta.id, resolved);
          }
          const groupKey = resolved.meta.id;
          let group = groups.get(groupKey);
          if (!group) {
            group = { repo: resolved, items: [] };
            groups.set(groupKey, group);
          }
          group.items.push({ path: p, sizeBytes: meta?.sizeBytes || 0 });
        }
      }
    }

    const deleted: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];
    const affectedRepoIds: string[] = [];
    let firstFatalStatus: number | null = null;
    let firstFatalError: string | null = null;

    const execCtx = (() => {
      try {
        return c.executionCtx;
      } catch {
        return undefined;
      }
    })();

    for (const [repoId, group] of groups.entries()) {
      const groupPaths = group.items.map((item) => item.path);
      const groupDeleted: Array<{ path: string; sizeBytes: number }> = [];

      const deleteSequentially = async () => {
        for (const item of group.items) {
          try {
            const fileData = await githubService.getFile(item.path, group.repo, c.env, execCtx);
            if (!fileData || Array.isArray(fileData)) {
              failed.push({ path: item.path, error: 'File not found' });
              continue;
            }
            const delRes = await githubService.deleteFile(
              item.path,
              group.repo,
              fileData.sha,
              `Delete ${item.path} (batch fallback) via Admin UI`,
              c.env,
              execCtx,
            );
            if (delRes.ok) {
              groupDeleted.push({
                path: item.path,
                sizeBytes: fileData.size || item.sizeBytes || 0,
              });
            } else {
              const mapped = mapGitHubError(delRes.status, 'Failed to delete file');
              failed.push({ path: item.path, error: mapped.error });
            }
          } catch (err: any) {
            failed.push({ path: item.path, error: sanitizeErrorMessage(err, 'Delete failed') });
          }
        }
      };

      const batchRes = await githubService.deleteFilesBatch(
        groupPaths,
        group.repo,
        `Batch delete ${groupPaths.length} file${groupPaths.length === 1 ? '' : 's'} via Admin UI`,
        c.env,
        execCtx,
      );

      if (batchRes.ok) {
        for (const item of group.items) {
          groupDeleted.push(item);
        }
      } else if (batchRes.fallbackEligible && !batchRes.conflict) {
        await deleteSequentially();
      } else {
        const mapped = mapGitHubError(batchRes.status, 'Failed to batch delete files');
        if (firstFatalStatus === null) {
          firstFatalStatus = mapped.status;
          firstFatalError = mapped.error;
        }
        for (const item of group.items) {
          failed.push({ path: item.path, error: mapped.error });
        }
      }

      if (groupDeleted.length > 0) {
        affectedRepoIds.push(repoId);
        let groupBytes = 0;
        for (const d of groupDeleted) {
          deleted.push(d.path);
          groupBytes += d.sizeBytes || 0;
        }

        if (c.env.DB) {
          const db = c.env.DB;
          const batch = [
            buildDecrementRepoUsageStatement(db, repoId, groupBytes, groupDeleted.length),
            ...groupDeleted.map((d) => buildDeletePathStatement(db, d.path)),
          ];
          await db.batch(batch);
        }
      }
    }

    if (deleted.length > 0) {
      scheduleWaitUntil(c, purgeBatchFilesCache(deleted, c.env, new URL(c.req.url).origin));
      scheduleWaitUntil(
        c,
        logger.recordAudit(c, 'DELETE_FILES_BATCH', {
          deletedCount: deleted.length,
          failedCount: failed.length,
          repoIds: affectedRepoIds,
          ...(requestedRepoId ? { repoId: requestedRepoId } : {}),
        }),
      );
    }

    if (deleted.length === 0 && firstFatalStatus !== null) {
      return c.json(
        {
          success: false,
          error: firstFatalError || 'Failed to batch delete files',
          deleted,
          failed,
          deletedCount: 0,
        },
        firstFatalStatus as any,
      );
    }

    return c.json({
      success: failed.length === 0,
      deleted,
      failed,
      deletedCount: deleted.length,
    });
  } catch (err: any) {
    logger.captureError(c, err, { event: 'batch_delete_failed' });
    return c.json({ error: 'Failed to batch delete files' }, 500);
  }
});

mutateApi.delete('/*', async (c) => {
  try {
    const reqUrl = new URL(c.req.url);
    let path = decodeURIComponent(reqUrl.pathname.replace('/admin/api/files/', ''));
    path = path.replace(/^\/+|\/+$/g, '');

    if (!normalizePath('/' + path)) {
      return c.json({ error: 'Invalid path or path traversal detected' }, 400);
    }

    const tokenInfo = c.get('tokenInfo' as any);
    const prefixCheck = checkPathPrefix(tokenInfo, path || '/');
    if (!prefixCheck.ok) return c.json({ error: prefixCheck.error }, 403);

    const isDir = c.req.query('type') === 'dir';
    const confirm = c.req.query('confirm');
    const requestedRepoId = c.req.query('repoId')?.trim() || '';
    const repo = requestedRepoId
      ? await getRepoById(requestedRepoId, c.env)
      : await resolveForRead(path, c.env);

    if (!repo) {
      return c.json({ error: `Repository '${requestedRepoId}' not found` }, 404);
    }

    if (isDir) {
      if (!path) {
        return c.json(
          {
            error: 'Empty path deletion is not allowed. Specify a directory path.',
          },
          400,
        );
      }
      if (confirm !== 'true') {
        return c.json({ error: 'Directory deletion requires confirm=true parameter' }, 400);
      }

      const treeData = await githubService.getTree(repo, true);
      if (!treeData) return c.json({ error: 'Failed to fetch repository tree' }, 500);

      const prefix = path ? `${path}/` : '';
      const itemsToDelete = treeData.tree.filter(
        (item: any) => item.type === 'blob' && (item.path === path || item.path.startsWith(prefix)),
      );

      if (itemsToDelete.length > MAX_DELETE_BATCH) {
        return c.json(
          {
            error: `Too many files to delete (${itemsToDelete.length}). Maximum is ${MAX_DELETE_BATCH} per request.`,
          },
          400,
        );
      }

      const authorizedItems = itemsToDelete.filter(
        (item: any) => checkPathPrefix(tokenInfo, item.path).ok,
      );

      let deletedCount = 0;
      let deletedBytes = 0;
      const deletedPaths: string[] = [];

      const deleteSequentially = async () => {
        for (const item of authorizedItems) {
          const delRes = await githubService.deleteFile(
            item.path,
            repo,
            item.sha,
            `Delete ${item.path} (recursive dir delete) via Admin UI`,
          );
          if (delRes.ok) {
            deletedCount++;
            deletedBytes += item.size || 0;
            deletedPaths.push(item.path);
          }
        }
      };

      if (authorizedItems.length === 1) {
        await deleteSequentially();
      } else if (authorizedItems.length > 1) {
        const batchRes = await githubService.deleteFilesBatch(
          authorizedItems.map((item: any) => item.path),
          repo,
          `Delete directory ${path} (${authorizedItems.length} files) via Admin UI`,
          c.env,
          c.executionCtx,
        );

        if (batchRes.ok) {
          deletedCount = authorizedItems.length;
          deletedBytes = authorizedItems.reduce(
            (sum: number, item: any) => sum + (item.size || 0),
            0,
          );
          for (const item of authorizedItems) {
            deletedPaths.push(item.path);
          }
        } else if (batchRes.fallbackEligible && !batchRes.conflict) {
          await deleteSequentially();
        } else {
          const mapped = mapGitHubError(batchRes.status, 'Failed to delete directory');
          return c.json({ error: mapped.error }, mapped.status as any);
        }
      }

      if (deletedCount > 0 && c.env.DB) {
        const db = c.env.DB;
        const batch = [
          buildDecrementRepoUsageStatement(db, repo.meta.id, deletedBytes, deletedCount),
          ...deletedPaths.map((deletedPath: string) => buildDeletePathStatement(db, deletedPath)),
        ];
        await db.batch(batch);
      }

      if (deletedCount > 0) {
        // 目录删除不阻塞响应：R2 按前缀一次清、边缘逐条删（有上限），见 utils/cache.ts
        scheduleWaitUntil(
          c,
          purgeDirectoryCache(path, deletedPaths, c.env, new URL(c.req.url).origin),
        );
      }

      scheduleWaitUntil(
        c,
        logger.recordAudit(c, 'DELETE_DIR', { path, deletedCount, repoId: repo.meta.id }),
      );
      return c.json({ success: true, deletedCount });
    }

    const fileData = await githubService.getFile(path, repo);
    if (!fileData || Array.isArray(fileData)) return c.json({ error: 'File not found' }, 404);

    const delRes = await githubService.deleteFile(
      path,
      repo,
      fileData.sha,
      `Delete ${path} via Admin UI`,
    );

    if (!delRes.ok) {
      return c.json({ error: 'Failed to delete file' }, 500);
    }

    if (c.env.DB) {
      await dbService.recordFileDeletion(c.env.DB, path, repo.meta.id, fileData.size || 0);
    }

    scheduleWaitUntil(c, purgeFileCache(path, c.env, new URL(c.req.url).origin));
    scheduleWaitUntil(c, logger.recordAudit(c, 'DELETE_FILE', { path, repoId: repo.meta.id }));

    return c.json({ success: true, path });
  } catch (err: any) {
    logger.captureError(c, err, { event: 'delete_failed' });
    return c.json({ error: 'Failed to delete' }, 500);
  }
});

export interface MigrationTask {
  id: string;
  sourcePath: string;
  targetPath: string;
  status: 'pending' | 'copied' | 'verified' | 'src_deleted' | 'indexed' | 'done' | 'failed';
  error?: string;
  startTime: number;
  lastUpdate: number;
  fileSize?: number;
  sourceRepoId?: string;
  targetRepoId?: string;
  createdBy?: string;
}

const MIGRATION_TIMEOUT_MS = 25_000;
const MAX_RETRIES = 3;

const retry = async <T>(fn: () => Promise<T>, label: string): Promise<T> => {
  let lastErr: any;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (e: any) {
      lastErr = e;
      if (e?.nonRetryable) {
        throw e;
      }
      if (attempt < MAX_RETRIES - 1) {
        const delay = 1000 * Math.pow(2, attempt);
        logger.warn('migration_retry', {
          label,
          attempt: attempt + 1,
          delay,
          error: e.message,
        });
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw lastErr;
};

const runWithTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Migration timed out after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise.finally(() => clearTimeout(timer)), timeout]);
};

export const sanitizeMigrationError = (err: unknown): string => {
  return sanitizeErrorMessage(err, 'Migration failed');
};

export const runMigration = async (taskId: string, c: any) => {
  const db = c.env.DB;

  const persistTask = async (task: MigrationTask) => {
    if (db) {
      try {
        await dbService.upsertTask(db, task);
      } catch (e: any) {
        logger.error('d1_persist_task_failed', {
          id: taskId,
          error: e.message,
        });
      }
    }
  };

  let task: MigrationTask | null = null;

  try {
    task = null;
    if (db) {
      try {
        task = (await dbService.getTask(db, taskId)) as MigrationTask | null;
      } catch (e) {
        /* fallback below */
      }
    }

    if (!task) return;

    const t = task!;

    // Retain resolved repos and source SHA across stages to avoid redundant D1 & GitHub reads
    let sourceRepo: ResolvedRepo | null = null;
    let targetRepo: ResolvedRepo | null = null;
    let sourceSha: string | null = null;

    await runWithTimeout(
      (async () => {
        if (t.status === 'pending') {
          sourceRepo = await retry(() => resolveForRead(t.sourcePath, c.env), 'resolveForRead');
          const sourceData = await retry(async () => {
            const data = await githubService.getFile(t.sourcePath, sourceRepo!);
            if (Array.isArray(data)) {
              const dirErr = new Error('Folders cannot be moved or renamed') as Error & {
                nonRetryable?: boolean;
              };
              dirErr.nonRetryable = true;
              throw dirErr;
            }
            if (!data) throw new Error('Source file not found');
            return data;
          }, 'getFile');
          sourceSha = sourceData.sha;
          const content = await retry(
            () => githubService.getFileContentBase64(t.sourcePath, sourceRepo!, sourceData, c.env),
            'getFileContentBase64',
          );
          const fileSize = sourceData.size || 0;
          targetRepo = await retry(() => resolveForWrite(c.env, fileSize), 'resolveForWrite');

          const putRes = await retry(async () => {
            const res = await githubService.putFile(
              t.targetPath,
              targetRepo!,
              content,
              `Move ${t.sourcePath} (Task: ${taskId})`,
            );
            if (!res.ok) throw new Error(`Copy failed: HTTP ${res.status}`);
            return res;
          }, 'putFile');

          let putVerified = false;
          try {
            const putJson = (await putRes.json()) as any;
            if (putJson?.content?.sha) {
              putVerified = true;
            }
          } catch {
            // Non-JSON or empty response body; verify via HEAD in copied stage
          }

          t.lastUpdate = Date.now();
          t.fileSize = fileSize;
          t.sourceRepoId = sourceRepo.meta.id;
          t.targetRepoId = targetRepo.meta.id;

          if (putVerified) {
            t.status = 'verified';
            await persistTask(t);
          } else {
            t.status = 'copied';
          }
        }

        if (t.status === 'copied') {
          if (!targetRepo) {
            targetRepo = await retry(
              () => resolveForRead(t.targetPath, c.env),
              'resolveForRead(verify)',
            );
          }
          await retry(async () => {
            const exists = await githubService.fileExists(t.targetPath, targetRepo!);
            if (!exists) throw new Error('Target verification failed');
          }, 'fileExists(verify)');

          t.status = 'verified';
          t.lastUpdate = Date.now();
          await persistTask(t);
        }

        if (t.status === 'verified') {
          if (!sourceRepo) {
            sourceRepo = await retry(
              () => resolveForRead(t.sourcePath, c.env),
              'resolveForRead(delete)',
            );
          }
          if (!sourceSha) {
            const sourceData = await githubService.getFile(t.sourcePath, sourceRepo);
            if (sourceData && !Array.isArray(sourceData)) {
              sourceSha = sourceData.sha;
            }
          }
          if (sourceSha) {
            await retry(async () => {
              const delRes = await githubService.deleteFile(
                t.sourcePath,
                sourceRepo!,
                sourceSha!,
                `Delete source after migration ${taskId}`,
              );
              if (!delRes.ok && delRes.status !== 404)
                throw new Error(`Source deletion failed (${delRes.status})`);
            }, 'deleteFile');
          }
          t.status = 'src_deleted';
          t.lastUpdate = Date.now();
        }

        if (t.status === 'src_deleted') {
          const size = t.fileSize || 0;
          if (db && t.targetRepoId && t.sourceRepoId) {
            try {
              const batch = [
                buildIncrementRepoUsageStatement(db, t.targetRepoId, size, 1),
                buildUpsertPathStatement(db, t.targetPath, t.targetRepoId, size),
                buildDecrementRepoUsageStatement(db, t.sourceRepoId, size, 1),
                buildDeletePathStatement(db, t.sourcePath),
              ];
              await db.batch(batch);
            } catch (e: any) {
              logger.error('d1_migration_commit_failed', {
                id: taskId,
                error: e.message,
              });
            }
          }

          t.status = 'indexed';
          t.lastUpdate = Date.now();
        }

        if (t.status === 'indexed') {
          c.executionCtx.waitUntil(purgeFileCache(t.sourcePath, c.env, new URL(c.req.url).origin));

          t.status = 'done';
          t.lastUpdate = Date.now();
          await persistTask(t);
          c.executionCtx.waitUntil(
            logger.recordAudit(c, 'MOVE_FILE', {
              source: t.sourcePath,
              target: t.targetPath,
            }),
          );
        }
      })(),
      MIGRATION_TIMEOUT_MS,
      `migration:${taskId}`,
    );
  } catch (err: any) {
    console.error(`Migration ${taskId} failed:`, err);
    if (db) {
      try {
        const failedTask: MigrationTask = {
          id: taskId,
          sourcePath: task?.sourcePath || '',
          targetPath: task?.targetPath || '',
          status: 'failed',
          error: sanitizeMigrationError(err),
          startTime: task?.startTime || Date.now(),
          lastUpdate: Date.now(),
          fileSize: task?.fileSize,
          sourceRepoId: task?.sourceRepoId,
          targetRepoId: task?.targetRepoId,
        };
        await dbService.upsertTask(db, failedTask);
      } catch (e) {
        logger.error('d1_persist_migration_failure_failed', {
          id: taskId,
          error: String(e),
        });
      }
    }
  }
};

const enqueueMigrationTask = async (c: any, sourcePath: string, targetPath: string) => {
  if (sourcePath === targetPath) return c.json({ success: true, taskId: 'noop' });

  const tokenInfo = c.get('tokenInfo' as any);
  const prefixCheck = checkPathPrefix(tokenInfo, sourcePath, targetPath);
  if (!prefixCheck.ok) return c.json({ error: prefixCheck.error }, 403);

  const taskId = crypto.randomUUID();
  const task: MigrationTask = {
    id: taskId,
    sourcePath,
    targetPath,
    status: 'pending',
    startTime: Date.now(),
    lastUpdate: Date.now(),
    createdBy: c.get('user')?.email || 'unknown',
  };

  if (c.env.DB) {
    await dbService.upsertTask(c.env.DB, task);
    c.executionCtx.waitUntil(runMigration(taskId, c));
  }

  return c.json({ success: true, taskId, status: 'pending' });
};

mutateApi.post('/mutate', requireD1, async (c) => {
  try {
    const body = (await c.req.json()) as any;
    const { action, path, newPath } = body;

    if (action === 'rename') {
      if (!path || !newPath) return c.json({ error: 'Source and target paths are required' }, 400);
      if (!normalizePath('/' + path) || !normalizePath('/' + newPath)) {
        return c.json({ error: 'Invalid path or path traversal detected' }, 400);
      }
      return enqueueMigrationTask(c, path, newPath);
    }

    return c.json({ error: 'Unsupported action' }, 400);
  } catch (err: any) {
    logger.captureError(c, err, { event: 'mutate_general_failed' });
    return c.json({ error: 'Operation failed' }, 500);
  }
});

mutateApi.get('/migrations/:id', requireD1, async (c) => {
  const taskId = c.req.param('id');
  const tokenInfo = c.get('tokenInfo' as any);
  const isAdmin = isAdminUser(c);

  if (c.env.DB) {
    try {
      const task = (await dbService.getTask(c.env.DB, taskId)) as MigrationTask | null;
      if (task) {
        if (!isAdmin && tokenInfo?.pathPrefix) {
          const prefixCheck = checkPathPrefix(tokenInfo, task.sourcePath, task.targetPath);
          if (!prefixCheck.ok) return c.json({ error: 'Access denied' }, 403);
        }
        return c.json(task);
      }
    } catch (e) {
      /* ignore */
    }
  }

  return c.json({ error: 'Task not found' }, 404);
});

mutateApi.post('/:path{.+}/move', requireD1, async (c) => {
  try {
    const body = (await c.req.json()) as any;
    const sourcePath = c.req.param('path');
    const targetDir = (body.targetDir || '').replace(/^\/+|\/+$/g, '');
    if (!normalizePath('/' + sourcePath) || (targetDir && !normalizePath('/' + targetDir))) {
      return c.json({ error: 'Invalid path or path traversal detected' }, 400);
    }
    const fileName = sourcePath.split('/').pop() || '';
    const targetPath = targetDir ? `${targetDir}/${fileName}` : fileName;

    return enqueueMigrationTask(c, sourcePath, targetPath);
  } catch (err: any) {
    logger.captureError(c, err, { event: 'move_failed' });
    return c.json({ error: 'Operation failed' }, 500);
  }
});

export default mutateApi;
