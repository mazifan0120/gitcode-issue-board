import { GitCodeApiError, AppError } from "./errors.mjs";
import {
  decodeBase64Utf8,
  encodePath,
  isAbortError,
  isRetryableStatus,
  joinUrl,
  parseRetryAfter,
  readResponseBody,
  responseMessage,
  sleep
} from "./http.mjs";

export const GITCODE_API_DEFAULT = "https://api.gitcode.com/api/v5";

function positiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

export class GitCodeClient {
  constructor(options = {}) {
    this.token = options.token || "";
    this.baseUrl = String(options.baseUrl || GITCODE_API_DEFAULT).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxRetries = positiveInt(options.maxRetries, 3);
    this.retryBaseMs = positiveInt(options.retryBaseMs, 700);
    this.timeoutMs = positiveInt(options.timeoutMs, 30_000);
    this.sleep = options.sleep ?? sleep;
  }

  async request(method, path, options = {}) {
    const httpMethod = String(method).toUpperCase();
    const query = options.query ? new URLSearchParams() : null;
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== null) query.set(key, String(value));
      }
    }
    const url = joinUrl(this.baseUrl, path) + (query && [...query].length ? `?${query}` : "");
    const headers = { Accept: "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let payload;
    if (options.body !== undefined) {
      if (options.form) {
        headers["Content-Type"] = "application/x-www-form-urlencoded";
        payload = new URLSearchParams(options.body).toString();
      } else {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(options.body);
      }
    }

    const canRetry = httpMethod === "GET" || options.retry === true;
    const maxRetries = options.retries ?? (canRetry ? this.maxRetries : 0);
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        let response;
        try {
          response = await this.fetchImpl(url, {
            method: httpMethod,
            headers,
            body: payload,
            signal: AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs)
          });
        } catch (cause) {
          const timedOut = isAbortError(cause);
          throw new GitCodeApiError(
            timedOut ? "GitCode 请求超时" : "无法连接 GitCode",
            {
              status: 0,
              code: timedOut ? "gitcode_timeout" : "gitcode_network_error",
              ambiguous: httpMethod === "POST",
              retryAfterMs: Math.min(30_000, this.retryBaseMs * 4 ** attempt)
            }
          );
        }
        const { data, text } = await readResponseBody(response);
        if (response.ok) return data;
        const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
        const message = responseMessage(data, text, `GitCode 返回 HTTP ${response.status}`);
        const error = new GitCodeApiError(message.slice(0, 500), {
          status: response.status,
          code: response.status === 429 ? "gitcode_rate_limited" : response.status === 403 || response.status === 401 ? "gitcode_unauthorized" : "gitcode_http_error",
          ambiguous: httpMethod === "POST" && response.status >= 500,
          retryAfterMs: retryAfter
        });
        lastError = error;
        if (!canRetry || attempt >= maxRetries || !isRetryableStatus(response.status)) throw error;
      } catch (error) {
        if (!(error instanceof GitCodeApiError)) throw error;
        lastError = error;
        const retryable = canRetry && (error.status === 0 || isRetryableStatus(error.status));
        if (!retryable || attempt >= maxRetries) throw error;
      }
      const wait = Math.max(lastError?.retryAfterMs || 0, Math.min(10_000, this.retryBaseMs * 2 ** attempt));
      await this.sleep(wait);
    }
    throw lastError ?? new GitCodeApiError("GitCode 请求失败");
  }

  repoPath(owner, repo, suffix = "") {
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
  }

  async getUser() {
    const raw = await this.request("GET", "/user");
    if (!raw || !raw.login) throw new GitCodeApiError("GitCode 未返回当前账号", { code: "gitcode_bad_response" });
    return {
      id: String(raw.id ?? raw.login),
      login: String(raw.login),
      name: String(raw.name ?? raw.login)
    };
  }

  async getRepository(owner, repo) {
    const raw = await this.request("GET", this.repoPath(owner, repo));
    if (!raw || raw.id === undefined) throw new GitCodeApiError("GitCode 仓库信息不完整", { code: "gitcode_bad_response" });
    return raw;
  }

  async getIssue(owner, repo, number) {
    return this.request("GET", this.repoPath(owner, repo, `/issues/${encodeURIComponent(number)}`));
  }

  async listAssignedIssues(state, options = {}) {
    const perPage = options.perPage ?? 100;
    const maxPages = options.maxPages ?? 200;
    const all = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const items = await this.request("GET", "/user/issues", {
        query: { filter: "assigned", state, page, per_page: perPage }
      });
      if (!Array.isArray(items)) throw new GitCodeApiError("GitCode 指派列表格式不正确", { code: "gitcode_bad_response" });
      all.push(...items);
      if (items.length < perPage) return all;
    }
    throw new GitCodeApiError(`GitCode「${state}」列表超过 ${maxPages} 页，已停止读取`, { code: "gitcode_too_many_pages" });
  }

  async listComments(owner, repo, number, options = {}) {
    const perPage = options.perPage ?? 100;
    const maxPages = options.maxPages ?? 100;
    const all = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const items = await this.request("GET", this.repoPath(owner, repo, `/issues/${encodeURIComponent(number)}/comments`), {
        query: { page, per_page: perPage, order: "asc" }
      });
      if (!Array.isArray(items)) throw new GitCodeApiError("GitCode 评论列表格式不正确", { code: "gitcode_bad_response" });
      all.push(...items);
      if (items.length < perPage) return all;
    }
    throw new GitCodeApiError(`Issue #${number} 的评论超过 ${maxPages} 页，已停止读取`, { code: "gitcode_too_many_pages" });
  }

  async listTags(owner, repo, options = {}) {
    return this.listReferenceCollection(owner, repo, "tags", options);
  }

  async listBranches(owner, repo, options = {}) {
    return this.listReferenceCollection(owner, repo, "branches", options);
  }

  async listReferenceCollection(owner, repo, kind, options = {}) {
    const perPage = options.perPage ?? 100;
    const maxPages = options.maxPages ?? 10;
    const all = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const items = await this.request("GET", this.repoPath(owner, repo, `/${kind}`), {
        query: { page, per_page: perPage }
      });
      if (!Array.isArray(items)) throw new GitCodeApiError("GitCode 分支或标签格式不正确", { code: "gitcode_bad_response" });
      all.push(...items);
      if (items.length < perPage) return all;
    }
    return all;
  }

  async getContents(owner, repo, path, ref, options = {}) {
    try {
      const raw = await this.request("GET", this.repoPath(owner, repo, `/contents/${encodePath(path)}`), {
        query: { ref }
      });
      if (Array.isArray(raw) || !raw || raw.type === "dir") {
        throw new GitCodeApiError("请求的路径是目录，不是文件", { code: "gitcode_not_a_file", status: 404 });
      }
      let content = "";
      if (typeof raw.content === "string") {
        content = String(raw.encoding ?? "").toLowerCase() === "base64" || !raw.encoding
          ? decodeBase64Utf8(raw.content)
          : raw.content;
      }
      return {
        type: "file",
        name: String(raw.name ?? path.split("/").at(-1)),
        path: String(raw.path ?? path),
        sha: String(raw.sha ?? ""),
        size: Number(raw.size ?? Buffer.byteLength(content)),
        content,
        htmlUrl: typeof raw.html_url === "string" ? raw.html_url : ""
      };
    } catch (error) {
      if (error instanceof GitCodeApiError && error.status === 404) return options.allow404 ? null : Promise.reject(error);
      throw error;
    }
  }

  async createComment(owner, repo, number, body, options = {}) {
    if (typeof body !== "string" || !body.trim()) throw new AppError("评论正文不能为空", { code: "empty_comment" });
    const path = this.repoPath(owner, repo, `/issues/${encodeURIComponent(number)}/comments`);
    try {
      return await this.request("POST", path, {
        body: { body },
        retries: 0,
        timeoutMs: options.timeoutMs ?? this.timeoutMs
      });
    } catch (error) {
      // GitCode 的部分部署仍要求表单编码。仅在服务端明确拒绝 JSON（未创建评论）时回退。
      if (error instanceof GitCodeApiError && (error.status === 400 || error.status === 415)) {
        return this.request("POST", path, {
          body: { body },
          form: true,
          retries: 0,
          timeoutMs: options.timeoutMs ?? this.timeoutMs
        });
      }
      throw error;
    }
  }
}
