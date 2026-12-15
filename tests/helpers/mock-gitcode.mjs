import http from "node:http";
import { createHash } from "node:crypto";

const clone = (value) => structuredClone(value);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha1 = (value) => createHash("sha1").update(String(value)).digest("hex");

function sendJson(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Access-Control-Allow-Origin": "*" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  const contentType = String(req.headers["content-type"] || "");
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  try { return JSON.parse(text); } catch { return { __raw: text }; }
}

function paginate(items, url) {
  const page = Math.max(1, Number(url.searchParams.get("page") || 1));
  const perPage = Math.max(1, Math.min(100, Number(url.searchParams.get("per_page") || 20)));
  return items.slice((page - 1) * perPage, page * perPage);
}

/**
 * 测试用 GitCode v5 模拟器。所有数据保存在内存中，不连接真实 GitCode。
 */
export class MockGitCodeServer {
  constructor() {
    this.readToken = "gc_read_secret_token_1234567890";
    this.publishToken = "gc_publish_secret_token_1234567890";
    this.owner = { id: "gc-1", login: "yuchen", name: "Yuchen" };
    this.otherUser = { id: "gc-2", login: "lin_dev", name: "Lin" };
    this.repos = new Map();
    this.issues = new Map();
    this.nextCommentId = 5000;
    this.writeLog = [];
    this.requestLog = [];
    this.failNext = [];
    this.nextCommentBehavior = null;
    this.rejectProgressingState = false;
    this._seed();
  }

  get apiBase() {
    return `http://127.0.0.1:${this.port}/api/v5`;
  }

  _repo(owner, name, id, branch, files, extra = {}) {
    const repo = {
      id,
      full_name: `${owner}/${name}`,
      path: name,
      name,
      namespace: { id: 300 + id, path: owner, name: owner },
      owner: { id: `owner-${id}`, login: owner, name: owner },
      default_branch: branch,
      html_url: `https://gitcode.com/${owner}/${name}`,
      web_url: `https://gitcode.com/${owner}/${name}`,
      private: 0,
      public: 1,
      status: "0",
      branches: [branch],
      tags: [],
      files: { [branch]: files },
      ...extra
    };
    this.repos.set(repo.full_name.toLowerCase(), repo);
    this.repos.set(String(id), repo);
    return repo;
  }

