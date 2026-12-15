import { isValidGitHubCoordinates } from "../shared/repo.js";

function validApiBase(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return null;
  }
  const local = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname);
  if (url.username || url.password) return null;
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
  return url.href.replace(/\/+$/, "");
}

/**
 * 解析看板仓库坐标。普通 GitHub Pages 地址可自动识别；
 * 自定义域名或本地开发通过 site-config.js / ?board=owner/repo 指定。
 */
export function resolveBoardConfig(locationLike = globalThis.location, inline = globalThis.__BOARD_CONFIG__ || {}) {
  let owner = String(inline.owner ?? "").trim();
  let repo = String(inline.repo ?? "").trim();
  if ((!owner || !repo) && inline.repository) {
    const parts = String(inline.repository).split("/");
    if (parts.length === 2) [owner, repo] = parts;
  }

  let url = null;
  try {
    url = new URL(String(locationLike?.href ?? ""));
  } catch {
    url = null;
  }
  if ((!owner || !repo) && url) {
    const fromQuery = url.searchParams.get("board");
    const localHost = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname.toLowerCase());
    if (fromQuery && localHost) {
      const parts = fromQuery.split("/");
      if (parts.length === 2) [owner, repo] = parts;
    }
  }
  if ((!owner || !repo) && url) {
    const host = url.hostname.toLowerCase();
    if (host.endsWith(".github.io")) {
      owner = host.slice(0, -".github.io".length);
      const segments = url.pathname.split("/").filter(Boolean).map((segment) => {
        try { return decodeURIComponent(segment); } catch { return segment; }
      });
      repo = segments[0] || `${owner}.github.io`;
    }
  }
  if (!isValidGitHubCoordinates(owner, repo)) {
    return {
      ok: false,
      error: "无法识别看板仓库。请通过 GitHub Pages 的 <用户名>.github.io/<仓库> 访问，或在 site-config.js 中填写 owner 与 repo。"
    };
  }
  const apiBase = validApiBase(inline.apiBase || "https://api.github.com");
  if (!apiBase) {
    return { ok: false, error: "site-config.js 中的 apiBase 无效；令牌只允许发送到 GitHub 官方 API 或本机开发地址。" };
  }
  const dataBranch = String(inline.dataBranch || "data").trim() || "data";
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(dataBranch) || dataBranch.includes("..")) {
    return { ok: false, error: "site-config.js 中的 dataBranch 无效。" };
  }
  return {
    ok: true,
    owner,
    repo,
    fullName: `${owner}/${repo}`,
    apiBase,
    dataBranch
  };
}

export const EXPECTED_WORKFLOWS = Object.freeze([
  ".github/workflows/configure.yml",
  ".github/workflows/sync.yml",
  ".github/workflows/generate.yml",
  ".github/workflows/publish.yml"
]);
