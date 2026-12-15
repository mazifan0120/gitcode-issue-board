import http from "node:http";
import { createHash } from "node:crypto";

const sha1 = (input) => createHash("sha1").update(input).digest("hex");
const clone = (value) => structuredClone(value);

function gitBlobSha(buffer) {
  return createHash("sha1").update(`blob ${buffer.length}\0`).update(buffer).digest("hex");
}

function json(res, status, body, extra = {}) {
  const text = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "ETag, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After",
    ...extra
  });
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 12 * 1024 * 1024) throw new Error("request body too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  try { return JSON.parse(text); } catch { return { __raw: text }; }
}

/**
 * 测试用 GitHub REST 模拟器：实现 Git Data、Contents、Actions 与连接校验所需的接口。
 * 它只用于本地测试，不参与生产页面。
 */
export class MockGitHubServer {
  constructor(options = {}) {
    this.owner = options.owner || "octo-org";
    this.repo = options.repo || "gitcode-board";
    this.defaultBranch = "main";
    this.tokens = new Map(Object.entries(options.tokens || {
      "gho_owner_secret_1234567890": { id: 9001, login: "board-owner", name: "Board Owner", actions: true, contents: true },
      "gho_other_secret_1234567890": { id: 9003, login: "other-user", name: "Other User", actions: true, contents: true },
      "gho_readonly_secret_1234567890": { id: 9002, login: "readonly-user", name: "Readonly User", actions: false, contents: true },
      "ghs_actions_secret_1234567890": { id: 1, login: "github-actions[bot]", name: "GitHub Actions", actions: true, contents: true }
    }));
    this.actionsToken = options.actionsToken || "ghs_actions_secret_1234567890";
    this.refs = new Map();
    this.commits = new Map();
    this.trees = new Map();
    this.blobs = new Map();
    this.runs = new Map();
    this.runInputs = new Map();
    this.dispatchLog = [];
    this.nextRunId = 1000;
    this.nextWorkflowId = 10;
    this.autoRun = options.autoRun !== false;
    this.heldRuns = [];
    this.onDispatch = null;
    this.workflowDefs = [
      { name: "保存仓库设置", file: "configure.yml" },
      { name: "同步 Issue 与 AI 分析", file: "sync.yml" },
      { name: "生成回复草稿", file: "generate.yml" },
      { name: "发布最终回复", file: "publish.yml" },
      { name: "部署 GitHub Pages", file: "pages.yml" }
    ];
    this._seedRepository();
  }

  get apiBase() {
    return `http://127.0.0.1:${this.port}`;
  }

  _seedRepository() {
    const files = new Map();
    const addFile = (path, content) => {
      const buffer = Buffer.from(content, "utf8");
      const sha = gitBlobSha(buffer);
      this.blobs.set(sha, buffer);
      files.set(path, sha);
    };
    addFile("README.md", "# Mock GitCode Issue Board\n\n用于自动化测试的看板仓库。\n");
    for (const workflow of this.workflowDefs) {
      addFile(`.github/workflows/${workflow.file}`, `name: ${workflow.name}\non: workflow_dispatch\njobs: {}\n`);
    }
    const treeSha = this._saveTree(files);
    const commitSha = this._saveCommit(treeSha, [], "Initial mock repository");
    this.refs.set(this.defaultBranch, commitSha);
  }

  _saveTree(flat) {
    const serialized = JSON.stringify([...flat.entries()].sort(([a], [b]) => a.localeCompare(b)));
    const sha = sha1(`tree:${serialized}`);
    this.trees.set(sha, new Map(flat));
    return sha;
  }

  _saveCommit(treeSha, parents, message) {
    const sha = sha1(`commit:${treeSha}:${parents.join(",")}:${message}:${Date.now()}:${Math.random()}`);
    this.commits.set(sha, { sha, treeSha, parents, message });
    return sha;
  }

  _flatAt(ref) {
    const sha = this.refs.get(ref) || (this.commits.has(ref) ? ref : null);
    if (!sha) return null;
    const commit = this.commits.get(sha);
    if (!commit) return null;
    return this.trees.get(commit.treeSha) || null;
  }

  _auth(req) {
    const header = req.headers.authorization;
    if (!header) return null;
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return null;
    return this.tokens.get(match[1]) || null;
  }

