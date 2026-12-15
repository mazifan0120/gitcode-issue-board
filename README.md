# GitCode 个人 Issue 工作台

在一个静态页面里集中处理多个 GitCode 仓库中**指派给我**的 Issue：先看原文、讨论和带证据版本的 AI 分析，再生成或手写回复。只有本人在回复框点击「发布」后，工作流才会向 GitCode 原帖添加一条评论。

实现对应 [产品需求文档](小工具/GitCode-Issue-PRD.md) 的首版范围。界面参考 [设计预览](小工具/previews/gitcode-issues.png)，并补全了连接、设置、草稿、异步任务、发布回执与异常状态。

> 当前交付已用**本地模拟的 GitHub / GitCode / AI 接口**完成单元、集成和真实 Chrome 端到端测试；尚未使用任何真实个人凭证进行线上联调。上线前请按本文与 [凭据配置流程](docs/setup-credentials.md) 核对仓库可见性、操作者 ID、GitCode 账号、模型和同步间隔。

## 主要能力

- **按指派筛选**：只读取已启用的公开 GitCode 仓库，按 `filter=assigned` 拉取 `open` 与 `progressing` 的全部分页，再复核实际指派关系。关闭、拒绝、转派或转为保密的条目会被移出列表。
- **有依据的 AI 分析**：读取 README、Issue 明确提到的路径/文档、相关测试与近期讨论；优先匹配 Issue 提到的标签或分支，否则使用默认分支并标明版本。引用带路径、版本和文件 SHA，可点击核对；事实与推测分开显示，证据不足或模型不可用时都有明确状态。
- **按版本复用**：Issue 内容不变且引用文件版本不变时复用原分析；任一变化会重新分析。更新失败时保留旧分析并标记过期。
- **可编辑、按账号隔离的草稿**：AI 生成稿先写入仓库候选草稿，不自动填入输入框之外的位置、更不自动发布。手工编辑按 GitHub 账号、仓库 ID、Issue 编号保存在当前浏览器；重新打开优先恢复本地修改。生成期间继续输入或切换 Issue，迟到结果都不会覆盖新文字或写错目标。
- **审慎发布**：发布前复核 GitHub 操作者、默认分支、启用范围、GitCode 评论令牌账号、当前指派、可评论状态与讨论版本。编辑期间有新评论/正文变化时先展示新增内容并中止本次提交。
- **幂等与待核实**：每个请求有唯一 `request_id`。发布前先登记「发送中」并写发布锁；重跑成功请求只返回原评论 ID。结果未知时显示「待核实」、保留草稿、暂停重复发送；「重新核对」只按作者、时间、正文回查原帖，不重发。
- **纯静态 + Actions**：GitHub Pages 提供页面，四个 GitHub Actions 工作流执行配置、同步分析、生成和发布，结果原子提交到同一仓库的 `data` 分支，不需要自建服务器或数据库。
- **安全边界**：匿名只读；GitHub 令牌只存在当前页面内存，不写本地存储、URL、工作流输入或仓库；GitCode 读写令牌分离，评论令牌只交给发布工作流；发布不走模型；Markdown 渲染禁用原始 HTML 与危险协议。

## 运行方式

```text
GitHub Pages（index.html · app.css · js/ · shared/）
        │  GitHub REST API（Actions 读写、Contents 只读）
        ▼
GitHub 仓库
  ├─ 默认分支：页面代码与 .github/workflows/*.yml
  └─ data 分支：config/、index.json、issues/、reviews/、drafts/、requests/、publish-locks/
        ▲
        │  GitHub Actions 的 GITHUB_TOKEN（contents: write）
GitHub Actions ──GITCODE_READ_TOKEN / GITCODE_PUBLISH_TOKEN──▶ GitCode OpenAPI v5
                └─ AI_API_KEY + AI_BASE_URL / AI_MODEL / AI_PROTOCOL ─▶ 模型服务
```

| 入口 | 工作流 | 说明 |
| --- | --- | --- |
| 仓库设置 → 保存 | [configure.yml](.github/workflows/configure.yml) | 校验仓库格式、访问权限、公开可见性，去重；原子写入配置；对新启用仓库执行首次同步与分析 |
| 定时 `7,37 * * * *` / 立即刷新 | [sync.yml](.github/workflows/sync.yml) | 支持全部启用仓库或指定仓库 ID；同步快照并更新有变化的分析 |
| 生成 | [generate.yml](.github/workflows/generate.yml) | 结合 Issue、证据、分析与可选补充要求生成候选正文，写入 `drafts/`；不发布 |
| 发布 | [publish.yml](.github/workflows/publish.yml) | 只发送点击时的正文快照；先登记发送中，再调用 GitCode 创建顶层评论 |
| 推送默认分支 | [pages.yml](.github/workflows/pages.yml) | 把静态页面部署到 GitHub Pages（Actions 方式） |

## 部署步骤

1. **创建公开 GitHub 仓库**：将本目录完整推送到默认分支（常见为 `main` 或 `master`）。GitHub Pages 的 `pages.yml` 默认监听这两个分支；若默认分支不同，请同时调整 `pages.yml` 的 `branches`。
2. **启用 Pages**：仓库 `Settings → Pages → Build and deployment → Source` 选择 **GitHub Actions**，然后运行或推送触发 `pages.yml`。常规项目站点 `https://<用户名>.github.io/<仓库>/` 会自动识别看板仓库；自定义域名请在 [site-config.js](site-config.js) 填 `owner` 与 `repo`（仅非敏感信息）。
3. **配置仓库变量与 Secrets**：见 [docs/setup-credentials.md](docs/setup-credentials.md)。也可以让 AI Agent 按以下调用方式协助你：

   > 请按 docs/setup-credentials.md 协助我配置 GitCode 和 AI 服务，跳过已完成项。请只给我操作入口和核对结果，不要索取任何密钥原值。

