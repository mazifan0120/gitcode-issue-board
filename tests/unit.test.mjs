import test from "node:test";
import assert from "node:assert/strict";
import { parseRepositoryInput, normalizeFullName, isValidGitHubCoordinates } from "../shared/repo.js";
import { makeIssueKey, parseIssueKey, normalizeSyncScope, sameScope, isValidRequestId, scopeKey } from "../shared/request.js";
import { renderMarkdown, escapeHtml, safeHttpUrl } from "../shared/markdown.js";
import { extractJsonLoose } from "../scripts/lib/http.mjs";
import {
  normalizeState,
  isAssignedTo,
  isSystemComment,
  normalizeComment,
  isPublicIssue,
  isCommentableIssue,
  buildIssueSnapshot,
  discussionVersionOf,
  isRepoPublic,
  normalizeConfiguredRepo
} from "../scripts/lib/issues.mjs";
import { findMatchingSentComments, diffSnapshots, normalizeBodyForCompare } from "../scripts/lib/publish-core.mjs";
import {
  extractVersionMentions,
  extractFileMentions,
  sanitizeAnalysisOptions,
  evidenceVersionOf,
  normalizeRepoRelativePath
} from "../scripts/lib/evidence.mjs";
import { AIClient, getAIConfig, parseAnalysisOutput, parseGenerationOutput } from "../scripts/lib/ai.mjs";
import { evaluateRunAuthorization } from "../scripts/authorize.mjs";
import { redactSecrets, safeErrorMessage } from "../scripts/lib/errors.mjs";
import { normalizeDataPath } from "../scripts/lib/github-data.mjs";
import { GitCodeClient } from "../scripts/lib/gitcode.mjs";
import { MockGitCodeServer } from "./helpers/mock-gitcode.mjs";
import { resolveBoardConfig } from "../js/config.js";

test("仓库输入解析：组织/仓库与 GitCode 地址，去重规范化", () => {
  assert.deepEqual(parseRepositoryInput(" openfuyao/atlas-api "), {
    ok: true, owner: "openfuyao", name: "atlas-api",
    fullName: "openfuyao/atlas-api", htmlUrl: "https://gitcode.com/openfuyao/atlas-api"
  });
  const fromUrl = parseRepositoryInput("https://gitcode.com/openfuyao/atlas-sdk.git/");
  assert.equal(fromUrl.ok, true);
  assert.equal(fromUrl.fullName, "openfuyao/atlas-sdk");
  assert.equal(parseRepositoryInput("https://atomgit.com/openfuyao/atlas-docs").ok, true);
  assert.equal(normalizeFullName(" OpenFuyao/Atlas-API "), "openfuyao/atlas-api");
  assert.equal(isValidGitHubCoordinates("octo-org", "gitcode-board"), true);

  for (const bad of ["", "a", "a/b/c", "../x", "a/..", "https://github.com/a/b", "javascript:alert(1)", "https://gitcode.com/a", "https://user:pass@gitcode.com/a/b", "a/b c", "https://gitcode.com/a/b/tree/main"]) {
    assert.equal(parseRepositoryInput(bad).ok, false, bad);
  }
});

test("Issue key、状态与刷新范围工具", () => {
  assert.equal(makeIssueKey("101", 7), "101-7");
  assert.deepEqual(parseIssueKey("101-7"), { repoId: "101", number: "7", key: "101-7" });
  assert.notEqual(makeIssueKey(101, 7), makeIssueKey(102, 7));
  assert.equal(parseIssueKey("101-x"), null);
  assert.equal(normalizeState("opened"), "open");
  assert.equal(normalizeState("progressing"), "progressing");
  assert.equal(normalizeState("close"), "closed");
  assert.equal(isValidRequestId("req-12345678"), true);
  assert.equal(isValidRequestId("bad id"), false);
  assert.deepEqual(normalizeSyncScope(["2", "1", "2"]), { mode: "selected", repoIds: ["1", "2"] });
  assert.equal(normalizeSyncScope("all").mode, "all");
  assert.equal(sameScope({ mode: "selected", repoIds: ["2", "1"] }, ["1", "2"]), true);
  assert.equal(sameScope({ mode: "selected", repoIds: ["1"] }, ["1", "2"]), false);
  assert.equal(scopeKey({ mode: "all" }, ["2", "1"]), "all:1,2");
});

