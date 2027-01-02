import { Bindings } from '../types/env';
import { getTokenFromEnv, listAllRepos } from './repoRouter';
import { githubService } from './github';
import { alertThrottled } from '../utils/notifications';
import { migrateRepo, rehydrateMigrationJob, saveJob } from './repoMigration';
import { dbService } from './database';

export const STALE_RUNNING_MIGRATION_MS = 5 * 60 * 1000;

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

  // Migration auto-resume moved to D1-based tracking (resumes both paused and stale running jobs)
  if (env.DB) {
    try {
      const staleBeforeIso = new Date(Date.now() - STALE_RUNNING_MIGRATION_MS).toISOString();
      const { results: tasks } = await env.DB.prepare(
        `SELECT * FROM migration_tasks WHERE status = 'paused' OR (status = 'running' AND last_update < ?)`,
      )
        .bind(staleBeforeIso)
        .all();
      for (const task of tasks as any[]) {
        const job = rehydrateMigrationJob(task, 'running');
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
