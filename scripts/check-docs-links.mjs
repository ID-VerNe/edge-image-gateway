#!/usr/bin/env node
/**
 * 文档链接体检：确保仓库里的 Markdown 只用可在 GitHub 上解析的链接。
 *
 * 检查两类问题：
 *   1. 本机绝对路径（`file:///c:/Users/...`、`C:\Users\...`）——换台机器或直接在
 *      GitHub 上点都是死链，还会把本地用户名与目录结构写进公开文档；
 *   2. 相对链接指向仓库里不存在的路径，或者指向未被 Git 跟踪的文件（本地存在但
 *      GitHub 上没有，典型例子是被 .gitignore 排除的 `wrangler.toml`）。
 *
 * 用法：`pnpm check:docs`（= `node scripts/check-docs-links.mjs`），有问题 exit 1。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const ABSOLUTE_FILE_URL = /\bfile:\/\/\/[a-z]:[\\/]/i;
const ABSOLUTE_WIN_PATH = /\b[a-z]:\\Users\\/i;
const MARKDOWN_LINK = /\[[^\]]*\]\(([^)\s]+)\)/g;
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

const trackedOutput = execFileSync('git', ['ls-files', '-z'], {
  cwd: ROOT,
  maxBuffer: 64 * 1024 * 1024,
});
const trackedFiles = trackedOutput.toString('utf8').split('\0').filter(Boolean);
const trackedSet = new Set(trackedFiles);

// 目录链接也算有效目标：把每个文件的所有祖先目录收集起来
const trackedDirs = new Set();
for (const file of trackedFiles) {
  const parts = file.split('/');
  for (let i = 1; i < parts.length; i++) trackedDirs.add(parts.slice(0, i).join('/'));
}

const mdFiles = trackedFiles.filter((f) => f.toLowerCase().endsWith('.md'));
let checked = 0;
const problems = [];

for (const file of mdFiles) {
  const text = readFileSync(path.join(ROOT, file), 'utf8');
  const dir = path.posix.dirname(file);

  for (const [, rawTarget] of text.matchAll(MARKDOWN_LINK)) {
    checked++;
    const target = rawTarget.replace(/^<|>$/g, '').split('#')[0].split('?')[0];
    if (!target) continue; // 纯锚点

    if (ABSOLUTE_FILE_URL.test(target) || ABSOLUTE_WIN_PATH.test(target)) {
      problems.push(`${file}: 绝对路径链接 ${rawTarget}`);
      continue;
    }
    if (EXTERNAL.test(target)) continue;

    const resolved = path.posix.normalize(path.posix.join(dir, target)).replace(/\/+$/, '');
    if (!trackedSet.has(resolved) && !trackedDirs.has(resolved)) {
      problems.push(`${file}: 相对链接指向仓库里不存在的路径 ${rawTarget}`);
    }
  }
}

for (const problem of problems) console.error(problem);
console.log(
  `docs-links: ${mdFiles.length} markdown files, ${checked} links, ${problems.length} problems`,
);
if (problems.length > 0) process.exitCode = 1;
