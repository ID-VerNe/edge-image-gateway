import { Bindings } from '../types/env';
import { githubService } from './github';
import { getRepoById, RepoMeta } from './repoRouter';
import { buildUpsertTaskStatement, dbService } from './database';
import { runWithConcurrency } from '../utils/cache';
import { logger } from '../utils/logger';

export interface RepoMigrationJob {
  jobId: string;
  sourceRepo: string;
  targetRepo: string;
  status: 'running' | 'paused' | 'done' | 'failed';
  cursor: string | null; // The last processed file path
  total: number;
  migrated: number;
  failed: number;
  errors: { path: string; reason: string }[];
  startedAt: number;
  updatedAt: number;
}

export const areSamePhysicalRepo = (a: RepoMeta, b: RepoMeta): boolean =>
  a.owner.toLowerCase() === b.owner.toLowerCase() &&
  a.name.toLowerCase() === b.name.toLowerCase() &&
  (a.branch || 'main').toLowerCase() === (b.branch || 'main').toLowerCase();

export const parseMigrationErrors = (raw: unknown): { path: string; reason: string }[] => {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [{ path: 'GENERAL', reason: raw }];
  } catch {
    return [{ path: 'GENERAL', reason: raw }];
  }
};

export interface PersistedMigrationTaskLike {
  id: string;
  sourcePath?: string | null;
  source_path?: string | null;
  sourceRepoId?: string | null;
  source_repo_id?: string | null;
  targetRepoId?: string | null;
  target_repo_id?: string | null;
  totalFiles?: number | null;
  total_files?: number | null;
  migratedFiles?: number | null;
  migrated_files?: number | null;
  failedFiles?: number | null;
  failed_files?: number | null;
  error?: unknown;
  startTime?: number | null;
  start_time?: string | number | null;
}

export const rehydrateMigrationJob = (
  task: PersistedMigrationTaskLike,
  status: RepoMigrationJob['status'] = 'running',
): RepoMigrationJob => {
  const rawCursor = task.sourcePath ?? task.source_path;
  const cursor = typeof rawCursor === 'string' && rawCursor.length > 0 ? rawCursor : null;
  const errors = parseMigrationErrors(task.error);
  const rawTotal = task.totalFiles ?? task.total_files;
  const rawMigrated = task.migratedFiles ?? task.migrated_files;
  const rawFailed = task.failedFiles ?? task.failed_files;
  const total = typeof rawTotal === 'number' && Number.isFinite(rawTotal) ? rawTotal : 0;
  const migrated =
    typeof rawMigrated === 'number' && Number.isFinite(rawMigrated) ? rawMigrated : 0;
  const persistedFailed =
    typeof rawFailed === 'number' && Number.isFinite(rawFailed) ? rawFailed : 0;

  let startedAt = Date.now();
  if (typeof task.startTime === 'number' && Number.isFinite(task.startTime)) {
    startedAt = task.startTime;
  } else if (typeof task.start_time === 'number' && Number.isFinite(task.start_time)) {
    startedAt = task.start_time;
  } else if (typeof task.start_time === 'string' && task.start_time.length > 0) {
    const parsed = new Date(task.start_time).getTime();
    if (Number.isFinite(parsed)) startedAt = parsed;
  }

  return {
    jobId: task.id,
    sourceRepo: (task.sourceRepoId ?? task.source_repo_id ?? '') as string,
    targetRepo: (task.targetRepoId ?? task.target_repo_id ?? '') as string,
    status,
    cursor,
    total,
    migrated,
    failed: Math.max(persistedFailed, errors.length),
    errors,
    startedAt,
    updatedAt: Date.now(),
  };
};

const toMigrationTask = (job: RepoMigrationJob) => ({
  id: job.jobId,
  sourcePath: job.cursor || '',
  targetPath: '',
  status: job.status,
  fileSize: 0,
  sourceRepoId: job.sourceRepo,
  targetRepoId: job.targetRepo,
  totalFiles: job.total,
  migratedFiles: job.migrated,
  failedFiles: job.failed,
  error: job.errors.length > 0 ? JSON.stringify(job.errors) : null,
  startTime: job.startedAt,
  lastUpdate: job.updatedAt,
});