  _seed() {
    this._repo("team", "atlas-api", 101, "main", {
      "README.md": "# Atlas API\n\nAtlas API 提供文件上传与批量导出接口。默认读取超时请查看部署配置。\n",
      "docs/quickstart.md": "# 快速入门\n\n通过 `ATLAS_ACCESS_TOKEN` 配置访问密钥。\n",
      "deploy/nginx.conf": "server {\n  listen 80;\n  client_max_body_size 100m;\n  location /upload {\n    proxy_read_timeout 30s;\n    proxy_send_timeout 30s;\n    proxy_pass http://atlas_backend;\n  }\n}\n",
      "src/export.py": "def export_rows(rows):\n    \"\"\"Stream rows as JSON lines. CSV support is not implemented.\"\"\"\n    for row in rows:\n        yield row\n",
      "src/tasks.py": "def create_task(payload):\n    # The idempotency key check currently happens in application code.\n    return payload\n",
      "tests/test_export.py": "from src.export import export_rows\n\ndef test_export_rows():\n    assert list(export_rows([1])) == [1]\n"
    }, {
      tags: ["v2.4.0", "v2.3.1"],
      branches: ["main", "release/2.4"]
    });
    const api = this.repos.get("101");
    api.files["v2.4.0"] = {
      "README.md": "# Atlas API v2.4.0\n\n2.4.0 版本的上传接口经过 Nginx 网关；请同时核对网关读取超时。\n",
      "deploy/nginx.conf": "server {\n  listen 80;\n  location /upload {\n    # v2.4.0 默认配置\n    proxy_read_timeout 30s;\n    proxy_pass http://atlas_backend;\n  }\n}\n"
    };

    this._repo("team", "atlas-sdk", 102, "main", {
      "README.md": "# Atlas Python SDK\n\n支持超时、重试与 `Retry-After` 响应头的处理。\n",
      "sdk/retry.py": "DEFAULT_RETRY_INTERVAL = 1.0\n\ndef delay_for(response, attempt):\n    # BUG: ignores the Retry-After response header.\n    return DEFAULT_RETRY_INTERVAL\n",
      "sdk/client.py": "class Client:\n    timeout = 30\n",
      "tests/test_retry.py": "from sdk.retry import delay_for\n\ndef test_delay_for():\n    assert delay_for({}, 0) == 1.0\n"
    });

    this._repo("team", "unlisted-lab", 103, "main", {
      "README.md": "# Unlisted Lab\n\n这个仓库未配置，绝不能出现在工作台或模型输入中。\n",
      "secret/private_notes.md": "C 仓库未配置的数据。\n"
    });

    this.addIssue({
      repoFullName: "team/atlas-api", number: 7,
      title: "上传大文件时请求在 30 秒后超时",
      body: "升级到 v2.4.0 后，上传 50 MB 文件时约 30 秒就会收到 504 错误。小文件上传正常。\n\n已把客户端超时调到 120 秒，还是在 30 秒左右失败。相关配置见 `deploy/nginx.conf:38`。",
      author: this.otherUser, assignees: [this.owner], labels: [{ name: "缺陷", color: "#d33" }], issueType: "缺陷",
      comments: [
        { author: this.otherUser, body: "升级到 v2.4.0 后，上传 50 MB 文件约 30 秒就会收到 504。", createdAt: "2026-12-14T02:10:00Z" },
        { author: this.owner, body: "已将问题标记为进行中。", createdAt: "2026-12-14T02:11:00Z", isSystem: true },
        { author: this.otherUser, body: "客户端超时已经改到 120 秒，仍然在 30 秒左右失败。", createdAt: "2026-12-14T02:20:00Z" }
      ],
      createdAt: "2026-12-14T02:00:00Z", updatedAt: "2026-12-14T02:20:00Z"
    });
    this.addIssue({
      repoFullName: "team/atlas-sdk", number: 7,
      title: "Python SDK 重试时未遵循 Retry-After 响应头",
      body: "服务端返回 429 和 Retry-After 后，客户端仍每秒发送一次请求。响应头设置的等待时间为 60 秒。\n\n重试逻辑在 `sdk/retry.py:46`。",
      author: { id: "gc-3", login: "mori", name: "Mori" }, assignees: [this.owner], labels: [{ name: "缺陷", color: "#d33" }], issueType: "缺陷",
      comments: [
        { author: { id: "gc-3", login: "mori", name: "Mori" }, body: "SDK 版本是 1.8.2，服务端响应头里是 `Retry-After: 60`。", createdAt: "2026-12-14T01:30:00Z" },
        { author: this.owner, body: "收到，我先核对重试模块和现有测试。", createdAt: "2026-12-14T01:55:00Z" }
      ],
      createdAt: "2026-12-14T01:00:00Z", updatedAt: "2026-12-14T01:55:00Z"
    });
    this.addIssue({
      repoFullName: "team/atlas-sdk", number: 8,
      title: "为批量导出接口增加 CSV 格式支持",
      body: "当前批量导出只支持 JSON，希望能直接下载 CSV 文件并在 Excel 中查看中文数据。",
      author: { id: "gc-4", login: "ruix", name: "Ruix" }, assignees: [this.owner], labels: [{ name: "需求", color: "#36c" }], issueType: "需求",
      state: "progressing",
      comments: [
        { author: { id: "gc-4", login: "ruix", name: "Ruix" }, body: "请问是否有固定的列顺序要求？", createdAt: "2026-12-13T08:00:00Z" },
        { author: this.owner, body: "目前没有固定列顺序，默认建议按 Issue 模板中的字段顺序。", createdAt: "2026-12-14T03:20:00Z" }
      ],
      createdAt: "2026-12-13T07:40:00Z", updatedAt: "2026-12-14T03:20:00Z"
    });
    this.addIssue({
      repoFullName: "team/atlas-api", number: 9,
      title: "并发请求下偶发重复创建任务",
      body: "相同的任务参数在高并发时偶尔会产生两条记录，并发数在 20 左右时能稳定复现。请核对 `src/tasks.py:101` 与测试。",
      author: { id: "gc-5", login: "mia_zhou", name: "Mia" }, assignees: [this.owner], labels: [{ name: "缺陷" }], issueType: "缺陷",
      state: "progressing",
      comments: [],
      createdAt: "2026-12-13T00:45:00Z", updatedAt: "2026-12-14T00:30:00Z"
    });
    // 我创建但指派给别人：即使出现在 /user/issues 结果里，也必须由后端按指派关系排除。
    this.addIssue({
      repoFullName: "team/atlas-api", number: 99,
      title: "我创建但已分派给同事的条目",
      body: "这条不应进入我的待办。",
      author: this.owner, assignees: [{ id: "gc-9", login: "other_dev", name: "Other Dev" }], issueType: "任务",
      createdAt: "2026-12-12T00:00:00Z", updatedAt: "2026-12-12T00:00:00Z"
    });
    // 未配置仓库 C 的条目：必须被丢弃，不能写入仓库或送给 AI。
    this.addIssue({
      repoFullName: "team/unlisted-lab", number: 7,
      title: "未配置仓库 C 的分派条目",
      body: "C-SECRET-MARKER 不应进入任何存储或模型输入。",
      author: { id: "gc-6", login: "outsider", name: "Outsider" }, assignees: [this.owner],
      createdAt: "2026-12-14T00:00:00Z", updatedAt: "2026-12-14T00:00:00Z"
    });
    this.addIssue({
      repoFullName: "team/atlas-api", number: 6,
      title: "已关闭的旧 Issue",
      body: "关闭后应移出待办。",
      author: this.otherUser, assignees: [this.owner], state: "closed",
      createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z"
    });
  }

