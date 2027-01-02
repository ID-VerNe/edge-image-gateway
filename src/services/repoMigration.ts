import { Bindings } from '../types/env';
import { GitHubRateLimitError, githubService } from './github';
import { getRepoById, RepoMeta } from './repoRouter';
import {
  buildDecrementRepoUsageStatement,
  buildIncrementRepoUsageStatement,
  buildUpsertPathStatement,
  buildUpsertTaskStatement,
  dbService,
} from './database';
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
const BLOB_UPLOAD_CONCURRENCY = 5;
export const MIGRATION_CHUNK_SIZE = 25;
export const MIGRATION_CHUNK_MAX_BYTES = 16 * 1024 * 1024;
export const MIGRATION_SOFT_TIME_BUDGET_MS = 20_000;

export interface MigrateRepoOptions {
  chunkSize?: number;
  maxChunkBytes?: number;
  timeBudgetMs?: number;
}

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
  rateLimited?: boolean;
}

const isRateLimitError = (err: unknown): boolean =>
  err instanceof GitHubRateLimitError ||
  Boolean(err && typeof err === 'object' && (err as { rateLimited?: boolean }).rateLimited);

const isRateLimitResponse = (res: Response): boolean =>
  res.status === 403 && res.headers.get('X-RateLimit-Remaining') === '0';