  async start() {
    this.server = http.createServer((req, res) => {
      this._handle(req, res).catch((error) => {
        if (!res.headersSent) json(res, 500, { message: `Mock GitHub error: ${error.message}` });
        else res.destroy();
      });
    });
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = this.server.address().port;
    return this;
  }

  async close() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
  }

  updateRun(id, patch) {
    const current = this.runs.get(String(id));
    if (!current) return null;
    Object.assign(current, patch, { updated_at: new Date().toISOString() });
    return current;
  }

  publicRun(run) {
    const { rawInputs, rawFile, ...publicFields } = run;
    return clone(publicFields);
  }

  async _handle(req, res) {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, X-GitHub-Api-Version, If-None-Match",
        "Access-Control-Max-Age": "600"
      });
      res.end();
      return;
    }
    const url = new URL(req.url, this.apiBase);
    const segments = url.pathname.split("/").filter(Boolean).map((segment) => {
      try { return decodeURIComponent(segment); } catch { return segment; }
    });
    const method = req.method;
    const user = this._auth(req);
    const body = ["POST", "PATCH", "PUT"].includes(method) ? await readBody(req) : {};
    if (segments.length === 1 && segments[0] === "user" && method === "GET") {
      if (!user) { json(res, 401, { message: "Bad credentials" }); return; }
      json(res, 200, { id: user.id, login: user.login, name: user.name });
      return;
    }
    const repoBase = ["repos", this.owner, this.repo];
    const onRepo = segments[0] === "repos" && segments[1] === this.owner && segments[2] === this.repo;
    if (!onRepo) {
      json(res, 404, { message: "Not Found" });
      return;
    }
    const rest = segments.slice(3);

    if (rest.length === 0 && method === "GET") {
      json(res, 200, {
        id: 42,
        name: this.repo,
        full_name: `${this.owner}/${this.repo}`,
        default_branch: this.defaultBranch,
        private: false,
        visibility: "public",
        permissions: { admin: true, push: true, pull: true, maintain: true, triage: true },
        html_url: `https://github.com/${this.owner}/${this.repo}`
      });
      return;
    }

    if (rest[0] === "contents" && method === "GET") {
      const ref = url.searchParams.get("ref") || this.defaultBranch;
      const flat = this._flatAt(ref);
      if (!flat) {
        json(res, 404, { message: `No commit found for the ref ${ref}` });
        return;
      }
      const path = rest.slice(1).join("/");
      if (!path) {
        const entries = new Map();
        for (const [filePath, sha] of flat) {
          const top = filePath.split("/")[0];
          const isDir = filePath.includes("/");
          if (!entries.has(top)) entries.set(top, { name: top, path: top, type: isDir ? "dir" : "file", sha });
        }
        json(res, 200, [...entries.values()]);
        return;
      }
      const blobSha = flat.get(path);
      if (!blobSha) {
        json(res, 404, { message: "Not Found" });
        return;
      }
      const buffer = this.blobs.get(blobSha) || Buffer.alloc(0);
      json(res, 200, {
        type: "file",
        encoding: "base64",
        size: buffer.length,
        name: path.split("/").at(-1),
        path,
        content: buffer.toString("base64"),
        sha: blobSha,
        html_url: `https://github.com/${this.owner}/${this.repo}/blob/${ref}/${path}`
      });
      return;
    }

    if (rest[0] === "git") {
      await this._handleGit(req, res, rest, user, body, url);
      return;
    }
    if (rest[0] === "actions") {
      await this._handleActions(req, res, rest, user, body, url);
      return;
    }
    json(res, 404, { message: "Not Found" });
  }

  async _handleGit(req, res, rest, user, body, url) {
    const method = req.method;
    if (!user || !user.contents) {
      json(res, 403, { message: "Resource not accessible by integration" });
      return;
    }
    if (rest[1] === "blobs" && method === "GET") {
      const sha = rest[2];
      if (!this.blobs.has(sha)) { json(res, 404, { message: "Not Found" }); return; }
      json(res, 200, { sha, size: this.blobs.get(sha).length, encoding: "base64", content: this.blobs.get(sha).toString("base64") });
      return;
    }
    if (rest[1] === "blobs" && method === "POST") {
      const buffer = body.encoding === "base64" ? Buffer.from(body.content || "", "base64") : Buffer.from(String(body.content || ""), "utf8");
      const sha = gitBlobSha(buffer);
      this.blobs.set(sha, buffer);
      json(res, 201, { sha, url: `${this.apiBase}/repos/${this.owner}/${this.repo}/git/blobs/${sha}` });
      return;
    }
    if (rest[1] === "trees" && method === "GET") {
      const sha = rest[2];
      const flat = this.trees.get(sha);
      if (!flat) { json(res, 404, { message: "Not Found" }); return; }
      const tree = [...flat.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, blobSha]) => ({ path, mode: "100644", type: "blob", sha: blobSha }));
      json(res, 200, { sha, tree, truncated: false });
      return;
    }
    if (rest[1] === "trees" && method === "POST") {
      const base = body.base_tree ? this.trees.get(body.base_tree) : new Map();
      if (!base) { json(res, 404, { message: "base tree not found" }); return; }
      const flat = new Map(base);
      for (const entry of body.tree || []) {
        if (entry.sha === null) flat.delete(entry.path);
        else flat.set(entry.path, entry.sha);
      }
      const sha = this._saveTree(flat);
      json(res, 201, { sha, tree: [...flat.entries()].map(([path, blobSha]) => ({ path, mode: "100644", type: "blob", sha: blobSha })), truncated: false });
      return;
    }
    if (rest[1] === "commits" && method === "GET") {
      const commit = this.commits.get(rest[2]);
      if (!commit) { json(res, 404, { message: "Not Found" }); return; }
      json(res, 200, { sha: commit.sha, message: commit.message, tree: { sha: commit.treeSha }, parents: commit.parents.map((sha) => ({ sha })) });
      return;
    }
    if (rest[1] === "commits" && method === "POST") {
      if (!body.tree || !this.trees.has(body.tree)) { json(res, 422, { message: "tree is invalid" }); return; }
      const parents = body.parents || [];
      if (!parents.every((sha) => this.commits.has(sha))) { json(res, 422, { message: "parent commit is invalid" }); return; }
      const sha = this._saveCommit(body.tree, parents, body.message || "mock commit");
      json(res, 201, { sha, message: body.message, tree: { sha: body.tree }, parents: parents.map((p) => ({ sha: p })) });
      return;
    }
    if (rest[1] === "ref" && rest[2] === "heads" && method === "GET") {
      const branch = rest.slice(3).join("/");
      const sha = this.refs.get(branch);
      if (!sha) { json(res, 404, { message: "Not Found" }); return; }
      json(res, 200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
      return;
    }
    if (rest[1] === "refs" && method === "POST") {
      const ref = String(body.ref || "");
      if (!ref.startsWith("refs/heads/")) { json(res, 422, { message: "ref must start with refs/heads/" }); return; }
      const branch = ref.slice("refs/heads/".length);
      if (this.refs.has(branch)) { json(res, 422, { message: "Reference already exists" }); return; }
      if (!this.commits.has(body.sha)) { json(res, 422, { message: "Object does not exist" }); return; }
      this.refs.set(branch, body.sha);
      json(res, 201, { ref, object: { sha: body.sha, type: "commit" } });
      return;
    }
    if (rest[1] === "refs" && rest[2] === "heads" && method === "PATCH") {
      const branch = rest.slice(3).join("/");
      const current = this.refs.get(branch);
      if (!current) { json(res, 404, { message: "Not Found" }); return; }
      if (!this.commits.has(body.sha)) { json(res, 422, { message: "Object does not exist" }); return; }
      const nextCommit = this.commits.get(body.sha);
      if (!body.force && body.sha !== current && !nextCommit.parents.includes(current)) {
        json(res, 422, { message: "Update is not a fast forward" });
        return;
      }
      this.refs.set(branch, body.sha);
      json(res, 200, { ref: `refs/heads/${branch}`, object: { sha: body.sha, type: "commit" } });
      return;
    }
    json(res, 404, { message: "Not Found" });
  }

  async _handleActions(req, res, rest, user, body, url) {
    const method = req.method;
    if (!user) { json(res, 401, { message: "Requires authentication" }); return; }
    if (rest[1] === "workflows" && rest.length === 2 && method === "GET") {
      if (!user.actions) { json(res, 403, { message: "Resource not accessible by personal access token" }); return; }
      json(res, 200, {
        total_count: this.workflowDefs.length,
        workflows: this.workflowDefs.map((item, index) => ({ id: index + 1, name: item.name, path: `.github/workflows/${item.file}`, state: "active" }))
      });
      return;
    }
    if (rest[1] === "workflows" && rest[3] === "dispatches" && method === "POST") {
      if (!user.actions) { json(res, 403, { message: "Resource not accessible by personal access token" }); return; }
      const file = rest[2];
      const workflow = this.workflowDefs.find((item) => item.file === file || `.github/workflows/${item.file}` === file);
      const ref = body.ref || this.defaultBranch;
      if (!workflow) { json(res, 404, { message: "Workflow not found" }); return; }
      if (!this.refs.has(ref)) { json(res, 422, { message: "No ref found for dispatch" }); return; }
      const inputs = body.inputs && typeof body.inputs === "object" ? body.inputs : {};
      const id = ++this.nextRunId;
      const now = new Date().toISOString();
      const displayTitle = `gitcode-board:${inputs.request_id || `${workflow.file}:${id}`}`;
      const run = {
        id,
        name: workflow.name,
        display_title: displayTitle,
        event: "workflow_dispatch",
        status: "queued",
        conclusion: null,
        head_branch: ref,
        head_repository: { full_name: `${this.owner}/${this.repo}` },
        path: `.github/workflows/${workflow.file}`,
        actor: { id: user.id, login: user.login },
        triggering_actor: { id: user.id, login: user.login },
        run_attempt: 1,
        created_at: now,
        updated_at: now,
        html_url: `https://github.com/${this.owner}/${this.repo}/actions/runs/${id}`,
        rawInputs: clone(inputs),
        rawFile: workflow.file
      };
      this.runs.set(String(id), run);
      this.runInputs.set(String(id), clone(inputs));
      this.dispatchLog.push({ file: workflow.file, inputs: clone(inputs), actorId: user.id, runId: id, at: now });
      json(res, 204, undefined);
      this._launch(run);
      return;
    }
    if (rest[1] === "workflows" && rest[3] === "runs" && method === "GET") {
      if (!user.actions) { json(res, 403, { message: "Resource not accessible by personal access token" }); return; }
      const file = rest[2];
      const workflow = this.workflowDefs.find((item) => item.file === file || `.github/workflows/${item.file}` === file);
      const event = url.searchParams.get("event");
      const branch = url.searchParams.get("branch");
      const all = [...this.runs.values()]
        .filter((run) => (!workflow || run.rawFile === workflow.file) && (!event || run.event === event) && (!branch || run.head_branch === branch))
        .sort((a, b) => b.id - a.id)
        .map((run) => this.publicRun(run));
      json(res, 200, { total_count: all.length, workflow_runs: all });
      return;
    }
    if (rest[1] === "runs" && rest.length === 3 && method === "GET") {
      const run = this.runs.get(rest[2]);
      if (!run) { json(res, 404, { message: "Not Found" }); return; }
      json(res, 200, this.publicRun(run));
      return;
    }
    if (rest[1] === "runs" && rest[3] === "rerun" && method === "POST") {
      const run = this.runs.get(rest[2]);
      if (!run) { json(res, 404, { message: "Not Found" }); return; }
      if (!user.actions) { json(res, 403, { message: "Resource not accessible by personal access token" }); return; }
      run.status = "queued";
      run.conclusion = null;
      run.run_attempt = Number(run.run_attempt || 1) + 1;
      run.updated_at = new Date().toISOString();
      json(res, 201, {});
      this._launch(run);
      return;
    }
    json(res, 404, { message: "Not Found" });
  }

  _launch(run) {
    if (!this.autoRun) {
      this.heldRuns.push(run);
      return;
    }
    setTimeout(() => {
      Promise.resolve(this.onDispatch?.(run)).catch(() => {});
    }, 5);
  }

  releaseHeldRuns() {
    const runs = this.heldRuns.splice(0);
    for (const run of runs) {
      Promise.resolve(this.onDispatch?.(run)).catch(() => {});
    }
  }
}
