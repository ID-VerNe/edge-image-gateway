import { Bindings } from '../types/env';
import { getTokenFromEnv, listAllRepos } from './repoRouter';
import { githubService } from './github';
import { alertThrottled } from '../utils/notifications';
import { RepoMigrationJob, migrateRepo, saveJob } from './repoMigration';
import { dbService } from './database';

// @lat: [[cron]]
export const syncCapacity = async (env: Bindings, ctx?: any) => {
  const repos = await listAllRepos(env);
  const results = [];

  for (const repo of repos) {
    if (repo.id === 'fallback') continue;

    const token = getTokenFromEnv(env, repo.tokenSecretName);
    const res = await githubService.getRepoInfo({ meta: repo, token }, env, ctx);

    if (res.ok) {
      const data: any = await res.json();
      const actualSizeBytes = (data.size || 0) * 1024;

      if (repo.sizeBytes !== actualSizeBytes && env.DB) {
        repo.sizeBytes = actualSizeBytes;
        await dbService.upsertRepo(env.DB, repo);
      }

      const usage = actualSizeBytes / repo.capacityLimitBytes;
      if (usage > 0.85) {
        const percent = Math.round(usage * 100);
        await alertThrottled(
          `cap_${repo.id}`,
          `⚠️ <b>Capacity Warning</b>\nRepo: <code>${repo.id}</code>\nUsage: <b>${percent}%</b> (${(actualSizeBytes / 1024 / 1024).toFixed(1)}MB / ${(repo.capacityLimitBytes / 1024 / 1024 / 1024).toFixed(0)}GB)\nAction: Please add a new storage repo or clean up.`,
          env,
          6,
          ctx,
        );
      }

      results.push({ id: repo.id, actualSizeBytes, updated: true });
    } else {
      results.push({ id: repo.id, error: 'Failed to fetch from GitHub' });
    }
  }

  // Migration auto-resume moved to D1-based tracking
  if (env.DB) {
    try {
      const { results: tasks } = await env.DB.prepare(
        `SELECT * FROM migration_tasks WHERE status = 'paused'`,
      ).all();
      for (const task of tasks) {
        const savedCursor =
          typeof task.source_path === 'string' && task.source_path.length > 0
            ? task.source_path
            : null;
        const job: RepoMigrationJob = {
          jobId: task.id as string,
          sourceRepo: task.source_repo_id as string,
          targetRepo: task.target_repo_id as string,
          status: 'running',
          cursor: savedCursor,
          total: 0,
          migrated: 0,
          failed: 0,
          errors: [],
          startedAt: task.start_time ? new Date(task.start_time as string).getTime() : Date.now(),
          updatedAt: Date.now(),
        };
        await saveJob(job, env);
        if (ctx && ctx.waitUntil) {
          ctx.waitUntil(migrateRepo(job, env));
        }
      }
    } catch (err) {
      console.error('Failed to auto-resume migrations', err);
    }
  }

  return results;
};