export const saveJob = async (job: RepoMigrationJob, env: Bindings) => {
  if (!env.DB) {
    throw new Error('Database (D1) is not configured for this deployment');
  }
  job.updatedAt = Date.now();
  await dbService.upsertTask(env.DB, toMigrationTask(job));
};

const READ_CONCURRENCY = 5;
const D1_CHUNK_SIZE = 15;

interface MigrationFileEntry {
  path: string;
  sha: string;
  size: number;
}

interface PreparedFile {
  file: MigrationFileEntry;
  existsInTarget: boolean;
  content?: string;
  error?: unknown;
}

// @lat: [[repoMigration#Migration Flow]]
export const migrateRepo = async (job: RepoMigrationJob, env: Bindings) => {
  if (job.sourceRepo === job.targetRepo) {
    job.status = 'failed';
    job.errors.push({
      path: 'INIT',
      reason: 'Source and target repositories must be different',
    });
    job.failed = Math.max(job.failed, job.errors.length);
    await saveJob(job, env);
    return;
  }

  const sourceRepoObj = await getRepoById(job.sourceRepo, env);
  const targetRepoObj = await getRepoById(job.targetRepo, env);

  if (!sourceRepoObj || !targetRepoObj) {
    job.status = 'failed';
    job.errors.push({
      path: 'INIT',
      reason: 'Source or target repository not found',
    });
    job.failed = Math.max(job.failed, job.errors.length);
    await saveJob(job, env);
    return;
  }

  if (areSamePhysicalRepo(sourceRepoObj.meta, targetRepoObj.meta)) {
    job.status = 'failed';
    job.errors.push({
      path: 'INIT',
      reason: 'Source and target repositories point to the same physical repository',
    });
    job.failed = Math.max(job.failed, job.errors.length);
    await saveJob(job, env);
    return;
  }

  try {
    const [treeData, targetTreeData] = await Promise.all([
      githubService.getTree(sourceRepoObj, true, env),
      githubService.getTree(targetRepoObj, true, env),
    ]);

    if (!treeData || !treeData.tree) {
      throw new Error('Failed to fetch source tree');
    }

    // Empty/uninitialized target repos return null (404/409); treat as empty target set.
    const targetTreeTruncated = Boolean(targetTreeData?.truncated);
    const targetPaths = new Set<string>();
    if (targetTreeData && Array.isArray(targetTreeData.tree)) {
      for (const item of targetTreeData.tree) {
        if (item.type === 'blob' && item.path) {
          targetPaths.add(item.path);
        }
      }
    }

    const files: MigrationFileEntry[] = treeData.tree
      .filter((item: any) => item.type === 'blob')
      .map((item: any) => ({
        path: item.path,
        sha: item.sha,
        size: item.size || 0,
      }))
      .sort((a: MigrationFileEntry, b: MigrationFileEntry) =>
        a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
      );

    let startIndex = 0;
    if (job.cursor) {
      const idx = files.findIndex((f) => f.path > (job.cursor as string));
      if (idx !== -1) startIndex = idx;
      else startIndex = files.length; // Already done
    }

    const remainingFiles = files.length - startIndex;
    if (job.total <= 0) {
      job.total = job.cursor ? job.migrated + job.failed + remainingFiles : files.length;
    } else {
      job.total = Math.max(job.total, job.migrated + job.failed + remainingFiles);
    }

    for (let chunkStart = startIndex; chunkStart < files.length; chunkStart += D1_CHUNK_SIZE) {
      const chunk = files.slice(chunkStart, chunkStart + D1_CHUNK_SIZE);

      // 1. Prefetch source payloads with bounded concurrency (skipping files already in target)
      const settled = await runWithConcurrency(
        chunk,
        READ_CONCURRENCY,
        async (file): Promise<PreparedFile> => {
          let existsInTarget = targetPaths.has(file.path);
          if (!existsInTarget && targetTreeTruncated) {
            existsInTarget = await githubService.fileExists(file.path, targetRepoObj, env);
          }
          if (existsInTarget) {
            return { file, existsInTarget: true };
          }

          const sourceData = await githubService.getFile(file.path, sourceRepoObj, env);
          if (!sourceData || Array.isArray(sourceData)) {
            throw new Error('Source file not found or is dir');
          }
          const content = await githubService.getFileContentBase64(
            file.path,
            sourceRepoObj,
            sourceData,
            env,
          );
          return { file, existsInTarget: false, content };
        },
      );
      const prepared: PreparedFile[] = settled.map((result, index) =>
        result.status === 'fulfilled'
          ? result.value
          : { file: chunk[index], existsInTarget: false, error: result.reason },
      );

      // 2. Pace putFile writes sequentially to avoid GitHub branch conflicts
      const copiedFiles: MigrationFileEntry[] = [];
      let rateLimited = false;

      for (const item of prepared) {
        if (item.error) {
          job.failed++;
          job.errors.push({ path: item.file.path, reason: String(item.error) });
          continue;
        }

        if (!item.existsInTarget) {
          try {
            const putRes = await githubService.putFile(
              item.file.path,
              targetRepoObj,
              item.content!,
              `Migrate ${item.file.path} from ${job.sourceRepo}`,
              env,
            );

            if (!putRes.ok) {
              if (putRes.status === 403 && putRes.headers.get('X-RateLimit-Remaining') === '0') {
                rateLimited = true;
                break;
              }
              throw new Error(`Write target failed: ${await putRes.text()}`);
            }
            targetPaths.add(item.file.path);
          } catch (e: any) {
            job.failed++;
            job.errors.push({ path: item.file.path, reason: String(e) });
            continue;
          }
        }

        copiedFiles.push(item.file);
      }

      // 3. Commit chunked D1 path + repo updates together with saveJob in one DB.batch
      if (copiedFiles.length > 0) {
        job.migrated += copiedFiles.length;
        job.cursor = copiedFiles[copiedFiles.length - 1].path;
        job.updatedAt = Date.now();
        if (rateLimited) {
          job.status = 'paused';
        }

        if (env.DB) {
          const totalBytes = copiedFiles.reduce((sum, f) => sum + f.size, 0);
          const batch = [
            ...copiedFiles.map((f) =>
              env
                .DB!.prepare(
                  `INSERT INTO paths (path, repo_id, size_bytes) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET repo_id = excluded.repo_id, size_bytes = excluded.size_bytes`,
                )
                .bind(f.path, job.targetRepo, f.size),
            ),
            env.DB.prepare(
              `UPDATE repos SET used_bytes = used_bytes + ?, file_count = file_count + ? WHERE id = ?`,
            ).bind(totalBytes, copiedFiles.length, job.targetRepo),
            env.DB.prepare(
              `UPDATE repos SET used_bytes = MAX(0, used_bytes - ?), file_count = MAX(0, file_count - ?) WHERE id = ?`,
            ).bind(totalBytes, copiedFiles.length, job.sourceRepo),
            buildUpsertTaskStatement(env.DB, toMigrationTask(job)),
          ];
          await env.DB.batch(batch);
        }

        // 4. Delete source files for this chunk ONLY after the D1 batch succeeds
        for (const f of copiedFiles) {
          const delRes = await githubService.deleteFile(
            f.path,
            sourceRepoObj,
            f.sha,
            `Delete source after migration ${job.jobId}`,
            env,
          );

          if (delRes.status === 403 && delRes.headers.get('X-RateLimit-Remaining') === '0') {
            rateLimited = true;
            break;
          }

          if (!delRes.ok && delRes.status !== 404) {
            logger.error('source_deletion_failed', {
              path: f.path,
              jobId: job.jobId,
              status: delRes.status,
            });
            // We don't throw here because the file is already safely in target and indexed.
            // Leaving a ghost file in source is better than failing the whole migration.
          }
        }
      }

      if (rateLimited) {
        if (job.status !== 'paused') {
          job.status = 'paused';
          await saveJob(job, env);
        }
        return;
      }
    }

    job.status = 'done';
    await saveJob(job, env);

    if (job.failed === 0 && env.DB) {
      await env.DB.prepare(
        `UPDATE repos SET status = 'archived', used_bytes = 0, file_count = 0 WHERE id = ?`,
      )
        .bind(job.sourceRepo)
        .run();
    }
  } catch (e: any) {
    job.status = 'failed';
    job.errors.push({ path: 'GENERAL', reason: String(e) });
    job.failed = Math.max(job.failed, job.errors.length);
    await saveJob(job, env);
  }
};