4. **连接 GitHub 并配置仓库**：打开 Pages 地址，每次新打开页面都是匿名只读。点击侧栏「连接 GitHub」，使用只授权本看板仓库、具备 **Actions 读写 + Contents 只读** 的细粒度令牌；连接成功后打开「仓库设置」，逐行填写公开 GitCode 仓库地址或 `组织/仓库`，保存后会校验并首次同步。

### 必须准备的配置

| 类型 | 名称 | 用途 |
| --- | --- | --- |
| Variable | `OWNER_GITHUB_ID` | **GitHub 数字用户 ID**，唯一允许手动触发/重跑任务的人；不是 GitCode ID |
| Secret | `GITCODE_READ_TOKEN` | 读取 GitCode 用户、仓库、Issue、评论、分支/标签与文件；供 configure / sync / generate 使用 |
| Secret | `GITCODE_PUBLISH_TOKEN` | 与读令牌对应同一个 GitCode 账号；只交给 publish 工作流核对身份并创建评论 |
| Secret | `AI_API_KEY` | 模型服务商签发的专用密钥。缺失时仍可查看与手写回复，自动分析和生成不可用 |
| Variable | `AI_BASE_URL`、`AI_MODEL`、`AI_PROTOCOL` | 模型地址、模型名与协议；支持 `openai`、`anthropic`、`openai-responses` |

GitHub 令牌不会进入 Actions；页面只接受这一枚令牌并在浏览器内存中直接访问 `https://api.github.com`。GitCode 与 AI 密钥只存于 GitHub Actions Secrets，绝不输入页面，也不写入工作流输入。

## 本地开发与测试

环境要求：Node.js **22 或更新**、Chrome/Edge（端到端测试用；没有浏览器时会跳过 E2E）。

```powershell
npm install
npm run test:unit          # 纯函数、解析、安全渲染、授权、模型输出等
node --test tests/integration.test.mjs   # 实际执行工作流脚本，对模拟 GitHub/GitCode/AI 联调
npm run test:e2e           # Playwright Core + 本机 Chrome，真实浏览器验收关键路径
npm test                   # 全部测试
```

测试使用 [tests/helpers/harness.mjs](tests/helpers/harness.mjs) 中的本地模拟服务：GitHub REST（Git Data / Contents / Actions）、GitCode API v5、OpenAI Chat Completions 协议。测试不会访问真实 GitHub、GitCode 或模型，不需要真实密钥。若本机 Chrome 不在常见路径，可设置 `CHROME_PATH` 环境变量。

只看真实公开数据（只读，可选）：

```powershell
npm run preview -- --board <owner>/<repo>
# 打开输出的 http://127.0.0.1:4173/ ；本地预览支持 ?board=owner/repo，生产 Pages 不使用该参数
```

`site-config.js` 的 `apiBase` 仅用于本地模拟 API 测试；生产环境保持为空。页面 Content Security Policy 只允许连接 GitHub 官方 API 与本机回环地址。

## 目录

| 路径 | 内容 |
| --- | --- |
| [index.html](index.html)、[app.css](app.css)、[js/](js/) | 无框架静态工作台；`js/app.js` 负责状态与交互，`js/github.js` 负责 GitHub REST，`js/storage.js` 负责本地草稿 |
| [shared/](shared/) | 浏览器与 Node 共用：仓库输入解析、请求编号/状态、安全 Markdown |
| [scripts/lib/](scripts/lib/) | GitCode 客户端、GitHub 数据分支原子提交、请求回执、AI 适配、证据检索、同步/配置/生成/发布核心 |
| [scripts/configure.mjs](scripts/configure.mjs) 等 | 工作流入口；`scripts/authorize.mjs` 在读取凭证前核对触发者/重跑者/默认分支 |
| [.github/workflows/](.github/workflows/) | configure / sync / generate / publish / pages |
| [docs/setup-credentials.md](docs/setup-credentials.md) | 供 AI Agent 读取的凭据配置流程 |
| [docs/operations.md](docs/operations.md) | 数据文件约定、状态、回查与人工处置、故障排查 |
| [tests/](tests/) | 单元、后端集成与真实浏览器 E2E 测试 |

## 上线前核对

- 看板 GitHub 仓库需要公开，页面才可匿名读取公开结果；本首版只配置公开 GitCode 仓库，并排除明确标记为保密或其他受限可见性的 Issue。
- 本首版只支持 `OWNER_GITHUB_ID` 对应的单个人操作。其他 GitHub 账号即使有看板仓库的 Actions 权限，也会在读取任何密钥前被授权任务拒绝。
- 分析与生成稿保存在看板仓库的 `data` 分支；**公开仓库的任何读者都能读取当前文件，GitHub 提交历史也可能保留旧内容**。不要把保密 Issue、私有仓库内容或密钥放入其中。
- 定时任务由 GitHub 调度，可能延迟；默认每 30 分钟。界面按北京时间显示实际成功完成时间，失败时会标记旧快照过期。
- 自动化测试覆盖模拟接口下的成功、部分失败、超时、重跑、并发、越权、动态变化和 XSS 等路径；真实 GitCode 部署的权限名称与模型兼容性仍需按 [运维说明](docs/operations.md) 与 [凭据配置流程](docs/setup-credentials.md) 联调确认。