test("安全 Markdown：转义原始 HTML、拦截危险链接并保留格式", () => {
  const html = renderMarkdown("# 标题\n\n**粗体** 与 `a < b`\n\n<script>alert(1)</script>\n\n[危险](javascript:alert(1))\n\n[安全](https://example.com/a?b=1&c=2)\n\n- 项目一\n- 项目二\n\n```js\nconst x = \"<img onerror=1>\";\n```");
  assert.match(html, /<h1>标题<\/h1>/);
  assert.match(html, /<strong>粗体<\/strong>/);
  assert.match(html, /<code>a &lt; b<\/code>/);
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(html.includes("[危险](javascript:alert(1))"));
  assert.ok(!html.includes("<img"));
  assert.match(html, /href="https:\/\/example\.com\/a\?b=1&amp;c=2"/);
  assert.match(html, /<ul><li>项目一<\/li><li>项目二<\/li><\/ul>/);
  assert.match(html, /<pre><code>const x = &quot;&lt;img onerror=1&gt;&quot;;<\/code><\/pre>/);
  assert.equal(safeHttpUrl("data:text/html,<script>"), null);
  assert.equal(safeHttpUrl("https://ok.example/x"), "https://ok.example/x");
  assert.equal(escapeHtml(`<a href="x">'&`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
});

test("Issue 快照：忽略系统事件、按最后评论判定已回复、跨仓同号隔离", () => {
  const repoA = { id: "101", owner: "team", name: "atlas-api", fullName: "team/atlas-api", htmlUrl: "https://gitcode.com/team/atlas-api", defaultBranch: "main" };
  const repoB = { id: "102", owner: "team", name: "atlas-sdk", fullName: "team/atlas-sdk", htmlUrl: "https://gitcode.com/team/atlas-sdk", defaultBranch: "master" };
  const viewer = { id: "gc-1", login: "yuchen" };
  const raw = {
    number: "7", title: "标题", body: "正文", state: "open", user: { login: "lin_dev" }, assignee: { login: "yuchen" },
    visibility_reason: "public", labels: [{ name: "缺陷" }], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-02T00:00:00Z", html_url: "https://gitcode.com/team/atlas-api/issues/7"
  };
  const comments = [
    { id: 1, body: "提问", user: { login: "lin_dev" }, created_at: "2026-01-01T00:00:00Z" },
    { id: 2, body: "标记进行中", user: { login: "yuchen" }, created_at: "2026-01-01T00:01:00Z", is_system: true },
    { id: 3, body: "我的回复", user: { login: "yuchen" }, created_at: "2026-01-02T00:00:00Z" }
  ];
  const a = buildIssueSnapshot({ rawIssue: raw, rawComments: comments, repo: repoA, viewer, syncedAt: "2026-01-03T00:00:00Z" });
  const b = buildIssueSnapshot({ rawIssue: raw, rawComments: comments, repo: repoB, viewer, syncedAt: "2026-01-03T00:00:00Z" });
  assert.equal(a.key, "101-7");
  assert.equal(b.key, "102-7");
  assert.notEqual(a.key, b.key);
  assert.notEqual(a.discussionVersion, b.discussionVersion);
  assert.equal(a.comments.length, 2);
  assert.equal(a.commentCount, 2);
  assert.equal(a.replyState, "replied");
  assert.equal(isSystemComment(comments[1]), true);
  assert.equal(isSystemComment(comments[2]), false);
  assert.equal(isAssignedTo(raw, viewer), true);
  assert.equal(isAssignedTo({ assignees: [{ login: "other" }] }, viewer), false);
  assert.equal(isAssignedTo({ assignees: [{ id: "gc-1", login: "renamed" }] }, viewer), true);
  assert.equal(isPublicIssue({ visibility_reason: "confidential" }), false);
  assert.equal(isPublicIssue({ visibility_reason: "other" }), false);
  assert.equal(isPublicIssue({}), true);
  assert.equal(isCommentableIssue({}), true);
  assert.equal(isCommentableIssue({ locked: true }), false);
  assert.equal(isCommentableIssue({ comments_disabled: true }), false);
  assert.equal(isCommentableIssue({ can_comment: false }), false);
  const replied = buildIssueSnapshot({ rawIssue: raw, rawComments: comments.slice(0, 1), repo: repoA, viewer });
  assert.equal(replied.replyState, "pending");
  const edited = { ...a, comments: a.comments.map((item, index) => index === 0 ? { ...item, body: "修改" } : item) };
  assert.notEqual(discussionVersionOf(edited), a.discussionVersion);
  assert.equal(isRepoPublic({ private: 0 }), true);
  assert.equal(isRepoPublic({ private: 1, public: 0 }), false);
  assert.equal(isRepoPublic({}), false);
  const configured = normalizeConfiguredRepo({ id: 101, full_name: "team/atlas-api", private: 0, default_branch: "main" }, parseRepositoryInput("team/atlas-api"));
  assert.equal(configured.public, true);
  assert.equal(configured.defaultBranch, "main");
});

test("证据提取：版本、文件路径与路径穿越防护", () => {
  assert.deepEqual(extractVersionMentions("升级到 v2.4.0 后仍失败；旧版 1.2.3 正常，v2.4.0 再次出现"), ["v2.4.0", "1.2.3"]);
  assert.deepEqual(extractFileMentions("见 `deploy/nginx.conf:38` 和 src/export.py#L12，也检查 tests/test_export.py。参考 https://gitcode.com/a/b/blob/main/docs/quickstart.md"), ["deploy/nginx.conf", "src/export.py", "tests/test_export.py"]);
  assert.equal(normalizeRepoRelativePath("./src/a.js"), "src/a.js");
  assert.equal(normalizeRepoRelativePath("../secret.txt"), null);
  assert.equal(normalizeRepoRelativePath("a/%2e%2e/b"), null);
  const normalized = sanitizeAnalysisOptions({ maxFiles: 99, maxFileChars: 5, recentComments: -1, includeRelatedTests: false });
  assert.deepEqual(normalized, { maxFiles: 10, maxFileChars: 1000, maxTotalChars: 32000, recentComments: 0, includeRelatedTests: false });
  const v1 = evidenceVersionOf([{ type: "file", path: "a", ref: "main", sha: "1" }, { type: "comment", id: "C1" }]);
  const v2 = evidenceVersionOf([{ type: "file", path: "a", ref: "main", sha: "2" }]);
  assert.notEqual(v1, v2);
});

test("模型输出解析：引用白名单、宽松 JSON 与回复正文", () => {
  const parsed = parseAnalysisOutput('```json\n{"summary":"一句话","evidenceSufficient":true,"knownFacts":[{"text":"事实","citations":["F1","BAD"]}],"possibleCauses":[{"text":"推测","citations":["C7"]}],"missingInfo":["版本"],"nextSteps":["核对"]}\n```', ["F1", "C7"]);
  assert.equal(parsed.summary, "一句话");
  assert.deepEqual(parsed.knownFacts[0].citations, ["F1"]);
  assert.equal(parsed.possibleCauses[0].citations[0], "C7");
  assert.equal(parsed.possibleCauses[0].confidence, "推测");
  assert.deepEqual(parsed.missingInfo, ["版本"]);
  assert.throws(() => parseAnalysisOutput("not json", []), /有效 JSON/);
  assert.deepEqual(parseGenerationOutput('{"body":"  回复正文  \\n"}'), { body: "回复正文" });
  assert.deepEqual(parseGenerationOutput("纯文本回复"), { body: "纯文本回复" });
  assert.throws(() => parseAnalysisOutput('{"summary":""}', []), /summary/);
});

test("发布回查匹配：作者、时间、正文且排除发送前已有评论", () => {
  const comments = [
    { id: 1, body: "相同正文", user: { login: "yuchen" }, created_at: "2026-01-01T00:00:00Z" },
    { id: 2, body: "目标\r\n正文\n", user: { login: "yuchen" }, created_at: "2026-01-01T00:10:00Z" },
    { id: 3, body: "目标\n正文", user: { login: "other" }, created_at: "2026-01-01T00:10:00Z" },
    { id: 4, body: "目标\n正文", user: { login: "yuchen" }, created_at: "2025-12-30T00:00:00Z" }
  ];
  const matches = findMatchingSentComments({ comments, publisherLogin: "yuchen", body: "目标\n正文", knownCommentIds: ["1"], startedAt: "2026-01-01T00:10:00Z" });
  assert.deepEqual(matches.map((item) => item.id), [2]);
  assert.equal(normalizeBodyForCompare("a\r\nb\n\n"), "a\nb");
  const old = { key: "101-7", title: "旧", body: "旧正文", state: "open", labels: [], assignees: [], comments: [{ id: "1", author: { login: "a" }, body: "旧评论" }] };
  const fresh = { ...old, title: "新", assignees: [{ login: "yuchen" }], comments: [...old.comments, { id: "2", author: { login: "b" }, body: "新评论" }] };
  const diff = diffSnapshots(old, fresh);
  assert.equal(diff.newComments.length, 1);
  assert.equal(diff.newComments[0].id, "2");
  assert.ok(diff.issueChanges.some((item) => item.field === "title" && item.after === "新"));
  assert.ok(diff.issueChanges.some((item) => item.field === "assignees"));
});

test("授权判定：触发者、重跑者、分支、事件与 OWNER_GITHUB_ID", () => {
  const repo = { default_branch: "main", full_name: "octo-org/gitcode-board" };
  const base = {
    path: ".github/workflows/publish.yml", event: "workflow_dispatch", head_branch: "main",
    head_repository: { full_name: "octo-org/gitcode-board" },
    actor: { id: 9001, login: "owner" }, triggering_actor: { id: 9001, login: "owner" }
  };
  assert.equal(evaluateRunAuthorization({ run: base, repositoryInfo: repo, ownerGithubId: "9001", expectedWorkflow: "publish.yml" }).ownerId, "9001");
  assert.throws(() => evaluateRunAuthorization({ run: { ...base, triggering_actor: { id: 9003 } }, repositoryInfo: repo, ownerGithubId: "9001", expectedWorkflow: "publish.yml" }), /所有者/);
  assert.throws(() => evaluateRunAuthorization({ run: { ...base, actor: { id: 9003 } }, repositoryInfo: repo, ownerGithubId: "9001", expectedWorkflow: "publish.yml" }), /所有者/);
  assert.throws(() => evaluateRunAuthorization({ run: { ...base, head_branch: "feature" }, repositoryInfo: repo, ownerGithubId: "9001", expectedWorkflow: "publish.yml" }), /默认分支/);
  assert.throws(() => evaluateRunAuthorization({ run: { ...base, path: ".github/workflows/sync.yml" }, repositoryInfo: repo, ownerGithubId: "9001", expectedWorkflow: "publish.yml" }), /工作流/);
  assert.equal(evaluateRunAuthorization({ run: { ...base, event: "schedule", path: ".github/workflows/sync.yml", actor: { id: 1 } }, repositoryInfo: repo, ownerGithubId: "9001", expectedWorkflow: "sync.yml" }).actorLogin, "schedule");
  assert.throws(() => evaluateRunAuthorization({ run: { ...base, event: "schedule", path: ".github/workflows/publish.yml" }, repositoryInfo: repo, ownerGithubId: "9001", expectedWorkflow: "publish.yml" }), /不允许/);
  assert.throws(() => evaluateRunAuthorization({ run: base, repositoryInfo: repo, ownerGithubId: "", expectedWorkflow: "publish.yml" }), /OWNER_GITHUB_ID/);
});

test("错误脱敏与数据路径约束", () => {
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz123456";
  const text = redactSecrets(`Authorization: Bearer ${secret} and token ${secret}?access_token=abc`, [secret]);
  assert.ok(!text.includes(secret));
  assert.match(text, /\[REDACTED\]/);
  assert.equal(safeErrorMessage(new Error("bad secret-token"), ["secret-token"]), "bad [REDACTED]");
  assert.equal(normalizeDataPath("/issues/101-7.json"), "issues/101-7.json");
  assert.throws(() => normalizeDataPath("../config"), /无效/);
  assert.throws(() => normalizeDataPath("a//b"), /无效/);
});

test("GitCode 客户端：分页读取、Bearer 认证且不把令牌放入 URL", async () => {
  const server = new MockGitCodeServer();
  await server.start();
  try {
    const client = new GitCodeClient({ token: server.readToken, baseUrl: server.apiBase, maxRetries: 0 });
    const items = await client.listAssignedIssues("open", { perPage: 1 });
    assert.ok(items.length >= 3, "should walk multiple pages when perPage=1");
    assert.ok(items.some((item) => item.number === 7));
    const comments = await client.listComments("team", "atlas-api", 7, { perPage: 1 });
    assert.ok(comments.length >= 2);
    assert.ok(server.requestLog.length > 0);
    assert.ok(server.requestLog.every((entry) => !entry.path.includes(server.readToken)));
    const repo = await client.getRepository("team", "atlas-api");
    assert.equal(repo.id, 101);
    await assert.rejects(() => client.getUser().then(() => { throw new Error("wrong"); }), /wrong/);
    const user = await client.getUser();
    assert.equal(user.login, "yuchen");
  } finally {
    await server.close();
  }
});

test("extractJsonLoose 支持代码围栏与前后说明", () => {
  assert.deepEqual(extractJsonLoose('说明\n```json\n{"a":1}\n```\n完'), { a: 1 });
  assert.deepEqual(extractJsonLoose('prefix {"a":{"b":2}} suffix'), { a: { b: 2 } });
  assert.throws(() => extractJsonLoose("nothing"), /有效 JSON/);
});

test("看板仓库识别：Pages 自动识别、自定义域名显式配置、查询参数仅限本机", () => {
  assert.deepEqual(resolveBoardConfig({ href: "https://octo-org.github.io/gitcode-board/" }, {}), {
    ok: true, owner: "octo-org", repo: "gitcode-board", fullName: "octo-org/gitcode-board",
    apiBase: "https://api.github.com", dataBranch: "data"
  });
  assert.equal(resolveBoardConfig({ href: "https://octo-org.github.io/" }, {}).repo, "octo-org.github.io");
  assert.equal(resolveBoardConfig({ href: "https://board.example.com/" }, {}).ok, false);
  assert.equal(resolveBoardConfig({ href: "https://board.example.com/" }, { owner: "octo-org", repo: "board", apiBase: "https://api.github.com" }).ok, true);
  assert.equal(resolveBoardConfig({ href: "https://evil.example/?board=victim/repo" }, {}).ok, false);
  assert.equal(resolveBoardConfig({ href: "http://127.0.0.1:4173/?board=octo-org/board" }, {}).ok, true);
  assert.equal(resolveBoardConfig({ href: "https://octo-org.github.io/gitcode-board/" }, { apiBase: "http://evil.example" }).ok, false);
});

test("工作流凭证隔离：发布不拿读令牌/AI 密钥，生成不拿评论令牌", async () => {
  const { readFile } = await import("node:fs/promises");
  const publish = await readFile(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8");
  const generate = await readFile(new URL("../.github/workflows/generate.yml", import.meta.url), "utf8");
  const configure = await readFile(new URL("../.github/workflows/configure.yml", import.meta.url), "utf8");
  const sync = await readFile(new URL("../.github/workflows/sync.yml", import.meta.url), "utf8");
  assert.ok(publish.includes("GITCODE_PUBLISH_TOKEN"));
  assert.ok(!publish.includes("GITCODE_READ_TOKEN"));
  assert.ok(!publish.includes("AI_API_KEY"));
  assert.ok(!publish.includes("scripts/generate"));
  assert.ok(generate.includes("GITCODE_READ_TOKEN") && generate.includes("AI_API_KEY"));
  assert.ok(!generate.includes("GITCODE_PUBLISH_TOKEN"));
  assert.ok(configure.includes("secrets.GITCODE_READ_TOKEN") && !configure.includes("secrets.GITCODE_PUBLISH_TOKEN"));
  assert.ok(sync.includes("secrets.GITCODE_READ_TOKEN") && !sync.includes("secrets.GITCODE_PUBLISH_TOKEN"));
  assert.ok(sync.includes("schedule:") && sync.includes("7,37 * * * *"));
  assert.ok(!publish.includes("AI_BASE_URL"));
  assert.ok(!publish.includes("AI_MODEL"));
});

test("AI 适配器：OpenAI Chat Completions、Anthropic Messages、OpenAI Responses 与配置校验", async () => {
  const calls = [];
  const fakeFetch = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    let payload;
    if (url.endsWith("/messages")) payload = { content: [{ type: "text", text: "anthropic ok" }] };
    else if (url.endsWith("/responses")) payload = { output_text: "responses ok" };
    else payload = { choices: [{ message: { content: "openai ok" } }] };
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const openai = new AIClient({ protocol: "openai", baseUrl: "https://api.example/v1", model: "m1", apiKey: "k1" }, { fetchImpl: fakeFetch });
  assert.equal(await openai.complete("系统", "用户"), "openai ok");
  assert.equal(calls[0].url, "https://api.example/v1/chat/completions");
  assert.equal(calls[0].options.headers.Authorization, "Bearer k1");
  assert.deepEqual(calls[0].body.messages.map((item) => item.role), ["system", "user"]);
  const anthropic = new AIClient({ protocol: "anthropic", baseUrl: "https://api.example/v1", model: "m2", apiKey: "k2" }, { fetchImpl: fakeFetch });
  assert.equal(await anthropic.complete("系统", "用户"), "anthropic ok");
  assert.equal(calls[1].url, "https://api.example/v1/messages");
  assert.equal(calls[1].options.headers["x-api-key"], "k2");
  assert.equal(calls[1].body.system, "系统");
  const responses = new AIClient({ protocol: "openai-responses", baseUrl: "https://api.example/v1", model: "m3", apiKey: "k3" }, { fetchImpl: fakeFetch });
  assert.equal(await responses.complete("系统", "用户"), "responses ok");
  assert.equal(calls[2].url, "https://api.example/v1/responses");
  assert.equal(calls[2].body.instructions, "系统");
  assert.equal(getAIConfig({}), null);
  assert.equal(getAIConfig({ AI_API_KEY: "k", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "m", AI_PROTOCOL: "openai" }).protocol, "openai");
  assert.throws(() => getAIConfig({ AI_API_KEY: "k", AI_BASE_URL: "https://api.example/v1", AI_MODEL: "m", AI_PROTOCOL: "unknown" }), /不支持的 AI_PROTOCOL/);
  assert.throws(() => getAIConfig({ AI_API_KEY: "k", AI_BASE_URL: "http://api.example/v1", AI_MODEL: "m", AI_PROTOCOL: "openai" }), /必须使用 HTTPS/);
  assert.equal(getAIConfig({ AI_API_KEY: "k", AI_BASE_URL: "http://127.0.0.1:9999/v1", AI_MODEL: "m", AI_PROTOCOL: "openai" }).baseUrl, "http://127.0.0.1:9999/v1");
});
