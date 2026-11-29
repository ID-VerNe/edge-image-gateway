# Issue #6 — 文档里的源码链接写死为本机绝对路径

## 现象

14 个被 Git 跟踪的 Markdown 文件里，**141 处**链接使用 `file:///c:/Users/VerNe/Downloads/Documents/image-proxy/...`：

| 文件 | 处数 |
|------|------|
| `README.md` | 38 |
| `docs/index.md` | 29 |
| `CLAUDE.md` | 11 |
| `docs/architecture/overview.md` | 9 |
| `docs/architecture/details.md` | 8 |
| `docs/getting-started/index.md` | 8 |
| `USAGE.md` | 8 |
| `docs/security/security.md` | 7 |
| `docs/deployment/deployment.md` | 6 |
| `docs/deployment/configuration.md` | 5 |
| `docs/features/admin-panel.md` | 5 |
| `docs/development/development.md` | 4 |
| `docs/features/multi-repo.md` | 4 |
| `docs/security/runbook.md` | 1 |

`file://` 是浏览器本地文件协议，只对作者这台机器有效：在 GitHub 页面上点 → 无反应；别人 clone 后点 → 指向不存在的路径。等于**全部失效**，而这些链接恰恰是文档里"这个函数在哪实现"的唯一线索。

## 目标

1. 全部改成**相对路径**链接，GitHub 网页端与本地编辑器都能解析。
2. 加一个可在 CI 执行的链接体检脚本，防止以后再写进绝对路径或写死链。
3. 顺手修掉发现的既有死链。

## 归类

按链接目标的性质分三类（合计 141）：

| 类别 | 处数 | 处理 |
|------|------|------|
| 目标是被跟踪的文件或目录 | 128 | 换成从当前 md 所在目录出发的相对路径（`docs/index.md` → `../USAGE.md`、`docs/deployment/configuration.md` → `../../wrangler.toml.example`） |
| 目标是 `wrangler.toml`（被 `.gitignore` 排除） | 5 | 摘掉链接、保留代码格式：`wrangler.toml`。该文件在 GitHub 上不存在，链过去必然 404；同段落已有指向 `wrangler.toml.example` 的有效链接 |
| 目标文件根本不存在 | 8 | 摘掉链接、保留代码格式。`src/providers/googledrive/GoogleDriveProvider.ts` 与 `src/providers/memory/MemoryProvider.ts` 从未实现，属**独立问题**（删文档还是补实现另议），本 issue 只保证链接不再骗人 |

## 顺带修掉的既有死链

`README.md` 的 `[MIT](LICENSE)` —— 仓库里没有 `LICENSE` 文件（`package.json` 声明 MIT 但没有许可正文）。本 PR 只把死链降级为纯文本；是否补 `LICENSE` 另议。

## 实现

**`scripts/check-docs-links.mjs`（新增）**

用 `git ls-files` 取跟踪清单，扫所有跟踪的 `*.md`，检查三类问题：

1. 链接目标是 `file:///c:/...` 或 `C:\Users\...` 形式的绝对路径；
2. 相对链接 `path.posix.normalize(join(dirname(md), target))` 解析后不在跟踪清单里；
3. 解析到的是被跟踪的目录也算通过（`docs/architecture/` 这类）。

外链（`http:`/`https:`/`mailto:`）跳过，`#anchor` 与 `?query` 先剥离。有问题 exit 1 并逐条打印 `文件: 链接`。

为什么用 `git ls-files` 而不是遍历工作区：**被 `.gitignore` 排除的文件在本地存在、在 GitHub 上不存在**，只有按跟踪清单判定才能发现"链到 `wrangler.toml`"这类隐形死链。

**`package.json`**：加 `"check:docs": "node scripts/check-docs-links.mjs"`。

**`.github/workflows/deploy.yml`**：`verify` job 在 `Typecheck` 之后加一步 `Docs links`（`pnpm check:docs`），PR 上就能拦住新写进来的绝对路径。

**批量改写**：一次性脚本按"目标是否被跟踪"分派，`path.posix.relative(dirname(md), target)` 算相对路径。脚本不提交（一次性），提交的是结果 + 体检脚本。

## 不做的事

- 不动文档正文措辞。唯一文本改动是 `wrangler.toml` 与两个不存在的 provider 从链接降级为行内代码——保留链接只会得到 404。
- 不引入 markdownlint / 外部链接检查器：多一层依赖 + 网络依赖，CI 变慢且易抖动。

## 验证

1. `pnpm check:docs` —— 修复前 142 problems（141 绝对路径 + 1 既有死链），修复后 **0 problems / 240 links / 30 files**。
2. 抽查各层目录的相对路径深度：根目录（`README.md` → `src/...`）、一层（`docs/index.md` → `../USAGE.md`）、两层（`docs/deployment/configuration.md` → `../../wrangler.toml.example`）。
3. 反向验证脚本不是恒绿：手动造一条绝对路径 + 一条指向不存在文件的相对链接，确认 exit 1 并报出两条。
4. `pnpm typecheck && pnpm test` 仍 52 通过。
