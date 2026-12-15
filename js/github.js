import { EXPECTED_WORKFLOWS } from "./config.js";

export class GitHubRequestError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "GitHubRequestError";
    this.status = options.status ?? 0;
    this.code = options.code ?? "github_request_failed";
    this.rateLimited = Boolean(options.rateLimited);
    this.resetAt = options.resetAt ?? null;
  }
}

function encodePath(path) {
  return String(path ?? "").split("/").filter(Boolean).map(encodeURIComponent).join("/");
}

function decodeBase64Utf8(content) {
  const binary = atob(String(content ?? "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

function rateLimitedFrom(response, data) {
  const remaining = response.headers.get("x-ratelimit-remaining");
  const message = String(data?.message ?? "");
  return response.status === 429 || (response.status === 403 && (remaining === "0" || /rate limit/i.test(message)));
}

export class GitHubClient {
  constructor({ owner, repo, token = "", apiBase = "https://api.github.com", dataBranch = "data", defaultBranch = null }) {
    this.owner = owner;
    this.repo = repo;
    this.token = token || "";
    this.apiBase = String(apiBase).replace(/\/+$/, "");
    this.dataBranch = dataBranch;
    this.defaultBranch = defaultBranch;
  }

  repoPath(suffix = "") {
    return `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}${suffix}`;
  }

  headers() {
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28"
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  async request(method, path, options = {}) {
    const url = /^https?:\/\//i.test(path) ? path : `${this.apiBase}${path}`;
    const headers = this.headers();
    let body;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer"
      });
    } catch {
      throw new GitHubRequestError("无法连接 GitHub API，请检查网络后重试。", { code: "network_error" });
    }
    let data = null;
    const text = await response.text();
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (response.ok) return { data, headers: response.headers, status: response.status };
    if (response.status === 404 && options.allow404) return { data: null, headers: response.headers, status: 404 };
    const limited = rateLimitedFrom(response, data);
    const reset = response.headers.get("x-ratelimit-reset");
    const resetAt = reset ? new Date(Number(reset) * 1000) : null;
    let message = "GitHub API 请求失败";
    if (limited) message = resetAt ? `GitHub API 速率限制，将在 ${resetAt.toLocaleTimeString("zh-CN", { hour12: false })} 重置` : "GitHub API 速率限制，请稍后重试";
    else if (response.status === 401) message = "GitHub 令牌无效或已过期";
    else if (response.status === 403) message = "GitHub 拒绝访问：令牌缺少所需权限，或仓库访问受限";
    else if (response.status === 404) message = "GitHub 上找不到目标仓库、分支或文件";
    else if (response.status === 422) message = "GitHub 拒绝了提交内容（可能是输入不符合要求）";
    else if (response.status >= 500) message = "GitHub 服务暂时不可用，请稍后重试";
    throw new GitHubRequestError(message, {
      status: response.status,
      code: response.status === 401 ? "unauthorized" : limited ? "rate_limited" : "github_http_error",
      rateLimited: limited,
      resetAt
    });
  }

  async getUser() {
    const { data } = await this.request("GET", "/user");
    if (!data?.login || !data?.id) throw new GitHubRequestError("GitHub 没有返回有效的用户信息");
    return { id: String(data.id), login: String(data.login), name: String(data.name ?? data.login) };
  }

  async getRepo() {
    const { data } = await this.request("GET", this.repoPath());
    if (!data?.default_branch) throw new GitHubRequestError("GitHub 仓库信息不完整");
    if (!this.defaultBranch) this.defaultBranch = data.default_branch;
    return data;
  }

  async getWorkflows() {
    const { data } = await this.request("GET", this.repoPath("/actions/workflows?per_page=100"));
    return Array.isArray(data?.workflows) ? data.workflows : [];
  }

  async readContent(ref, path) {
    const suffix = path ? `/contents/${encodePath(path)}` : "/contents";
    const { data } = await this.request("GET", `${this.repoPath(suffix)}?ref=${encodeURIComponent(ref)}`, { allow404: true });
    return data;
  }

  async readBlobText(sha) {
    const { data } = await this.request("GET", this.repoPath(`/git/blobs/${encodeURIComponent(sha)}`));
    if (!data || typeof data.content !== "string") throw new GitHubRequestError("GitHub blob 内容缺失");
    return String(data.encoding ?? "base64").toLowerCase() === "base64" ? decodeBase64Utf8(data.content) : data.content;
  }

  async readDataFile(path) {
    const content = await this.readContent(this.dataBranch, path);
    if (content === null) return null;
    if (Array.isArray(content) || content.type === "dir") throw new GitHubRequestError("期望读取数据文件，却读到了目录", { code: "bad_data_file" });
    let text;
    if (typeof content.content === "string" && content.content.length > 0) {
      text = String(content.encoding ?? "base64").toLowerCase() === "base64" ? decodeBase64Utf8(content.content) : content.content;
    } else if (content.sha) {
      text = await this.readBlobText(content.sha);
    } else {
      return null;
    }
    try {
      return { value: JSON.parse(text), sha: content.sha ?? null, path: content.path ?? path };
    } catch {
      throw new GitHubRequestError(`数据文件不是有效 JSON：${path}`, { code: "invalid_json" });
    }
  }

  async dispatchWorkflow(workflowFile, inputs) {
    if (!this.defaultBranch) await this.getRepo();
    const normalized = {};
    for (const [key, value] of Object.entries(inputs)) normalized[key] = String(value ?? "");
    await this.request("POST", this.repoPath(`/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`), {
      body: { ref: this.defaultBranch, inputs: normalized }
    });
  }

  async listWorkflowRuns(workflowFile) {
    const { data } = await this.request(
      "GET",
      this.repoPath(`/actions/workflows/${encodeURIComponent(workflowFile)}/runs?event=workflow_dispatch&branch=${encodeURIComponent(this.defaultBranch || "main")}&per_page=50`)
    );
    return Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
  }

  async getWorkflowRun(runId) {
    const { data } = await this.request("GET", this.repoPath(`/actions/runs/${encodeURIComponent(runId)}`));
    return data;
  }

  async rerunWorkflow(runId) {
    await this.request("POST", this.repoPath(`/actions/runs/${encodeURIComponent(runId)}/rerun`), { body: {} });
  }

  runUrl(runId) {
    return `https://github.com/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/actions/runs/${encodeURIComponent(runId)}`;
  }
}

export async function validateGitHubConnection({ board, token }) {
  const clean = String(token ?? "").trim();
  if (!clean) throw new GitHubRequestError("请输入 GitHub 令牌", { code: "empty_token" });
  if (/[\s\u0000-\u001f]/.test(clean)) throw new GitHubRequestError("GitHub 令牌格式不正确", { code: "bad_token" });
  const client = new GitHubClient({ ...board, token: clean });
  let user;
  try {
    user = await client.getUser();
  } catch (error) {
    if (error.status === 401) {
      throw new GitHubRequestError("GitHub 令牌无效或已过期，请重新创建或检查后重试。", { code: "invalid_token", status: 401 });
    }
    throw error;
  }
  let repo;
  try {
    repo = await client.getRepo();
  } catch (error) {
    if (error.status === 404 || (error.status === 403 && !error.rateLimited)) {
      throw new GitHubRequestError("找不到看板仓库，或令牌没有被授权访问该仓库。请确认已选择看板仓库并具备 Contents 读取权限。", { code: "repo_not_accessible", status: error.status });
    }
    throw error;
  }
  if (repo.private) {
    // 私有看板仓库可以连接，但公开数据分支将无法匿名读取；界面会给出提示。
  }
  try {
    await client.request("GET", client.repoPath(`/contents?ref=${encodeURIComponent(repo.default_branch)}`), { allow404: true });
  } catch (error) {
    if (error.status === 403) throw new GitHubRequestError("令牌缺少看板仓库的 Contents 读取权限。", { code: "missing_contents", status: 403 });
    throw error;
  }
  let workflows;
  try {
    workflows = await client.getWorkflows();
  } catch (error) {
    if (error.status === 403 || error.status === 404) {
      throw new GitHubRequestError("令牌缺少 Actions 读写权限，无法查看或触发工作流。", { code: "missing_actions", status: error.status });
    }
    throw error;
  }
  const paths = new Set(workflows.map((item) => String(item.path ?? "").replace(/^\/+/, "")));
  const missing = EXPECTED_WORKFLOWS.filter((path) => !paths.has(path));
  if (missing.length) {
    throw new GitHubRequestError(`默认分支缺少看板工作流：${missing.map((path) => path.split("/").pop()).join("、")}。请先把完整代码推送到看板仓库。`, { code: "missing_workflows" });
  }
  return { client, user, repo, workflows };
}
