import { createHash } from "node:crypto";
import { AppError, GitHubApiError } from "./errors.mjs";
import {
  decodeBase64Utf8,
  encodePath,
  isAbortError,
  isRetryableStatus,
  parseRetryAfter,
  readResponseBody,
  responseMessage,
  sleep
} from "./http.mjs";

export function gitBlobSha(textOrBuffer) {
  const buffer = Buffer.isBuffer(textOrBuffer) ? textOrBuffer : Buffer.from(String(textOrBuffer), "utf8");
  return createHash("sha1").update(`blob ${buffer.length}\0`).update(buffer).digest("hex");
}

export function serializeJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

function branchPath(branch) {
  return String(branch).split("/").map(encodeURIComponent).join("/");
}

/**
 * GitHub 数据分支客户端。每次写入都基于最新 ref 构造提交并以 force=false 更新，
 * 冲突时重新读取最新状态并重放 mutator，从而避免覆盖其他任务的写入。
 */
export class GitHubDataClient {
  constructor(options = {}) {
    if (!options.token) throw new AppError("缺少 GitHub 写仓库令牌", { code: "missing_github_token" });
    if (!options.owner || !options.repo) throw new AppError("缺少 GitHub 仓库坐标", { code: "missing_github_repo" });
    this.token = options.token;
    this.owner = options.owner;
    this.repo = options.repo;
    this.branch = options.branch || "data";
    this.apiUrl = String(options.apiUrl || "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxAttempts = positiveInt(options.maxAttempts, 8);
    this.retryDelayMs = positiveInt(options.retryDelayMs, 80);
    this.timeoutMs = positiveInt(options.timeoutMs, 30_000);
    this.sleep = options.sleep ?? sleep;
    this.blobCache = new Map();
    this.defaultBranchCache = null;
  }

  async api(method, path, options = {}) {
    const httpMethod = String(method).toUpperCase();
    const url = path.startsWith("http") ? path : `${this.apiUrl}${path}`;
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "X-GitHub-Api-Version": "2022-11-28"
    };
    let body;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    let response;
    try {
      response = await this.fetchImpl(url, {
        method: httpMethod,
        headers,
        body,
        signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs)
      });
    } catch (cause) {
      throw new GitHubApiError(
        isAbortError(cause) ? "GitHub 请求超时" : "无法连接 GitHub API",
        { code: "github_network_error", ambiguous: httpMethod !== "GET" }
      );
    }
    const { data, text } = await readResponseBody(response);
    if (response.ok) return data;
    const message = responseMessage(data, text, `GitHub 返回 HTTP ${response.status}`);
    throw new GitHubApiError(message.slice(0, 500), {
      status: response.status,
      code: response.status === 401 ? "github_unauthorized" : response.status === 403 ? "github_forbidden" : "github_http_error",
      retryAfterMs: parseRetryAfter(response.headers.get("retry-after"))
    });
  }

  async getRepo() {
    return this.api("GET", `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`);
  }

  async getRef(branch = this.branch) {
    try {
      const ref = await this.api("GET", `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/git/ref/heads/${branchPath(branch)}`);
      if (!ref || !ref.object?.sha) throw new GitHubApiError("GitHub 分支引用格式不正确");
      return ref.object.sha;
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) return null;
      throw error;
    }
  }

  async getDefaultBranch() {
    if (this.defaultBranchCache) return this.defaultBranchCache;
    const info = await this.getRepo();
    if (!info?.default_branch) throw new GitHubApiError("无法读取 GitHub 默认分支");
    this.defaultBranchCache = info.default_branch;
    return this.defaultBranchCache;
  }

  async ensureDataBranch() {
    let sha = await this.getRef(this.branch);
    if (sha) return sha;
    const defaultBranch = await this.getDefaultBranch();
    const baseSha = await this.getRef(defaultBranch);
    if (!baseSha) throw new GitHubApiError(`GitHub 默认分支 ${defaultBranch} 不存在`);
    try {
      await this.api("POST", `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/git/refs`, {
        body: { ref: `refs/heads/${this.branch}`, sha: baseSha }
      });
    } catch (error) {
      // 另一个工作流可能同时创建了数据分支。
      if (!(error instanceof GitHubApiError && [409, 422].includes(error.status))) throw error;
    }
    sha = await this.getRef(this.branch);
    if (!sha) throw new GitHubApiError("无法创建 GitHub 数据分支");
    return sha;
  }

  async getBlobText(sha) {
    if (this.blobCache.has(sha)) return this.blobCache.get(sha);
    const raw = await this.api("GET", `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/git/blobs/${encodeURIComponent(sha)}`);
    if (!raw || typeof raw.content !== "string") throw new GitHubApiError("GitHub blob 内容缺失");
    const text = String(raw.encoding ?? "base64").toLowerCase() === "base64" ? decodeBase64Utf8(raw.content) : raw.content;
    if (this.blobCache.size > 1000) this.blobCache.clear();
    this.blobCache.set(sha, text);
    return text;
  }

  makeTransaction(headSha, baseTreeSha, treeMap) {
    const self = this;
    const pending = new Map();
    const readText = async (path) => {
      const clean = normalizeDataPath(path);
      if (pending.has(clean)) {
        const write = pending.get(clean);
        return write === null ? null : write.text;
      }
      const sha = treeMap.get(clean);
      if (!sha) return null;
      return self.getBlobText(sha);
    };
    return {
      headSha,
      baseTreeSha,
      exists(path) {
        const clean = normalizeDataPath(path);
        if (pending.has(clean)) return pending.get(clean) !== null;
        return treeMap.has(clean);
      },
      listPaths(prefix = "") {
        const set = new Set();
        for (const path of treeMap.keys()) if (path.startsWith(prefix)) set.add(path);
        for (const [path, value] of pending) {
          if (!path.startsWith(prefix)) continue;
          if (value === null) set.delete(path);
          else set.add(path);
        }
        return [...set].sort();
      },
      readText,
      async readJson(path) {
        const text = await readText(path);
        if (text === null) return null;
        try {
          return JSON.parse(text);
        } catch (cause) {
          throw new AppError(`仓库数据文件不是有效 JSON：${path}`, { code: "corrupt_data_file", cause });
        }
      },
      writeText(path, text) {
        pending.set(normalizeDataPath(path), { text: String(text), bytes: Buffer.from(String(text), "utf8") });
      },
      writeJson(path, value) {
        this.writeText(path, serializeJson(value));
      },
      delete(path) {
        pending.set(normalizeDataPath(path), null);
      },
      _pending: pending
    };
  }

  /**
   * 原子地提交一组数据文件。mutator 可以读取、写入或删除 tx 中的路径。
   * 遇 ref 非快进冲突会重新执行 mutator，所以不要在 mutator 内调用外部写接口。
   */
  async mutate(mutator, options = {}) {
    const message = String(options.message || "chore(data): update board data").slice(0, 240);
    let lastConflict;
    for (let attempt = 0; attempt < this.maxAttempts; attempt += 1) {
      const headSha = await this.ensureDataBranch();
      const commit = await this.api("GET", `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/git/commits/${headSha}`);
      if (!commit?.tree?.sha) throw new GitHubApiError("GitHub 提交信息不完整");
      const tree = await this.api(
        "GET",
        `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/git/trees/${commit.tree.sha}?recursive=1`
      );
      if (tree?.truncated) throw new GitHubApiError("GitHub 数据树过大，无法安全执行原子写入", { code: "github_tree_truncated" });
      const treeMap = new Map();
      for (const entry of tree?.tree ?? []) {
        if (entry.type === "blob") treeMap.set(entry.path, entry.sha);
      }
      const tx = this.makeTransaction(headSha, commit.tree.sha, treeMap);
      const value = await mutator(tx);

      const entries = [];
      const blobCreations = [];
      for (const [path, change] of tx._pending) {
        const oldSha = treeMap.get(path);
        if (change === null) {
          if (oldSha) entries.push({ path, mode: "100644", type: "blob", sha: null });
          continue;
        }
        const newSha = gitBlobSha(change.bytes);
        if (oldSha === newSha) continue;
        entries.push({ path, mode: "100644", type: "blob", sha: newSha });
        blobCreations.push({ path, content: change.bytes.toString("base64"), expectedSha: newSha });
      }
      if (!entries.length) {
        return value;
      }

      const repoBase = `/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}`;
      for (const blob of blobCreations) {
        const created = await this.api("POST", `${repoBase}/git/blobs`, {
          body: { content: blob.content, encoding: "base64" }
        });
        if (!created?.sha) throw new GitHubApiError("GitHub 未返回 blob SHA");
        // 使用服务端返回的 SHA 生成 tree 项。
        for (const entry of entries) {
          if (entry.path === blob.path && entry.sha === blob.expectedSha) entry.sha = created.sha;
        }
      }
      const newTree = await this.api("POST", `${repoBase}/git/trees`, {
        body: { base_tree: commit.tree.sha, tree: entries }
      });
      if (!newTree?.sha) throw new GitHubApiError("GitHub 未返回 tree SHA");
      const newCommit = await this.api("POST", `${repoBase}/git/commits`, {
        body: { message, tree: newTree.sha, parents: [headSha] }
      });
      if (!newCommit?.sha) throw new GitHubApiError("GitHub 未返回 commit SHA");
      try {
        await this.api("PATCH", `${repoBase}/git/refs/heads/${branchPath(this.branch)}`, {
          body: { sha: newCommit.sha, force: false }
        });
      } catch (error) {
        if (error instanceof GitHubApiError && (error.status === 409 || error.status === 422)) {
          lastConflict = error;
          await this.sleep(Math.min(3000, this.retryDelayMs * (attempt + 1)));
          continue;
        }
        throw error;
      }
      return value;
    }
    throw new AppError("并发写入过于频繁，无法安全提交数据；本次操作未完成", {
      code: "github_ref_conflict",
      cause: lastConflict
    });
  }
}

export function normalizeDataPath(path) {
  const clean = String(path ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new AppError("无效的数据文件路径", { code: "invalid_data_path" });
  }
  return clean;
}
