#!/usr/bin/env node
/**
 * 换行符守卫：仓库内所有文本文件必须以 LF 存储在 Git 索引里（见 .gitattributes）。
 *
 * 检查的是**索引**（= 将要提交的字节），而不是工作区：
 *   1. 索引与平台无关，Windows 上 core.autocrlf=true 也不会造成假红；
 *   2. 绕过 git clean filter 直接建 blob 的事故里工作区是 LF、索引才是 CRLF，只扫工作区会漏。
 *
 * 两段检查，覆盖 `git ls-files --eol` 的四种分类（lf / crlf / mixed / -text）：
 *   (1) i/crlf、i/mixed —— 明确的 CRLF，或 LF 里混进 CR。
 *   (2) i/-text 但**没有** attr/-text —— 既覆盖含孤立 CR（abc\rdef）或双 CR（\r\r\n）的
 *       文本文件，也覆盖未被 .gitattributes 声明为 binary 的二进制文件。
 *
 * 用法：`pnpm check:eol`（= `node scripts/check-eol.mjs`），有问题 exit 1。
 */
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const isGitHubActions = process.env.GITHUB_ACTIONS === 'true';

function emitError(message) {
  if (isGitHubActions) {
    console.error(`::error::${message}`);
  } else {
    console.error(`ERROR: ${message}`);
  }
}

const eolOutput = execFileSync('git', ['ls-files', '--eol'], {
  cwd: ROOT,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});

const lines = eolOutput.split(/\r?\n/).filter(Boolean);
const bad = [];
const odd = [];

for (const line of lines) {
  const tabIndex = line.indexOf('\t');
  const meta = tabIndex === -1 ? line : line.slice(0, tabIndex);
  const fields = meta.trim().split(/\s+/);
  const indexEol = fields[0] ?? '';
  const attr = fields[2] ?? '';

  if (indexEol === 'i/crlf' || indexEol === 'i/mixed') {
    bad.push(line);
  } else if (indexEol === 'i/-text' && !attr.includes('attr/-text')) {
    odd.push(line);
  }
}

let failed = false;

if (bad.length > 0) {
  emitError(
    'CRLF or mixed line endings found in the index; files must be stored as LF. See .gitattributes.',
  );
  for (const entry of bad) {
    console.error(`  ${entry}`);
  }
  failed = true;
}

if (odd.length > 0) {
  emitError(
    'Files reported as i/-text without an explicit binary declaration. Either the text contains a stray CR, or the file is binary but its extension is missing from .gitattributes.',
  );
  for (const entry of odd) {
    console.error(`  ${entry}`);
  }
  failed = true;
}

if (failed) {
  console.error('');
  console.error('怎么修：');
  console.error('  - 文本文件 → 直接重写为 LF 再提交。');
  console.error('  - 二进制文件 → 在 .gitattributes 里把该扩展名标成 binary。');
  console.error('  - 已有克隆的工作区还是 CRLF 时，可用下面这条一次性重建；');
  console.error(
    '    **执行前务必确保工作区干净（git status 无未提交改动），否则未提交的内容会丢失**：',
  );
  console.error(
    '      git config core.autocrlf input && git rm -r --cached -q . && git reset --hard',
  );
  process.exit(1);
}

console.log(`OK: all ${lines.length} tracked files use LF in the index.`);
