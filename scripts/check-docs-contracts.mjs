#!/usr/bin/env node
/**
 * 文档契约体检：从线上源码解析真实契约，校验 README.md 与 docs/ 不出现已知漂移。
 *
 * 动态解析的源码契约：
 *   1. `src/types/env.d.ts` — `Bindings` 接口中的必填与可选环境变量/绑定；
 *   2. `src/utils/transformParams.ts` — `ALLOWED_FITS` 与 `ALLOWED_GRAVITIES` 白名单；
 *   3. `src/index.ts` 与 `src/routes/admin.ts` — 已注册的顶层路由与 `/admin/api/*` 路由前缀。
 *
 * 确定性 Token 检查范围（避免因自然语言润色误报）：
 *   1. 禁止文档继续引用已移除的环境变量、绑定与旧认证头；
 *   2. 禁止文档继续引用已删除的路由路径（`/share/{path}`、`/admin/api/providers`、`/admin/api/backfill/start`）；
 *   3. 校验 `src/types/env.d.ts` 中所有必填绑定（以及 Cloudflare Access 成对变量）均记录在 `docs/deployment/configuration.md`；
 *   4. 校验 `src/routes/admin.ts` 挂载的 `/admin/api/*` 路由前缀均记录在 `docs/features/api-reference.md`；
 *   5. 校验文档中 `fit=<mode>` 查询示例及 `fit` 参数说明仅包含 `ALLOWED_FITS` 支持的值。
 *
 * 用法：`pnpm check:docs-contracts`（= `node scripts/check-docs-contracts.mjs`），有问题 exit 1。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REMOVED_ENV_IDENTIFIERS = [
  'ADMIN_TOTP_SECRET',
  'GOOGLE_DRIVE_CLIENT_ID',
  'GOOGLE_DRIVE_CLIENT_SECRET',
  'GOOGLE_DRIVE_REFRESH_TOKEN',
  'ANALYTICS_ENGINE',
];

const REMOVED_AUTH_HEADERS = ['Cf-Access-Authenticated-User-Email'];

const REMOVED_ROUTE_TOKENS = [
  { token: '/share/{path}', routePrefix: '/share' },
  { token: '/admin/api/providers', routePrefix: '/admin/api/providers' },
  { token: '/admin/api/backfill/start', routePrefix: '/admin/api/backfill' },
];

const KNOWN_UNSUPPORTED_FITS = ['scale-down', 'crop', 'pad', 'outside'];

function readText(rootDir, relPath) {
  return readFileSync(path.join(rootDir, relPath), 'utf8');
}

/** 解析 `src/types/env.d.ts` 中 `export interface Bindings { ... }` 的必填与可选字段。 */
export function parseEnvBindings(envSource) {
  const match = envSource.match(/export\s+interface\s+Bindings\s*\{([\s\S]*?)\n\}/);
  if (!match) {
    throw new Error('Could not find `export interface Bindings` in src/types/env.d.ts');
  }

  const all = new Set();
  const required = new Set();
  const optional = new Set();

  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    const fieldMatch = line.match(/^([A-Z][A-Z0-9_]*)(\?)?\s*:/);
    if (!fieldMatch) continue;
    const [, name, opt] = fieldMatch;
    all.add(name);
    if (opt === '?') {
      optional.add(name);
    } else {
      required.add(name);
    }
  }

  return { all, required, optional };
}

