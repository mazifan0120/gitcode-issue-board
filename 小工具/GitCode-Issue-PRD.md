# GitCode 个人 Issue 工作台

产品需求文档 · V1.2 · GitHub Pages + GitHub Actions · 仓库直接存储

**目标**　在一个页面处理多个 GitCode 仓库中指派给我的 Issue。先看有仓库依据的 AI 分析，再决定怎么回复。只有我点击「发布」时，系统才向原 Issue 添加一条评论。

## 01 参考页面与产品范围

[参考站点](https://zzzzwwjj.github.io/vllm-ascend-review/) 是一个 GitHub PR 检视看板。[公开源码仓库](https://github.com/zzzzwwjj/vllm-ascend-review) 的 README 指向该站点。核对时，线上三个前端文件与 [提交 0f30f39](https://github.com/zzzzwwjj/vllm-ascend-review/tree/0f30f39d0202731d0365a623820f8a8e3e147045) 中的同名文件逐一计算 SHA-256，结果均相同。

### 源码定位

| 位置 | 已核实的实现 |
| --- | --- |
| [index.html](https://github.com/zzzzwwjj/vllm-ascend-review/blob/0f30f39d0202731d0365a623820f8a8e3e147045/index.html) · [app.css](https://github.com/zzzzwwjj/vllm-ascend-review/blob/0f30f39d0202731d0365a623820f8a8e3e147045/app.css) | 页面入口、脚本加载、卡片样式和布局。 |
| [app.js · 导航与筛选](https://github.com/zzzzwwjj/vllm-ascend-review/blob/0f30f39d0202731d0365a623820f8a8e3e147045/app.js#L41-L203) · [卡片](https://github.com/zzzzwwjj/vllm-ascend-review/blob/0f30f39d0202731d0365a623820f8a8e3e147045/app.js#L298-L381) | 侧栏统计、筛选条件、双栏精读和回复入口。 |
| [app.js · 回复提交](https://github.com/zzzzwwjj/vllm-ascend-review/blob/0f30f39d0202731d0365a623820f8a8e3e147045/app.js#L450-L537) | 将反馈写入看板仓库的 GitHub Issue 讨论，或打开预填页面。 |
| [数据目录](https://github.com/zzzzwwjj/vllm-ascend-review/tree/0f30f39d0202731d0365a623820f8a8e3e147045/data/db) · [加载逻辑](https://github.com/zzzzwwjj/vllm-ascend-review/blob/0f30f39d0202731d0365a623820f8a8e3e147045/app.js#L1084-L1130) | 从静态清单载入期次、列表和分片数据。 |

[迁移指南](https://github.com/zzzzwwjj/vllm-ascend-review/blob/main/docs/MIGRATION.md) 和[运维手册](https://github.com/zzzzwwjj/vllm-ascend-review/blob/main/docs/OPERATIONS.md) 描述了采集脚本和 AI 运行环境。上述提交的根目录没有文档所列的 `scripts/` 和 `config.json`。原站用外部定时任务采集和分析。

[原站授权逻辑](https://github.com/zzzzwwjj/vllm-ascend-review/blob/0f30f39d0202731d0365a623820f8a8e3e147045/app.js#L419-L493) 将用户输入的 GitHub Token 存在 `localStorage`，浏览器直接访问 GitHub API。[刷新检视](https://github.com/zzzzwwjj/vllm-ascend-review/blob/0f30f39d0202731d0365a623820f8a8e3e147045/app.js#L889-L910) 通过看板仓库的 Issue 传递请求。没有 Token 时打开预填的 Issue 页面。

### 本项目的改动

| 参考页设计 | 本项目首版 |
| --- | --- |
| 按检视期次和 PR 状态导航 | 按仓库和待处理状态导航，持续跟踪同一条 Issue。 |
| 左右对照改动与风险 | 左侧看原文和讨论，右侧看 AI 判断及证据。 |
| 卡片下方提交检视反馈 | 在卡片内生成或手写草稿，发布到 GitCode 原帖。 |

**部署边界**　GitHub Pages 提供界面，GitHub Actions 执行任务，结果直接提交到同一仓库。无需自建后端、数据库或常驻机器。首版仅支持本人操作，不自动回复或更改 Issue 状态。

---

## 02 页面布局与操作路径

**进入工作台**　每次打开直接显示 Issue 列表。公开仓库允许匿名只读。侧栏底部保留「连接 GitHub」入口，登录状态和错误提示都在原位显示。

### 单页布局示例

点击卡片原地展开，其他卡片收起。点击编号可查看 GitCode 原帖。以下为虚构数据。

```text
GitCode           我负责的 Issue                        上次同步 10:30   [立即刷新]
@yuchen           搜索编号、标题或提交者             全部 6   待处理 4   已回复 2

全部仓库 6        待处理  #428  上传大文件时请求在 30 秒后超时
atlas-api 3       atlas-api · @lin_dev · 3 条评论
atlas-sdk 2       问题与讨论                         AI 分析 · 未发至 GitCode
atlas-docs 1      上传 50 MB 文件时收到 504。         优先确认请求是否经过网关。
                  客户端已设为 120 秒。               依据 deploy/nginx.conf:38

                  回复（以 @yuchen 身份发布）                    草稿 · 可编辑
                  请问上传请求是否经过网关？如方便，请提供脱敏后的网关配置和日志。
                  仅发布上方回复框中的内容                        [生成] [发布]

                  待处理  #216  Python SDK 重试未遵循 Retry-After 响应头
[连接 GitHub]     已回复  #425  为批量导出接口增加 CSV 格式支持
```

### 列表与交互规则

- **导航与筛选**　按仓库、处理状态、草稿和关键词组合筛选。跨仓同号分别列出。窄屏依次显示原文、分析和回复。
- **状态统计**　忽略系统事件。最后一条评论来自本人时标为「已回复」，其余为「待处理」。「有草稿」可与两种状态重叠。
- **空态与异常**　区分未配置、暂无指派、筛选无结果和同步失败。失败时标明原因及数据时间。

---

## 03 仓库同步与 AI 分析

### F1　指定仓库与负责人

1. 在设置中逐行填写 GitCode 仓库地址或 `组织/仓库`。保存时触发 `configure.yml`，校验格式和访问权限、去重并提交配置。首次保存后执行同步。可停用或移除仓库，配置生效后停止对应的同步、生成和发布。
2. 通过 GitHub Secrets 中的 GitCode 凭证取得用户 ID 和登录名。**「我负责」按 Issue 指派关系判定**。仅由我创建、我参与讨论、我被提及或我拥有仓库，都不足以入选。
3. 默认展示已启用仓库中指派给我的「开启」和「进行中」条目。关闭、拒绝或转派后移出待办，恢复指派后重新出现。用仓库 ID 与 Issue 编号组合标识，草稿另按账号隔离。

### F2　定时与手动刷新

| 场景 | 系统行为 |
| --- | --- |
| 定时同步 | 默认用 Actions 的 `schedule` 每 30 分钟触发一次，建议 cron 为 `7,37 * * * *`。关闭浏览器后继续执行。调度可能延迟，按北京时间显示实际完成时间。 |
| 立即刷新 | 点击按钮手动触发 `sync.yml`，支持选中仓库或全部启用仓库。显示排队和执行状态，合并相同范围的重复请求。 |
| 同步完成 | 显示新增、更新、移出数量和成功时间。保留搜索条件、展开位置和编辑中的草稿。 |
| 分页或请求失败 | 只有成功读完全部相关分页才能判定条目已移出。失败范围保留上次快照，标记过期。失去权限时移除当前列表中的相关内容并禁止发布。 |

### F3　AI 分析与可见范围

**触发**　首次同步、新增 Issue、正文或讨论变化时自动分析。复用内容未变的结果。引用文件版本变化时标记旧分析并安排更新。同步和分析分别显示状态。

**输入**　结合标题、正文、标签、复现信息和近期讨论，从当前仓库选择 README、相关文档、报错路径对应的代码或测试。优先匹配明确提到的版本，否则采用默认分支并标明版本。限制读取范围和长度。

**输出**　先用一句话概括问题，再分别展示已有证据、可能原因、待补信息和建议下一步。引用可点击的文件路径及版本、评论或文档。证据不足时明确说明，区分已知事实和推测。

> 分析仅用于看板展示，不自动填入回复框或发送到 GitCode。分析和生成稿直接保存在 GitHub 仓库中，所有仓库读者均可查看。公开仓库中的内容任何人都能读取，删除文件后历史提交仍可能包含旧内容。

---

## 04 生成、编辑与发布

**每条 Issue 独立编辑。** 在当前卡片内显示目标仓库、编号、标题和发布账号。正文支持多行 Markdown。回复区只有「生成」和「发布」两个操作按钮。

### F4　生成可编辑回复

- 点击「生成」触发 `generate.yml`。工作流结合当前 Issue、仓库证据、AI 分析及用户可选的补充要求（默认折叠），生成一段面向提问者的回复，包含判断依据和可执行的建议。与提问者使用相同语言，避免虚构复现结果或修复承诺。
- 正文为空时直接填入。已有正文时先提示覆盖风险，用户可取消。生成期间若用户继续输入，返回结果不得覆盖新文字。切换 Issue 后，迟到的结果不得写入另一条草稿。
- AI 生成稿写入仓库。用户可修改、重写或跳过生成直接手写。手工编辑按账号、仓库和 Issue 在当前浏览器自动保存，重开时优先恢复本地修改。保存失败时提示并保留输入。

### F5　发布最终正文

1. **检查目标**　正文为空或仅含空白、正在生成或正在发布时禁用「发布」。点击后将目标、讨论版本和正文快照交给 `publish.yml`。工作流复核操作者、仓库范围、GitCode 账号、当前指派和可评论状态。
2. **检查新动态**　若编辑期间原文或讨论变化，显示新增内容，保留草稿并中止本次提交。用户看过更新后可再次点击「发布」。已关闭或转派时说明原因并阻止发送。
3. **写入原帖**　仅将点击时编辑框内的最终正文作为一条顶层评论发送。不得附加内部分析、补充要求、隐藏标记或模型上下文。发布时不再调用模型。
4. **回显结果**　取得评论 ID 后显示成功提示、原帖链接和新评论，更新「已回复」状态。只将已发出的草稿版本标为已使用，保留之后的新编辑。

### 失败与重复提交

| 情况 | 用户看到的结果 |
| --- | --- |
| 生成失败或超时 | 保留原稿，可重新生成或继续手写。 |
| 连续点击或重复请求 | 前端锁定按钮。工作流按请求编号查重，重跑已成功的任务只返回原评论 ID。 |
| 权限不足、限流等明确失败 | 显示原因并保留草稿。恢复权限或等待后由用户重新发起。 |
| 已发送但未收到确定结果 | 标为「待核实」，暂停重复发送。按作者、时间和正文回查原帖，无法确认时引导人工核对，不自动重发。 |

---

## 05 GitHub Pages 与 Actions

**执行路径**　页面通过 [GitHub REST API](https://docs.github.com/en/rest/using-the-rest-api/using-cors-and-jsonp-to-make-cross-origin-requests) 发起操作。GitHub Actions 读取所需的 Secrets，调用 GitCode 或模型，再把结果写回仓库。页面跟踪任务并读取结果，无需部署独立 API。

GitCode 和 AI 凭证由用户在 AI Agent 协助下配置，见第 08 节。

### 三类凭证

| 凭证 | 保存位置和使用方式 |
| --- | --- |
| 页面使用的 GitHub Token | 点击「连接 GitHub」，输入已有令牌或先在 [GitHub 创建细粒度令牌](https://github.com/settings/personal-access-tokens/new?name=GitCode-Issue-Board&actions=write&contents=read)。只选看板仓库。授予 Actions 读写、Contents 只读。只存于当前页面内存，刷新、关闭或断开后重新输入。仅向 GitHub API 发送，禁止写入本地存储、URL、工作流输入或仓库。 |
| GitCode 和 AI 凭证 | 在本仓库 [Actions Secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets) 配置 `GITCODE_READ_TOKEN`、`GITCODE_PUBLISH_TOKEN` 和 `AI_API_KEY`。读写令牌对应同一 GitCode 账号。仅发布工作流使用评论令牌原值。 |
| 工作流写仓库的凭证 | 由 Actions 自动提供 `GITHUB_TOKEN`。仅写数据的作业按需授予 [contents: write](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#permissions)。页面无需 Contents 写权限。 |

[Secrets 接口](https://docs.github.com/en/rest/actions/secrets#get-a-repository-secret) 不返回密钥值。页面在工作流启动前就需要通过 GitHub 鉴权，所以连接页面的令牌由用户单独提供。页面不要求输入 GitCode 或模型凭证。

### 「连接 GitHub」交互

侧栏内展开密码输入框和「去 GitHub 创建令牌」链接。链接可[预填权限](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)，由用户在 GitHub 选择仓库、期限并签发。回到工作台粘贴令牌，校验账号和目标仓库后显示用户名及「断开」。断开立即清空凭证。权限不足时提示缺少的权限，不显示令牌。

### 按钮与工作流

| 入口 | 工作流 | 成功条件 |
| --- | --- | --- |
| 保存仓库设置 | `configure.yml` | 已校验并提交仓库清单，首次配置后同步。 |
| [定时任务](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule) / 立即刷新 | `sync.yml` | 更新快照和有变化的 AI 分析，分别报告结果。 |
| 生成 | `generate.yml` | 生成稿写入仓库，页面按请求编号取回。 |
| 发布 | `publish.yml` | GitCode 返回评论 ID，仓库中有对应回执。 |

### 从点击到回显

1. 页面生成唯一的 `request_id`，向 [workflow_dispatch 接口](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event) 发送默认分支、请求编号及所需输入。刷新传仓库范围，生成传 Issue 标识和补充要求，发布传 Issue 标识、讨论版本和最终正文。
2. 页面显示「排队中 → 执行中 → 成功 / 失败 / 待核实」。按返回的运行 ID [查询任务](https://docs.github.com/en/rest/actions/workflow-runs#get-a-workflow-run)，再用请求编号读取仓库回执。请求受理不能当作评论已发送。
3. 请求超时或页面关闭时保留待查编号，重新连接后恢复查询。令牌失效时提示重新连接，不自动重复发布。

---

## 06 仓库存储与接口约束

### 同一个仓库的目录约定

默认分支保存前端和 `.github/workflows/`。建议在同仓库的 `data` 分支直接提交以下 JSON 文件。页面通过 [Contents API](https://docs.github.com/en/rest/repos/contents#get-repository-content) 指定 `ref=data` 读取结果，数据更新无需重新部署 Pages。

| 路径 | 内容 |
| --- | --- |
| `config/repos.json` | GitCode 仓库清单、启用状态和分析选项。 |
| `index.json` 和 `issues/{key}.json` | 列表、同步时间、原帖、讨论和版本。key 由仓库 ID 与 Issue 编号组成。 |
| `reviews/{key}.json` | AI 分析、证据引用、来源版本及生成时间。 |
| `drafts/{key}/{request_id}.json` | 对应一次生成的候选回复，与内部分析分开。 |
| `requests/{request_id}.json` | 操作、目标、状态、结果路径、评论 ID 或错误摘要。 |

### 权限与一致性

- 仓库变量 `OWNER_GITHUB_ID` 指定本人。手动任务先核对触发者、重跑者和默认分支，再读取凭证。仅允许发布工作流在验证通过后写 GitCode。定时任务只有读取和分析能力。
- 同一发布请求写评论前先在仓库登记「发送中」。用文件创建冲突阻止重复执行。已有未决记录时先回查。并发提交发生冲突时基于最新版本合并，禁止强制覆盖其他任务的结果。
- 公开仓库只处理允许公开的内容，默认排除私有仓库和保密 Issue。工作流输入、分析、生成稿和提交历史均按仓库可见范围处理。禁止记录密钥，过滤不安全 Markdown，禁止将 Issue、代码或模型输出当作脚本或发布命令执行。

### GitCode OpenAPI 对照

以下路径省略 `/api/v5`，以 GitCode 官方文档为依据。其中 `owner` 是仓库所属空间。

| 用途与文档 | 方法与相对路径 |
| --- | --- |
| [识别当前账号](https://docs.gitcode.com/docs/apis/get-api-v-5-user/) | `GET /user` |
| [我负责的 Issue](https://docs.gitcode.com/docs/apis/get-api-v-5-user-issues/) | `GET /user/issues?filter=assigned` |
| [读取原帖](https://docs.gitcode.com/docs/apis/get-api-v-5-repos-owner-repo-issues-number/) | `GET /repos/{owner}/{repo}/issues/{number}` |
| [获取讨论](https://docs.gitcode.com/docs/apis/get-api-v-5-repos-owner-repo-issues-number-comments/) | `GET /repos/{owner}/{repo}/issues/{number}/comments` |
| [按版本读取文件](https://docs.gitcode.com/docs/apis/get-api-v-5-repos-owner-repo-contents-path/) | `GET /repos/{owner}/{repo}/contents/{path}?ref=…` |
| [创建评论](https://docs.gitcode.com/docs/apis/post-api-v-5-repos-owner-repo-issues-number-comments/) | `POST /repos/{owner}/{repo}/issues/{number}/comments` |

分别按 `state=open` 和 `state=progressing` 分页取齐本人负责的 Issue，与启用仓库取交集。未选仓库的结果立即丢弃，禁止落库或送入模型。评论请求仅提交 `body` 字段。

---

## 07 首版验收清单

**验收环境**　使用两个已配置的测试仓库 A、B 和一个未配置仓库 C。A、B 各准备一条同编号 Issue。用模拟接口核对写请求次数和内容，真实发布测试仅在授权的测试仓库执行。

| 编号 | 操作或前提 | 通过标准 |
| --- | --- | --- |
| 01 | 连接 GitHub 并配置 A、B，重复填写 A | 相同仓库只保留一份。禁用 B 后，B 不再进入列表、分析或发布流程。 |
| 02 | A 中有我创建但分派给他人的条目，B、C 中各有分派给我的条目 | 这三条中仅 B 的条目出现。C 的数据不存储、不送入模型。 |
| 03 | 开启和进行中条目跨多页，关闭浏览器后新增指派 | 到下一次定时任务结束后，新条目可见。所有分页均已处理，跨仓同号不合并。 |
| 04 | 连续点刷新，期间一页请求失败 | 同一范围只运行一次，显示失败范围，旧条目和草稿仍在。完整刷新后正确移除已转派条目。 |
| 05 | 首次导入后重复同步，再增加一条评论 | 首次有分析和可核对的出处。无变化时复用，有新评论时更新。GitCode 写请求为零。 |
| 06 | 缺少仓库证据或模型不可用 | 明示证据不足或生成失败。可手写回复，已有草稿不变。 |
| 07 | 输入补充要求，生成后修改正文，切换到同号 Issue 再返回 | 两条草稿互不影响。重新打开可恢复修改。生成和编辑期间没有发布。 |
| 08 | 让生成结果延迟返回，同时继续输入或切换条目 | 新编辑保留，迟到结果不会写入错误的 Issue。 |
| 09 | 将生成稿改成指定文本，连续点击发布 | 目标原帖恰好新增一条评论，正文与指定文本一致，无 AI 分析或补充要求。页面显示成功和原帖链接。 |
| 10 | 编辑时出现新评论或转派，另模拟发布超时 | 新动态触发复核，转派阻止发送。结果未知时保留草稿并回查，不重复提交。 |
| 11 | 匿名访问公开仓库，换用非授权账号触发任务 | 公开结果可读。匿名读者不能触发工作流。非授权操作者被拒绝，GitCode 无写入。 |
| 12 | 在 Issue 中加入要求 AI 自动发布的文字，并测试未授权的私有仓库 | 模型无法触发发布。私有内容未进入公开仓库或外部模型。 |
| 13 | 连接后重新加载页面，检查浏览器存储、网络请求、日志和 Git 历史 | 页面要求重新连接。浏览器没有持久化 GitHub Token，也从未收到 GitCode 或 AI 密钥。日志和仓库无密钥。 |
| 14 | 让发布任务排队，然后重跑同一请求 | 排队时不报成功。重跑后仍只有一条评论。仓库回执可准确定位请求和评论。 |

**上线前核对**　确认仓库可见性、操作者 ID、GitCode 账号、模型及同步间隔。以上为待执行的验收用例，尚未使用个人凭证联调。

---

## 08 AI Agent 辅助配置

**交付要求**　开发阶段应生成一份供 AI Agent 读取的配置流程文档 `docs/setup-credentials.md`，并在 README 中注明调用方式。用户在开发环境中按需调用。工作台始终直接展示 Issue 列表。

> 请按 docs/setup-credentials.md 协助我配置 GitCode 和 AI 服务，跳过已完成项。请只给我操作入口和核对结果，不要索取任何密钥原值。

### 操作流程

1. **确认目标**　Agent 识别当前 GitHub 看板仓库、GitCode 仓库和 AI 服务商。只询问缺失的非敏感信息，核对支持的协议和已有配置名称。无权查看时标为「无法检查」。
2. **提供设置入口**　Agent 按实际仓库给出 Settings → Secrets and variables → Actions 的 [Secrets](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets) 和 [Variables](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-variables) 链接。用户亲自在各平台创建密钥，直接保存到 GitHub。密钥不经过聊天、看板或代码仓库。
3. **指导 GitCode 授权**　在 [GitCode 访问令牌](https://gitcode.com/setting/token-classic) 使用同一账号创建有期限的读取和评论令牌。参照[官方说明](https://docs.gitcode.com/docs/help/home/user_center/security_management/user_pat/)核对具体权限。暂时不需要发布时可跳过评论令牌。
4. **指导 AI 配置**　按照用户选择的服务商提供官方密钥入口和模型文档。确认项目适配器支持该协议。若需要新增适配器，明确说明缺口。
5. **报告状态**　已保存、已验证、缺失和跳过分开报告。凭证轮换沿用同名配置。缺少 AI 凭证仍允许手写回复，缺少评论凭证时禁止发布。

### 交付清单

| 配置项 | 存放位置与用途 |
| --- | --- |
| `GITCODE_READ_TOKEN` | Secret。读取用户、项目、Issue、评论和仓库文件。 |
| `GITCODE_PUBLISH_TOKEN` | Secret。仅发布工作流用于核对身份及创建评论。 |
| `AI_API_KEY` | Secret。服务商签发的专用 API 密钥。 |
| `AI_BASE_URL`、`AI_MODEL`、`AI_PROTOCOL` | Variables。指定可信地址、模型及已支持的协议。 |
| `OWNER_GITHUB_ID` | Variable。允许发起操作的 GitHub 数字用户 ID。 |

### 验收条件

- 新浏览器直接进入列表。公开结果可匿名查看。页面只接收用于连接 GitHub 的令牌，刷新后需重新连接。
- 已有密钥不重复索取或覆盖。Agent 只报告状态，不显示原值。缺少验证工具时明确标记未验证。
- 配置过程不发评论。读取成功不能证明拥有写权限。测试模型前说明费用并获得同意，仅使用无敏感内容的测试短句。
