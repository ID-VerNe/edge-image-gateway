# Issue #4 — 修复 CI：PR 只做检查，master 用模板配置部署

## 根因（复核）

`.gitignore` 含 `wrangler.toml`（文件里有 `RESIZE_API_KEY` 等明文），`actions/checkout` 拿到的仓库没有该文件：

- PR：`deploy --env preview` → `No environment found with name "preview"` + `Missing entry-point` → 必红。
- master push：`deploy --env production` → 同样缺配置 → 自动部署从未成功。

## 方案

选 issue 里建议的 **C + B 组合**：

1. **PR 只做验证，不再部署**：`pnpm typecheck` + `pnpm test`（52 个用例）。此前 workflow 里 `pnpm test` 是注释掉的，等于 CI 什么都没跑。
2. **新增可提交的 `wrangler.ci.toml`**：结构 = 当前生产配置，但所有密钥位写成占位符（`__RESIZE_API_KEY__`），由 CI 用 GitHub Secrets 注入后再部署。
3. **master push 才部署**：先生成配置、再 `deploy --env production`，失败即中止。

为什么不用"把 wrangler.toml 直接提交"：文件里有 `RESIZE_API_KEY`、以及未来可能加的 token；提交即泄漏。模板 + 注入能保留同样的部署能力且不进密钥。

## 改动清单

| 文件 | 改动 |
|------|------|
| `.github/workflows/deploy.yml` | 拆成 `verify`（typecheck+test，PR/push 都跑）与 `deploy`（仅 master push，`needs: verify`）；pnpm 用 `corepack`/`pnpm/action-setup` 固定 `packageManager` 版本；`pnpm install --frozen-lockfile` |
| `wrangler.ci.toml`（新增） | 生产形态配置模板；`RESIZE_API_KEY` 两处占位；去掉 `[env.preview]`（PR 不再部署 preview） |
| `wrangler.toml.example` | 顶部加注释：CI 用 `wrangler.ci.toml`，本地用 `wrangler.toml` |

workflow 关键步骤：

```yaml
- run: cp wrangler.ci.toml wrangler.toml   # vitest 的 cloudflare pool 需要根配置
- run: pnpm typecheck
- run: pnpm test
```

部署 job 额外做：

```yaml
- name: Inject secrets
  env:
    RESIZE_API_KEY: ${{ secrets.RESIZE_API_KEY }}
  run: |
    test -n "$RESIZE_API_KEY" || { echo "missing RESIZE_API_KEY secret"; exit 1; }
    sed "s|__RESIZE_API_KEY__|$RESIZE_API_KEY|g" wrangler.ci.toml > wrangler.toml
```

## 需要人工完成的前置（一次性）

在仓库 Settings → Secrets 里新增 `RESIZE_API_KEY`（值 = 当前 `wrangler.toml` 里的那个）。已有 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` 保持不变。

## 副作用（需在 PR 说明）

`wrangler.ci.toml` 会公开 D1 database_id、R2 bucket 名、service binding 名、自定义域名。这些是标识符而非凭据（拿不到 CF 账号无法使用），但确实让基础设施细节进入公开仓库；换来的是"CI 可复现部署"。

## 验证

1. `cp wrangler.ci.toml wrangler.toml && pnpm typecheck && pnpm test` —— 证明模板足以支撑测试所需绑定。
2. `pnpm exec wrangler deploy --env production --config wrangler.ci.toml --dry-run` —— 证明模板是合法配置、入口与绑定可解析。
3. sed 注入 + `--dry-run` 再跑一次 —— 证明注入后的文件仍是合法 TOML（占位符含 `_` 与 `|` 安全）。
4. workflow 语法：`python -c "yaml.safe_load(...)"` 或 `gh workflow view` 校验。
5. 真正的 CI 绿灯只能在 push 后看到；合并后观察第一次 master 运行。

## 回滚

纯 CI 配置：revert 该 PR 即恢复"手动部署 + PR 假红"，不影响线上运行时。