  async start() {
    this.server = http.createServer((req, res) => {
      this._handle(req, res).catch((error) => {
        if (!res.headersSent) sendJson(res, 500, { error_code: 500, error_message: `Mock GitCode error: ${error.message}` });
        else res.destroy();
      });
    });
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = this.server.address().port;
    return this;
  }

  async close() {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(resolve));
  }

  repo(fullName) {
    return this.repos.get(String(fullName).toLowerCase());
  }

  issueKey(repoFullName, number) {
    const repo = this.repo(repoFullName);
    return `${repo.id}-${number}`;
  }

  addIssue({ repoFullName, number, title, body = "", author = this.otherUser, assignees = [this.owner], labels = [], issueType = "缺陷", state = "open", visibility = "public", comments = [], createdAt = new Date().toISOString(), updatedAt = new Date().toISOString() }) {
    const repo = this.repo(repoFullName);
    if (!repo) throw new Error(`Unknown mock repo ${repoFullName}`);
    const fullAssignees = assignees.map((item) => typeof item === "string" ? { id: item === "yuchen" ? this.owner.id : item, login: item, name: item } : item);
    const normalizedComments = comments.map((comment) => this._makeComment(comment.author, comment.body, { createdAt: comment.createdAt, isSystem: Boolean(comment.isSystem) }));
    const issue = {
      id: Number(repo.id) * 100000 + Number(number),
      repoId: repo.id,
      number: Number(number),
      title,
      body,
      state,
      user: author,
      assignees: fullAssignees,
      labels,
      issue_type: issueType,
      visibility_reason: visibility,
      html_url: `https://gitcode.com/${repo.full_name}/issues/${number}`,
      created_at: createdAt,
      updated_at: updatedAt,
      comments: normalizedComments
    };
    this.issues.set(`${repo.id}-${number}`, issue);
    return issue;
  }

  _makeComment(author = this.otherUser, body = "", options = {}) {
    return {
      id: this.nextCommentId++,
      body,
      user: author,
      created_at: options.createdAt || new Date().toISOString(),
      updated_at: options.createdAt || new Date().toISOString(),
      ...(options.isSystem ? { is_system: true } : {})
    };
  }

  addComment(repoFullName, number, { author = this.otherUser, body, isSystem = false } = {}) {
    const issue = this.issues.get(this.issueKey(repoFullName, number));
    if (!issue) throw new Error("Mock issue not found");
    const comment = this._makeComment(author, body, { isSystem });
    issue.comments.push(comment);
    issue.updated_at = new Date().toISOString();
    return comment;
  }

  _auth(req) {
    const header = req.headers.authorization || "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return null;
    if (match[1] === this.readToken) return { kind: "read", user: this.owner };
    if (match[1] === this.publishToken) return { kind: "publish", user: this.owner };
    return null;
  }

  _publicRepo(repo) {
    const { files, branches, tags, ...rest } = repo;
    return clone({ ...rest, default_branch: repo.default_branch });
  }

  _publicIssue(issue) {
    const repo = this.repos.get(String(issue.repoId));
    const { repoId, comments, ...rest } = issue;
    return clone({
      ...rest,
      repository: {
        id: repo.id,
        full_name: repo.full_name,
        path: repo.path,
        name: repo.name,
        namespace: repo.namespace,
        owner: repo.owner,
        default_branch: repo.default_branch
      },
      repository_id: repo.id,
      comments: comments.filter((comment) => !comment.is_system).length
    });
  }

  _consumeFailure(context) {
    const index = this.failNext.findIndex((item) => Object.entries(item).every(([key, value]) => key === "status" || key === "message" || key === "once" || String(context[key]) === String(value)));
    if (index === -1) return null;
    const [failure] = this.failNext.splice(index, 1);
    return failure;
  }

  _effectiveFiles(repo, ref) {
    const base = repo.files[repo.default_branch] || {};
    return { ...base, ...(repo.files[ref] || {}) };
  }

  async _handle(req, res) {
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type" });
      res.end();
      return;
    }
    const url = new URL(req.url, `http://127.0.0.1:${this.port}`);
    const base = "/api/v5";
    if (!url.pathname.startsWith(base)) { sendJson(res, 404, { message: "Not Found" }); return; }
    const segments = url.pathname.slice(base.length).split("/").filter(Boolean).map((segment) => {
      try { return decodeURIComponent(segment); } catch { return segment; }
    });
    const method = req.method;
    const auth = this._auth(req);
    this.requestLog.push({ method, path: url.pathname + url.search, hasAuth: Boolean(auth) });
    if (segments[0] === "user" && segments.length === 1 && method === "GET") {
      if (!auth) { sendJson(res, 401, { message: "401 Unauthorized" }); return; }
      sendJson(res, 200, auth.user);
      return;
    }
    if (segments[0] === "user" && segments[1] === "issues" && method === "GET") {
      if (!auth) { sendJson(res, 401, { message: "401 Unauthorized" }); return; }
      const state = url.searchParams.get("state") || "open";
      const filter = url.searchParams.get("filter") || "assigned";
      if (this.rejectProgressingState && state === "progressing") {
        sendJson(res, 400, { error_code: 400, error_code_name: "UN_KNOW", error_message: "Orchestration error: Invalid query parameter: state, enum value required" });
        return;
      }
      let items = [...this.issues.values()].filter((issue) => {
        const repo = this.repos.get(String(issue.repoId));
        if (!repo) return false;
        if (state !== "all" && issue.state !== state) return false;
        if (filter === "assigned") return issue.assignees.some((user) => user.login === auth.user.login);
        if (filter === "created") return issue.user.login === auth.user.login;
        return true;
      });
      items.sort((a, b) => b.number - a.number);
      const page = Number(url.searchParams.get("page") || 1);
      const failure = this._consumeFailure({ kind: "list", state, page, filter });
      if (failure) { sendJson(res, failure.status || 500, { message: failure.message || "Injected list failure" }); return; }
      sendJson(res, 200, paginate(items, url).map((issue) => this._publicIssue(issue)));
      return;
    }
    if (segments[0] === "repos") {
      const owner = segments[1];
      const repoName = segments[2];
      const repo = this.repo(`${owner}/${repoName}`);
      if (!repo) { sendJson(res, 404, { message: "Repository Not Found" }); return; }
      const rest = segments.slice(3);
      if (rest.length === 0 && method === "GET") {
        if (!auth) { sendJson(res, 401, { message: "401 Unauthorized" }); return; }
        sendJson(res, 200, this._publicRepo(repo));
        return;
      }
      if (rest[0] === "branches" && method === "GET") {
        const items = repo.branches.map((name) => ({ name, default_branch: name === repo.default_branch }));
        sendJson(res, 200, paginate(items, url));
        return;
      }
      if (rest[0] === "tags" && method === "GET") {
        sendJson(res, 200, paginate(repo.tags.map((name) => ({ name })), url));
        return;
      }
      if (rest[0] === "contents" && method === "GET") {
        const path = rest.slice(1).join("/");
        const ref = url.searchParams.get("ref") || repo.default_branch;
        const knownRefs = new Set([repo.default_branch, ...repo.branches, ...repo.tags, ...Object.keys(repo.files)]);
        if (!knownRefs.has(ref)) { sendJson(res, 404, { message: "Ref Not Found" }); return; }
        const files = this._effectiveFiles(repo, ref);
        const content = files[path];
        if (content === undefined) { sendJson(res, 404, { message: "File Not Found" }); return; }
        const buffer = Buffer.from(content, "utf8");
        sendJson(res, 200, {
          type: "file", encoding: "base64", size: buffer.length,
          name: path.split("/").at(-1), path, content: buffer.toString("base64"),
          sha: sha1(content), html_url: `${repo.html_url}/blob/${encodeURIComponent(ref)}/${path}`
        });
        return;
      }
      if (rest[0] === "git" && rest[1] === "trees" && method === "GET") {
        const ref = rest.slice(2).join("/");
        const files = this._effectiveFiles(repo, ref);
        const tree = Object.keys(files).sort().map((path) => ({ path, type: "blob", sha: sha1(files[path]), mode: "100644" }));
        const page = Number(url.searchParams.get("page") || 1);
        const perPage = Number(url.searchParams.get("per_page") || 100);
        sendJson(res, 200, { tree: tree.slice((page - 1) * perPage, page * perPage), truncated: false });
        return;
      }
      if (rest[0] === "issues" && rest[1]) {
        const number = Number(rest[1]);
        const issue = this.issues.get(`${repo.id}-${number}`);
        if (!issue) { sendJson(res, 404, { error_code: 404, error_message: "Issue Not Found" }); return; }
        const isComments = rest[2] === "comments";
        if (!isComments && method === "GET") {
          const failure = this._consumeFailure({ kind: "issue", repoId: repo.id, number, page: 1 });
          if (failure) { sendJson(res, failure.status || 500, { message: failure.message || "Injected issue failure" }); return; }
          sendJson(res, 200, this._publicIssue(issue));
          return;
        }
        if (isComments && rest.length === 3 && method === "GET") {
          const page = Number(url.searchParams.get("page") || 1);
          const failure = this._consumeFailure({ kind: "comments", repoId: repo.id, number, page });
          if (failure) { sendJson(res, failure.status || 500, { message: failure.message || "Injected comments failure" }); return; }
          sendJson(res, 200, paginate(issue.comments, url));
          return;
        }
        if (isComments && method === "POST") {
          if (!auth) { sendJson(res, 401, { message: "401 Unauthorized" }); return; }
          if (auth.kind !== "publish") { sendJson(res, 403, { message: "评论令牌权限不足" }); return; }
          const body = await readBody(req);
          const keys = Object.keys(body);
          if (keys.length !== 1 || keys[0] !== "body" || typeof body.body !== "string" || !body.body.trim()) {
            sendJson(res, 400, { message: "评论请求只能包含非空 body 字段" });
            return;
          }
          const behavior = this.nextCommentBehavior;
          this.nextCommentBehavior = null;
          if (behavior && ["http_error", "error_before_create"].includes(behavior.mode)) {
            this.writeLog.push({ repoFullName: repo.full_name, number, body: body.body, contentType: String(req.headers["content-type"]), at: new Date().toISOString(), result: "error", status: behavior.status || 500 });
            sendJson(res, behavior.status || 500, { message: behavior.message || "Injected GitCode write error" });
            return;
          }
          if (behavior?.mode === "delay_before_create") {
            await sleep(behavior.delayMs ?? 800);
          }
          const createdAt = new Date().toISOString();
          const comment = this._makeComment(this.owner, body.body, { createdAt });
          issue.comments.push(comment);
          issue.updated_at = createdAt;
          const logEntry = { repoFullName: repo.full_name, number, body: body.body, contentType: String(req.headers["content-type"]), at: createdAt, result: "created", commentId: comment.id };
          this.writeLog.push(logEntry);
          if (behavior?.mode === "create_then_delay") {
            await sleep(behavior.delayMs ?? 1000);
            sendJson(res, 200, clone(comment));
            return;
          }
          if (behavior?.mode === "create_then_error") {
            sendJson(res, behavior.status || 500, { message: behavior.message || "Injected error after create" });
            return;
          }
          sendJson(res, 200, clone(comment));
          return;
        }
      }
    }
    sendJson(res, 404, { message: "Not Found" });
  }
}