// @lat: [[repoMigration#Migration Flow]]
export const migrateRepo = async (
  job: RepoMigrationJob,
  env: Bindings,
  options: MigrateRepoOptions = {},
) => {
  const chunkSize = Math.max(1, options.chunkSize ?? MIGRATION_CHUNK_SIZE);
  const maxChunkBytes = Math.max(1, options.maxChunkBytes ?? MIGRATION_CHUNK_MAX_BYTES);
  const timeBudgetMs = Math.max(0, options.timeBudgetMs ?? MIGRATION_SOFT_TIME_BUDGET_MS);
  const runStartMs = Date.now();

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

    // Empty/uninitialized target repos return null (404/409); bootstrap with one putFile before batching.
    let targetNeedsBootstrap = !targetTreeData;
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

    let cursorIndex = startIndex;
    while (cursorIndex < files.length) {
      // Bound chunk by both file count and cumulative payload bytes (always include at least 1 file)
      const chunk: MigrationFileEntry[] = [];
      let chunkBytes = 0;
      while (cursorIndex + chunk.length < files.length && chunk.length < chunkSize) {
        const nextFile = files[cursorIndex + chunk.length];
        if (chunk.length > 0 && chunkBytes + nextFile.size > maxChunkBytes) {
          break;
        }
        chunk.push(nextFile);
        chunkBytes += nextFile.size;
      }

      // 1. Prefetch source blobs directly by SHA with bounded concurrency (skipping files already in target)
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

          const content = await githubService.getBlobBase64(
            file.sha,
            file.path,
            sourceRepoObj,
            env,
          );
          return { file, existsInTarget: false, content };
        },
      );

      let rateLimited = false;
      const prepared: PreparedFile[] = settled.map((result, index) => {
        if (result.status === 'fulfilled') {
          return result.value;
        }
        if (isRateLimitError(result.reason)) {
          rateLimited = true;
          return { file: chunk[index], existsInTarget: false, rateLimited: true };
        }
        return { file: chunk[index], existsInTarget: false, error: result.reason };
      });

      // If any blob read hit rate limit, stop before the first rate-limited file to preserve cursor ordering
      let effectivePrepared = prepared;
      if (rateLimited) {
        const firstRlIdx = prepared.findIndex((item) => item.rateLimited);
        effectivePrepared = firstRlIdx >= 0 ? prepared.slice(0, firstRlIdx) : [];
      }

      // 2. Write new files to target repo (bootstrap empty target with putFile, then batch via putFilesBatch)
      const filesToWrite: PreparedFile[] = [];
      for (const item of effectivePrepared) {
        if (item.error) {
          job.failed++;
          job.errors.push({ path: item.file.path, reason: String(item.error) });
          continue;
        }
        if (!item.existsInTarget) {
          filesToWrite.push(item);
        }
      }

      const writtenPaths = new Set<string>();
      let writeCursor = 0;

      const writeSequentialFallback = async (items: PreparedFile[]) => {
        for (const item of items) {
          try {
            const putRes = await githubService.putFile(
              item.file.path,
              targetRepoObj,
              item.content!,
              `Migrate ${item.file.path} from ${job.sourceRepo}`,
              env,
            );
            if (!putRes.ok) {
              if (isRateLimitResponse(putRes)) {
                rateLimited = true;
                break;
              }
              throw new Error(`Write target failed: ${await putRes.text()}`);
            }
            targetNeedsBootstrap = false;
            targetPaths.add(item.file.path);
            writtenPaths.add(item.file.path);
          } catch (e: any) {
            job.failed++;
            job.errors.push({ path: item.file.path, reason: String(e) });
          }
        }
      };

      // Bootstrap empty/uninitialized target repository with one Contents API putFile call
      while (targetNeedsBootstrap && writeCursor < filesToWrite.length && !rateLimited) {
        const item = filesToWrite[writeCursor];
        writeCursor++;
        try {
          const putRes = await githubService.putFile(
            item.file.path,
            targetRepoObj,
            item.content!,
            `Migrate ${item.file.path} from ${job.sourceRepo}`,
            env,
          );
          if (!putRes.ok) {
            if (isRateLimitResponse(putRes)) {
              rateLimited = true;
              break;
            }
            throw new Error(`Write target failed: ${await putRes.text()}`);
          }
          targetNeedsBootstrap = false;
          targetPaths.add(item.file.path);
          writtenPaths.add(item.file.path);
        } catch (e: any) {
          job.failed++;
          job.errors.push({ path: item.file.path, reason: String(e) });
        }
      }

      const remainingToWrite = filesToWrite.slice(writeCursor);
      if (remainingToWrite.length > 0 && !rateLimited) {
        const batchPutRes = await githubService.putFilesBatch(
          remainingToWrite.map((item) => ({
            path: item.file.path,
            contentBase64: item.content!,
          })),
          targetRepoObj,
          `Migrate ${remainingToWrite.length} file(s) from ${job.sourceRepo} (${job.jobId})`,
          env,
          undefined,
          BLOB_UPLOAD_CONCURRENCY,
        );

        if (batchPutRes.rateLimited) {
          rateLimited = true;
        } else if (batchPutRes.ok) {
          for (const uploadedPath of batchPutRes.uploadedPaths || []) {
            targetPaths.add(uploadedPath);
            writtenPaths.add(uploadedPath);
          }
          for (const failed of batchPutRes.failedFiles || []) {
            job.failed++;
            job.errors.push(failed);
          }
        } else if (batchPutRes.fallbackEligible && !batchPutRes.conflict) {
          await writeSequentialFallback(remainingToWrite);
        } else if (batchPutRes.failedFiles && batchPutRes.failedFiles.length > 0) {
          for (const failed of batchPutRes.failedFiles) {
            job.failed++;
            job.errors.push(failed);
          }
        } else {
          for (const item of remainingToWrite) {
            job.failed++;
            job.errors.push({
              path: item.file.path,
              reason: `Batch write target failed (HTTP ${batchPutRes.status})`,
            });
          }
        }
      }

      // Collect copied files in deterministic UTF-16 order (stopping before any rate-limited write)
      const copiedFiles: MigrationFileEntry[] = [];
      for (const item of effectivePrepared) {
        if (item.error) continue;
        if (item.existsInTarget || writtenPaths.has(item.file.path)) {
          copiedFiles.push(item.file);
        } else if (rateLimited) {
          break;
        }
      }

      // 3. Commit chunked D1 path + repo updates together with saveJob in one DB.batch
      //    Strictly AFTER target writes succeed and strictly BEFORE source deletion begins.
      if (copiedFiles.length > 0) {
        job.migrated += copiedFiles.length;
        job.cursor = copiedFiles[copiedFiles.length - 1].path;
        job.updatedAt = Date.now();
        if (rateLimited) {
          job.status = 'paused';
        }

        if (env.DB) {
          const db = env.DB;
          const totalBytes = copiedFiles.reduce((sum, f) => sum + f.size, 0);
          const batch = [
            ...copiedFiles.map((f) => buildUpsertPathStatement(db, f.path, job.targetRepo, f.size)),
            buildIncrementRepoUsageStatement(db, job.targetRepo, totalBytes, copiedFiles.length),
            buildDecrementRepoUsageStatement(db, job.sourceRepo, totalBytes, copiedFiles.length),
            buildUpsertTaskStatement(db, toMigrationTask(job)),
          ];
          await db.batch(batch);
        }

        // 4. Delete source files for this chunk ONLY after the D1 batch succeeds
        const delBatchRes = await githubService.deleteFilesBatch(
          copiedFiles.map((f) => f.path),
          sourceRepoObj,
          `Delete ${copiedFiles.length} source file(s) after migration ${job.jobId}`,
          env,
        );

        if (delBatchRes.rateLimited) {
          rateLimited = true;
        } else if (!delBatchRes.ok) {
          if (delBatchRes.fallbackEligible && !delBatchRes.conflict) {
            for (const f of copiedFiles) {
              const delRes = await githubService.deleteFile(
                f.path,
                sourceRepoObj,
                f.sha,
                `Delete source after migration ${job.jobId}`,
                env,
              );

              if (isRateLimitResponse(delRes)) {
                rateLimited = true;
                break;
              }

              if (!delRes.ok && delRes.status !== 404) {
                logger.error('source_deletion_failed', {
                  path: f.path,
                  jobId: job.jobId,
                  status: delRes.status,
                });
              }
            }
          } else {
            logger.error('source_deletion_failed', {
              jobId: job.jobId,
              status: delBatchRes.status,
              count: copiedFiles.length,
            });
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

      cursorIndex += chunk.length;

      // Soft wall-clock checkpoint between chunks to avoid Worker waitUntil eviction
      if (cursorIndex < files.length && Date.now() - runStartMs >= timeBudgetMs) {
        job.status = 'paused';
        await saveJob(job, env);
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
