const REPO_SEGMENT = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,99}$/u;
const GITCODE_HOSTS = new Set(["gitcode.com", "www.gitcode.com", "atomgit.com", "www.atomgit.com"]);

/**
 * 解析用户逐行填写的 GitCode 仓库：支持 `组织/仓库` 或 gitcode.com / atomgit.com 地址。
 * 返回值只描述仓库，不发起网络请求。
 */
export function parseRepositoryInput(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return { ok: false, error: "仓库地址不能为空" };
  if (raw.length > 500) return { ok: false, error: "仓库地址过长" };

  let owner;
  let name;
  const looksLikeUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw);

  if (looksLikeUrl) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return { ok: false, error: "仓库地址格式不正确" };
    }
    if (url.username || url.password) return { ok: false, error: "仓库地址不能包含账号或密码" };
    if (!/^https?:$/.test(url.protocol)) return { ok: false, error: "仓库地址只支持 http 或 https" };
    if (!GITCODE_HOSTS.has(url.hostname.toLowerCase())) {
      return { ok: false, error: "请填写 gitcode.com 或 atomgit.com 的仓库地址" };
    }
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts.length !== 2) return { ok: false, error: "地址应指向一个具体仓库，例如 https://gitcode.com/组织/仓库" };
    try {
      owner = decodeURIComponent(parts[0]);
      name = decodeURIComponent(parts[1]);
    } catch {
      return { ok: false, error: "仓库地址包含无效的转义字符" };
    }
  } else {
    const parts = raw.split("/");
    if (parts.length !== 2 || parts.some((part) => !part)) {
      return { ok: false, error: "请填写 组织/仓库，或完整的 GitCode 仓库地址" };
    }
    [owner, name] = parts;
  }

  owner = owner.trim();
  name = name.trim().replace(/\.git$/i, "");
  if (!REPO_SEGMENT.test(owner) || !REPO_SEGMENT.test(name) || owner === "." || owner === ".." || name === "." || name === "..") {
    return { ok: false, error: "组织或仓库名格式不正确" };
  }
  if (owner.length + name.length > 180) return { ok: false, error: "仓库地址过长" };

  return {
    ok: true,
    owner,
    name,
    fullName: `${owner}/${name}`,
    htmlUrl: `https://gitcode.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  };
}

export function normalizeFullName(value) {
  return String(value ?? "").trim().toLowerCase();
}

export function repoIdString(value) {
  const id = String(value ?? "").trim();
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(id) || id === "." || id === "..") return "";
  return id;
}

export function isValidGitHubCoordinates(owner, repo) {
  return REPO_SEGMENT.test(String(owner ?? "")) && REPO_SEGMENT.test(String(repo ?? ""));
}

export const BOARD_INPUT_LIMITS = Object.freeze({
  repositories: 50,
  lines: 100,
  supplementChars: 2000,
  draftChars: 30000,
  issueKeyChars: 100
});