/** 解析 `src/utils/transformParams.ts` 中的 `ALLOWED_FITS` 与 `ALLOWED_GRAVITIES`。 */
export function parseTransformContracts(transformSource) {
  const parseConstArray = (constName) => {
    const re = new RegExp(
      `export\\s+const\\s+${constName}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*as\\s+const`,
    );
    const match = transformSource.match(re);
    if (!match) {
      throw new Error(`Could not find \`${constName}\` in src/utils/transformParams.ts`);
    }
    return [...match[1].matchAll(/['"]([a-z0-9-]+)['"]/gi)].map((m) => m[1].toLowerCase());
  };

  return {
    allowedFits: new Set(parseConstArray('ALLOWED_FITS')),
    allowedGravities: new Set(parseConstArray('ALLOWED_GRAVITIES')),
  };
}

/** 解析 `src/index.ts` 与 `src/routes/admin.ts` 中的顶层路由与 `/admin/api/*` 路由前缀。 */
export function parseRouteContracts(indexSource, adminSource) {
  const topRoutes = new Set();
  for (const match of indexSource.matchAll(
    /\bapp\.(?:get|post|put|patch|delete|route)\(\s*['"]([^'"]+)['"]/g,
  )) {
    topRoutes.add(match[1]);
  }

  const adminApiRoutes = new Set();
  for (const match of adminSource.matchAll(
    /\badminApp\.(?:get|post|put|patch|delete|route)\(\s*['"](\/api\/[^'"]+)['"]/g,
  )) {
    adminApiRoutes.add(`/admin${match[1]}`);
  }

  return { topRoutes, adminApiRoutes };
}

/** 递归收集 `README.md` 与 `docs/` 下所有 Markdown 文件（相对 POSIX 路径）。 */
function collectDocMarkdownFiles(rootDir) {
  const files = [];
  if (existsSync(path.join(rootDir, 'README.md'))) {
    files.push('README.md');
  }

  const docsDir = path.join(rootDir, 'docs');
  if (existsSync(docsDir)) {
    const walk = (dirPath, relPrefix) => {
      const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const entry of entries) {
        const nextAbs = path.join(dirPath, entry.name);
        const nextRel = `${relPrefix}/${entry.name}`;
        if (entry.isDirectory()) {
          walk(nextAbs, nextRel);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          files.push(nextRel);
        }
      }
    };
    walk(docsDir, 'docs');
  }

  return files;
}

/**
 * 执行文档契约检查，返回 `{ problems, checkedFiles, contracts }`。
 */
export function checkDocsContracts(rootDir = process.cwd()) {
  const envBindings = parseEnvBindings(readText(rootDir, 'src/types/env.d.ts'));
  const transform = parseTransformContracts(readText(rootDir, 'src/utils/transformParams.ts'));
  const routes = parseRouteContracts(
    readText(rootDir, 'src/index.ts'),
    readText(rootDir, 'src/routes/admin.ts'),
  );

  const mdFiles = collectDocMarkdownFiles(rootDir);
  const problems = [];

  const activeRemovedIdentifiers = [
    ...REMOVED_ENV_IDENTIFIERS.filter((id) => !envBindings.all.has(id)),
    ...REMOVED_AUTH_HEADERS,
  ];

  const activeRemovedRoutes = REMOVED_ROUTE_TOKENS.filter(
    ({ routePrefix }) =>
      !routes.topRoutes.has(routePrefix) && !routes.adminApiRoutes.has(routePrefix),
  );

  const unsupportedFits = KNOWN_UNSUPPORTED_FITS.filter((fit) => !transform.allowedFits.has(fit));

  for (const file of mdFiles) {
    const content = readText(rootDir, file);
    const lines = content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;

      // 1. 禁止已移除的环境变量、绑定与旧认证头
      for (const identifier of activeRemovedIdentifiers) {
        const tokenRe = new RegExp(`(?<![A-Za-z0-9_-])${identifier}(?![A-Za-z0-9_-])`);
        if (tokenRe.test(line)) {
          problems.push(`${file}:${lineNo}: 引用了已移除的标识符 \`${identifier}\``);
        }
      }

      // 2. 禁止已删除的路由路径
      for (const { token } of activeRemovedRoutes) {
        if (line.includes(token)) {
          problems.push(`${file}:${lineNo}: 引用了已删除的路由 \`${token}\``);
        }
      }

      // 3. 校验 URL 查询参数中的 `fit=<mode>` 均在 ALLOWED_FITS 白名单内
      for (const match of line.matchAll(/[?&]fit=([a-z0-9-]+)/gi)) {
        const mode = match[1].toLowerCase();
        if (!transform.allowedFits.has(mode)) {
          problems.push(
            `${file}:${lineNo}: URL 示例使用了不支持的 fit 模式 \`fit=${mode}\`（允许值: ${[...transform.allowedFits].join(', ')}）`,
          );
        }
      }

      // 4. 校验描述 `fit` 参数的行不包含已知已废弃/不支持的 fit 枚举
      if (/`fit`/.test(line) || /\bfit\b/.test(line)) {
        for (const badFit of unsupportedFits) {
          const backtickRe = new RegExp(`\`${badFit}\``);
          if (backtickRe.test(line)) {
            problems.push(
              `${file}:${lineNo}: \`fit\` 说明包含不支持的模式 \`${badFit}\`（允许值: ${[...transform.allowedFits].join(', ')}）`,
            );
          }
        }
      }
    }
  }

  // 5. 校验必填绑定与 Cloudflare Access 关键变量均记录在 docs/deployment/configuration.md
  const configDocPath = 'docs/deployment/configuration.md';
  if (existsSync(path.join(rootDir, configDocPath))) {
    const configDoc = readText(rootDir, configDocPath);
    const mustDocumentBindings = new Set(envBindings.required);
    for (const accessVar of ['CF_ACCESS_TEAM_DOMAIN', 'CF_ACCESS_AUD']) {
      if (envBindings.all.has(accessVar)) mustDocumentBindings.add(accessVar);
    }

    for (const binding of mustDocumentBindings) {
      if (!configDoc.includes(`\`${binding}\``)) {
        problems.push(`${configDocPath}: 缺少必需绑定/环境变量 \`${binding}\` 的文档说明`);
      }
    }
  } else {
    problems.push(`${configDocPath}: 配置文件文档不存在`);
  }

  // 6. 校验 src/routes/admin.ts 挂载的 /admin/api/* 路由均记录在 docs/features/api-reference.md
  const apiDocPath = 'docs/features/api-reference.md';
  if (existsSync(path.join(rootDir, apiDocPath))) {
    const apiDoc = readText(rootDir, apiDocPath);
    for (const routePrefix of routes.adminApiRoutes) {
      if (!apiDoc.includes(routePrefix)) {
        problems.push(`${apiDocPath}: 缺少线上管理路由 \`${routePrefix}\` 的文档说明`);
      }
    }
    if (!apiDoc.includes('/admin/api/stats/tokens')) {
      problems.push(`${apiDocPath}: 缺少线上路由 \`/admin/api/stats/tokens\` 的文档说明`);
    }
  } else {
    problems.push(`${apiDocPath}: API 参考文档不存在`);
  }

  return {
    problems,
    checkedFiles: mdFiles.length,
    contracts: {
      requiredBindings: [...envBindings.required],
      allowedFits: [...transform.allowedFits],
      adminApiRoutes: [...routes.adminApiRoutes],
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const isGitHubActions = process.env.GITHUB_ACTIONS === 'true';
  const { problems, checkedFiles, contracts } = checkDocsContracts(process.cwd());

  for (const problem of problems) {
    if (isGitHubActions) {
      console.error(`::error::${problem}`);
    } else {
      console.error(`ERROR: ${problem}`);
    }
  }

  console.log(
    `docs-contracts: ${checkedFiles} markdown files, ${contracts.requiredBindings.length} required bindings, ${contracts.allowedFits.length} fit modes, ${contracts.adminApiRoutes.length} admin routes, ${problems.length} problems`,
  );

  if (problems.length > 0) {
    process.exitCode = 1;
  }
}
