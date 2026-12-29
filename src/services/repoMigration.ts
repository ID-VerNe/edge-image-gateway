import { Bindings } from '../types/env';
import { githubService } from './github';
import { getRepoById } from './repoRouter';
import { dbService } from './database';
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

export const saveJob = async (job: RepoMigrationJob, env: Bindings) => {
  job.updatedAt = Date.now();
  if (env.DB) {
    const task = {
      id: job.jobId,
      sourcePath: job.cursor || '',
      targetPath: '',
      status: job.status,
      fileSize: 0,
      sourceRepoId: job.sourceRepo,
      targetRepoId: job.targetRepo,
      error: job.errors.length > 0 ? JSON.stringify(job.errors) : null,
      startTime: job.startedAt,
      lastUpdate: job.updatedAt,
    };
    await dbService.upsertTask(env.DB, task);
  }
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

const buildSaveJobStatement = (db: D1Database, job: RepoMigrationJob) => {
  return db
    .prepare(`
    INSERT INTO migration_tasks (id, source_path, target_path, status, file_size, source_repo_id, target_repo_id, error, start_time, last_update)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      source_path = excluded.source_path,
      status = excluded.status,
      file_size = excluded.file_size,
      source_repo_id = excluded.source_repo_id,
      target_repo_id = excluded.target_repo_id,
      error = excluded.error,
      last_update = excluded.last_update
  `)
    .bind(
      job.jobId,
      job.cursor || '',
      '',
      job.status,
      null,
      job.sourceRepo,
      job.targetRepo,
      job.errors.length > 0 ? JSON.stringify(job.errors) : null,
      new Date(job.startedAt).toISOString(),
      new Date(job.updatedAt).toISOString(),
    );
};

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));

  const runWorker = async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]);
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

// @lat: [[repoMigration#Migration Flow]]
export const migrateRepo = async (job: RepoMigrationJob, env: Bindings) => {
  const sourceRepoObj = await getRepoById(job.sourceRepo, env);
  const targetRepoObj = await getRepoById(job.targetRepo, env);

  if (!sourceRepoObj || !targetRepoObj) {
    job.status = 'failed';
    job.errors.push({
      path: 'INIT',
      reason: 'Source or target repository not found',
    });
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
      .sort((a: MigrationFileEntry, b: MigrationFileEntry) => a.path.localeCompare(b.path));

    job.total = files.length;

    let startIndex = 0;
    if (job.cursor) {
      const idx = files.findIndex((f) => f.path > (job.cursor as string));
      if (idx !== -1) startIndex = idx;
      else startIndex = files.length; // Already done
    }

    for (let chunkStart = startIndex; chunkStart < files.length; chunkStart += D1_CHUNK_SIZE) {
      const chunk = files.slice(chunkStart, chunkStart + D1_CHUNK_SIZE);

      // 1. Prefetch source payloads with bounded concurrency (skipping files already in target)
      const prepared: PreparedFile[] = await mapWithConcurrency(
        chunk,
        READ_CONCURRENCY,
        async (file): Promise<PreparedFile> => {
          try {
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
          } catch (error) {
            return { file, existsInTarget: false, error };
          }
        },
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
            buildSaveJobStatement(env.DB, job),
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
    await saveJob(job, env);
  }
};
