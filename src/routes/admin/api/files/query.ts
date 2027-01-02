import { Hono } from 'hono';
import { AppEnvironment } from '../../../../types/env';
import { getCurrentWriteId, getRepoById, resolveForRead } from '../../../../services/repoRouter';
import { githubService, GitHubItem } from '../../../../services/github';
import { checkPathPrefix } from '../../../../middleware/adminAuth';
import { isStrictSignedPath } from '../../../../utils/accessControl';

export type ProtectionReason = 'strict_path' | 'lockdown' | 'signature_enabled';

export interface AdminFileEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size: number;
  sha?: string;
  isProtected: boolean;
  protectionReason?: ProtectionReason;
}

const computeProtection = (
  item: Pick<GitHubItem, 'path' | 'type'>,
  env: AppEnvironment['Bindings'],
): { isProtected: boolean; protectionReason?: ProtectionReason } => {
  if (item.type === 'dir') {
    return { isProtected: false };
  }
  const normalizedPath = '/' + String(item.path || '').replace(/^\/+/, '');
  if (env.EMERGENCY_LOCKDOWN === 'true') {
    return { isProtected: true, protectionReason: 'lockdown' };
  }
  if (isStrictSignedPath(normalizedPath)) {
    return { isProtected: true, protectionReason: 'strict_path' };
  }
  if (env.ENABLE_SIGNATURE === 'true') {
    return { isProtected: true, protectionReason: 'signature_enabled' };
  }
  return { isProtected: false };
};

export const projectAdminFileEntry = (
  item: GitHubItem,
  env: AppEnvironment['Bindings'],
): AdminFileEntry => {
  const protection = computeProtection(item, env);
  const entry: AdminFileEntry = {
    name: item.name,
    path: item.path,
    type: item.type,
    size: typeof item.size === 'number' ? item.size : 0,
    isProtected: protection.isProtected,
  };
  if (typeof item.sha === 'string' && item.sha.length > 0) {
    entry.sha = item.sha;
  }
  if (protection.protectionReason) {
    entry.protectionReason = protection.protectionReason;
  }
  return entry;
};

const queryApi = new Hono<AppEnvironment>();

queryApi.get('/', async (c) => {
  try {
    const prefix = (c.req.query('prefix') || '').replace(/^\/+|\/+$/g, '');
    const requestedRepoId = c.req.query('repoId')?.trim() || '';

    const tokenInfo = c.get('tokenInfo' as any);
    const prefixCheck = checkPathPrefix(tokenInfo, '/' + prefix);
    if (!prefixCheck.ok) return c.json({ error: prefixCheck.error }, 403);

    const repo = requestedRepoId
      ? await getRepoById(requestedRepoId, c.env)
      : await resolveForRead(prefix, c.env);

    if (!repo) {
      return c.json({ error: `Repository '${requestedRepoId}' not found` }, 404);
    }

    const currentWriteId = await getCurrentWriteId(c.env);
    const isWriteTarget = repo.meta.id === currentWriteId || repo.meta.id === 'fallback';
    const canSign = typeof c.env.SIGN_SECRET === 'string' && c.env.SIGN_SECRET.trim().length > 0;

    const data = await githubService.getFile(prefix, repo);
    if (!data) {
      return c.json({
        files: [],
        repoId: repo.meta.id,
        repoStatus: repo.meta.status,
        isWriteTarget,
        canSign,
      });
    }

    const files = Array.isArray(data) ? data : [data];
    const filtered = tokenInfo?.pathPrefix
      ? files.filter((f: any) => {
          const check = checkPathPrefix(tokenInfo, '/' + f.path);
          return check.ok;
        })
      : files;

    const projected = filtered.map((item) => projectAdminFileEntry(item, c.env));

    return c.json({
      files: projected,
      repoId: repo.meta.id,
      repoStatus: repo.meta.status,
      isWriteTarget,
      canSign,
    });
  } catch (err: any) {
    return c.json({ error: 'Internal list error' }, 500);
  }
});

export default queryApi;
