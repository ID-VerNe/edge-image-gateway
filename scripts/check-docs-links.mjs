#!/usr/bin/env node
/**
 * 文档链接体检：确保仓库里的 Markdown 只用可在 GitHub 上解析的链接。
 *
 * 检查两类问题：
 *   1. 本机绝对路径（`file:///c:/Users/...`、`D:\data\...`）——换台机器或直接在
 *      GitHub 上点都是死链，还会把本地用户名与目录结构写进公开文档；
 *   2. 相对链接指向仓库里不存在的路径，或者指向未被 Git 跟踪的文件（本地存在但
 *      GitHub 上没有，典型例子是被 .gitignore 排除的 `wrangler.toml`）。
 *
 * 代码块与行内代码里的"示例链接"不算链接，先剥离再匹配——否则文档里演示
 * `[x](y)` 写法的段落会被误判。
 *
 * 用法：`pnpm check:docs`（= `node scripts/check-docs-links.mjs`），有问题 exit 1。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const ABSOLUTE_FILE_URL = /\bfile:\/\/\/[a-z]:[\\/]/i;
const ABSOLUTE_DRIVE_PATH = /\b[a-z]:[\\/]/i;
// [text](target "title") —— 允许目标里出现一层成对括号（URL 常见 `Foo_(bar)`）
const MARKDOWN_LINK = /\[[^\]]*\]\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g;
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const INLINE_CODE = /`[^`\n]*`/g;
const FENCE = /^\s*(`{3,}|~{3,})/;

/** 把围栏代码块与行内代码替换成空白，保留其余文本用于匹配。 */
function stripCode(text) {
  let fence = null;
  return text
    .split(/\r?\n/)
    .map((line) => {
      const marker = line.match(FENCE);
      if (fence) {
        if (marker && line.trim().startsWith(fence)) fence = null;
        return '';
      }
      if (marker) {
        fence = marker[1];
        return '';
      }
      return line.replace(INLINE_CODE, ' ');
    })
    .join('\n');
}

/** 从 `[text](...)` 括号内的原始内容取链接目标：去掉 <尖括号> 与 "title"。 */
function pickTarget(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('<')) {
    const end = trimmed.indexOf('>');
    return end === -1 ? trimmed.slice(1) : trimmed.slice(1, end);
  }
  return trimmed.split(/\s+/)[0] ?? '';
}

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
const problems = [];
let checked = 0;

for (const file of mdFiles) {
  const text = stripCode(readFileSync(path.join(ROOT, file), 'utf8'));
  const dir = path.posix.dirname(file);

  for (const [, raw] of text.matchAll(MARKDOWN_LINK)) {
    checked++;
    const target = pickTarget(raw).replace(/^<|>$/g, '').split('#')[0].split('?')[0];
    if (!target) continue; // 纯锚点

    if (ABSOLUTE_FILE_URL.test(target) || ABSOLUTE_DRIVE_PATH.test(target)) {
      problems.push(`${file}: 绝对路径链接 ${pickTarget(raw)}`);
      continue;
    }
    if (EXTERNAL.test(target)) continue;

    const resolved = path.posix.normalize(path.posix.join(dir, target)).replace(/\/+$/, '');
    if (!trackedSet.has(resolved) && !trackedDirs.has(resolved)) {
      problems.push(`${file}: 相对链接指向仓库里不存在的路径 ${pickTarget(raw)}`);
    }
  }
}

for (const problem of problems) console.error(problem);
console.log(
  `docs-links: ${mdFiles.length} markdown files, ${checked} links, ${problems.length} problems`,
);
if (problems.length > 0) process.exitCode = 1;
