import { AppError } from "./errors.mjs";
import { decodePathSegment } from "./paths.mjs";
import { sha256 } from "./issues.mjs";

export const DEFAULT_ANALYSIS_OPTIONS = Object.freeze({
  maxFiles: 6,
  maxFileChars: 8000,
  maxTotalChars: 32000,
  recentComments: 12,
  includeRelatedTests: true
});

const README_CANDIDATES = ["README.md", "README.zh-CN.md", "README_CN.md", "README.zh.md", "readme.md", "README.rst", "README.txt"];
const CODE_EXTENSIONS = new Set([
  "py", "js", "mjs", "cjs", "ts", "tsx", "jsx", "go", "java", "kt", "rs", "c", "cc", "cpp", "h", "hpp",
  "rb", "php", "cs", "vue", "svelte", "sh", "ps1", "sql", "proto", "graphql", "gz", "tf", "lua"
]);
const DOC_EXTENSIONS = new Set(["md", "mdx", "rst", "txt", "adoc"]);

export function sanitizeAnalysisOptions(raw = {}) {
  const numberIn = (value, fallback, min, max) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(min, Math.min(max, Math.floor(number))) : fallback;
  };
  return {
    maxFiles: numberIn(raw.maxFiles, DEFAULT_ANALYSIS_OPTIONS.maxFiles, 1, 10),
    maxFileChars: numberIn(raw.maxFileChars, DEFAULT_ANALYSIS_OPTIONS.maxFileChars, 1000, 30_000),
    maxTotalChars: numberIn(raw.maxTotalChars, DEFAULT_ANALYSIS_OPTIONS.maxTotalChars, 4000, 100_000),
    recentComments: numberIn(raw.recentComments, DEFAULT_ANALYSIS_OPTIONS.recentComments, 0, 50),
    includeRelatedTests: raw.includeRelatedTests !== false
  };
}

export function extractVersionMentions(text) {
  const found = [];
  const seen = new Set();
  const regex = /(?<![\w./-])v?(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)(?![\w./-])/g;
  let match;
  while ((match = regex.exec(String(text ?? ""))) !== null && found.length < 12) {
    const original = match[0];
    const key = original.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(original);
    }
  }
  return found;
}

function normalizeVersionRef(value) {
  return String(value ?? "").trim().toLowerCase().replace(/^v/, "");
}

export function normalizeRepoRelativePath(raw) {
  let path = String(raw ?? "").trim().replace(/\\/g, "/");
  path = path.replace(/^\.\//, "").replace(/^\/+/, "");
  if (!path || path.length > 400 || /[\u0000-\u001f\u007f\s]/.test(path)) return null;
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  const decoded = parts.map(decodePathSegment);
  if (decoded.some((part) => !part || part === "." || part === ".." || /[\/\\\u0000-\u001f\u007f]/.test(part))) return null;
  return decoded.join("/");
}

export function extractFileMentions(text) {
  const cleaned = String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`\n]+)`/g, " $1 ")
    .replace(/https?:\/\/[^\s)>\]]+/g, " ");
  const found = [];
  const seen = new Set();
  const regex = /(?<![\w./-])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.@-]+\.[A-Za-z0-9]{1,12})(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)?/g;
  let match;
  while ((match = regex.exec(cleaned)) !== null && found.length < 30) {
    const normalized = normalizeRepoRelativePath(match[1]);
    if (!normalized) continue;
    const ext = normalized.split(".").pop().toLowerCase();
    if (!CODE_EXTENSIONS.has(ext) && !DOC_EXTENSIONS.has(ext) && !["conf", "json", "yaml", "yml", "toml", "ini", "ini", "xml", "html", "css", "csv"].includes(ext)) continue;
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      found.push(normalized);
    }
  }
  return found;
}

function refKey(repoId) {
  return `repo:${repoId}`;
}

async function cached(cache, key, loader) {
  if (cache.has(key)) return cache.get(key);
  const value = await loader();
  cache.set(key, value);
  return value;
}

export async function resolveEvidenceRef({ client, repo, issueText, cache = new Map() }) {
  const mentions = extractVersionMentions(issueText);
  const defaultBranch = repo.defaultBranch || "main";
  if (!mentions.length) {
    return { ref: defaultBranch, refType: "default", requestedVersion: "", matchedVersion: false, note: "" };
  }
  let tags;
  let branches;
  try {
    tags = await cached(cache, `${refKey(repo.id)}:tags`, () => client.listTags(repo.owner, repo.name));
    branches = await cached(cache, `${refKey(repo.id)}:branches`, () => client.listBranches(repo.owner, repo.name));
  } catch (error) {
    if (error instanceof AppError && error.status === 404) {
      tags = tags ?? [];
      branches = branches ?? [];
    } else {
      throw error;
    }
  }
  for (const mention of mentions) {
    const exact = new Set([mention.toLowerCase()]);
    const normalized = normalizeVersionRef(mention);
    const candidates = (list, type) => (list ?? []).find((item) => {
      const name = String(item?.name ?? item ?? "").toLowerCase();
      return exact.has(name) || normalizeVersionRef(name) === normalized;
    });
    const tag = candidates(tags, "tag");
    if (tag) {
      return {
        ref: String(tag.name ?? tag),
        refType: "tag",
        requestedVersion: mention,
        matchedVersion: true,
        note: `按 Issue 提及的版本 ${mention} 读取标签 ${tag.name ?? tag}`
      };
    }
    const branch = candidates(branches, "branch");
    if (branch) {
      return {
        ref: String(branch.name ?? branch),
        refType: "branch",
        requestedVersion: mention,
        matchedVersion: true,
        note: `按 Issue 提及的版本 ${mention} 读取分支 ${branch.name ?? branch}`
      };
    }
  }
  return {
    ref: defaultBranch,
    refType: "default",
    requestedVersion: mentions[0],
    matchedVersion: false,
    note: `未找到 Issue 提及的版本 ${mentions.join("、")}，改用默认分支 ${defaultBranch}`
  };
}

async function getTreePaths(client, repo, ref, cache) {
  const key = `${refKey(repo.id)}:tree:${ref}`;
  if (cache.has(key)) return cache.get(key);
  const paths = [];
  let complete = false;
  try {
    const perPage = 100;
    for (let page = 1; page <= 10; page += 1) {
      const raw = await client.request(
        "GET",
        `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/git/trees/${encodeURIComponent(ref)}`,
        { query: { recursive: 1, per_page: perPage, page } }
      );
      const items = Array.isArray(raw?.tree) ? raw.tree : null;
      if (!items) break;
      for (const item of items) if (item.type === "blob" && typeof item.path === "string") paths.push(item.path);
      if (items.length < perPage) { complete = true; break; }
    }
  } catch {
    // 旧部署可能没有可用的 Tree 接口；继续使用显式路径与等价测试路径。
  }
  const result = { paths: complete ? paths : [], complete };
  cache.set(key, result);
  return result;
}

function testCandidatesFor(path, includeRelatedTests) {
  if (!includeRelatedTests) return [];
  const parts = path.split("/");
  const filename = parts.pop();
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return [];
  const stem = filename.slice(0, dot);
  const ext = filename.slice(dot + 1).toLowerCase();
  if (!CODE_EXTENSIONS.has(ext)) return [];
  const dir = parts.join("/");
  const prefix = dir ? `${dir}/` : "";
  return [
    `${prefix}test_${stem}.${ext}`,
    `${prefix}tests/test_${stem}.${ext}`,
    `tests/test_${stem}.${ext}`,
    `test/test_${stem}.${ext}`,
    `tests/${stem}_test.${ext}`,
    `test/${stem}_test.${ext}`,
    `${prefix}${stem}.test.${ext}`,
    `${prefix}__tests__/${stem}.test.${ext}`
  ];
}

function relatedTestsFromTree(treePaths, explicitFiles, limit = 2) {
  const results = [];
  const explicitSet = new Set(explicitFiles.map((path) => path.toLowerCase()));
  for (const sourcePath of explicitFiles) {
    const filename = sourcePath.split("/").at(-1) ?? "";
    const dot = filename.lastIndexOf(".");
    if (dot <= 0) continue;
    const stem = filename.slice(0, dot).toLowerCase();
    if (stem.length < 3) continue;
    const matches = treePaths
      .filter((path) => {
        const lower = path.toLowerCase();
        if (explicitSet.has(lower)) return false;
        if (!/(^|\/)(__tests__|tests?|spec)(\/|$)/.test(lower)) return false;
        const base = lower.split("/").at(-1) ?? "";
        return base.includes(stem) && /\.(py|js|mjs|cjs|ts|tsx|jsx|go|java|rs)$/.test(lower);
      })
      .sort((a, b) => a.length - b.length);
    for (const match of matches) {
      if (results.length >= limit) return results;
      if (!results.includes(match) && !explicitSet.has(match.toLowerCase())) results.push(match);
    }
  }
  return results;
}

function evidenceFileUrl(repo, ref, path) {
  return `${repo.htmlUrl}/blob/${encodeURIComponent(ref)}/${String(path).split("/").map(encodeURIComponent).join("/")}`;
}

export function evidenceVersionOf(files) {
  return sha256(JSON.stringify((files ?? [])
    .filter((item) => item.type === "file")
    .map((item) => ({ path: item.path, ref: item.ref, sha: item.sha }))
    .sort((a, b) => `${a.path}:${a.ref}`.localeCompare(`${b.path}:${b.ref}`))));
}

export async function selectEvidence({ client, repo, issue, rawOptions = {}, cache = new Map() }) {
  const options = sanitizeAnalysisOptions(rawOptions);
  const allText = [issue.title, issue.body, ...(issue.comments ?? []).map((comment) => comment.body)].join("\n");
  const resolved = await resolveEvidenceRef({ client, repo, issueText: allText, cache });
  const ref = resolved.ref;
  const tree = await getTreePaths(client, repo, ref, cache);
  const explicit = extractFileMentions(allText);
  const rootReadmes = tree.paths
    .filter((path) => !path.includes("/") && /^readme(\.|$)/i.test(path))
    .sort((a, b) => a.localeCompare(b));
  const readmeCandidates = [...new Set([...rootReadmes, ...README_CANDIDATES])];
  const testPaths = relatedTestsFromTree(tree.paths, explicit, 2);
  const relatedTests = [...new Set([...testPaths, ...explicit.slice(0, 3).flatMap((path) => testCandidatesFor(path, options.includeRelatedTests))])];
  const requestedOrder = [];
  const add = (path, explicitMention = false) => {
    const normalized = normalizeRepoRelativePath(path);
    if (normalized && !requestedOrder.some((item) => item.path.toLowerCase() === normalized.toLowerCase())) {
      requestedOrder.push({ path: normalized, explicitMention });
    }
  };
  for (const path of readmeCandidates) add(path, false);
  for (const path of explicit) add(path, true);
  for (const path of relatedTests) add(path, false);

  const files = [];
  let totalChars = 0;
  const missingExplicit = [];
  const notes = [resolved.note].filter(Boolean);
  for (const candidate of requestedOrder) {
    if (files.length >= options.maxFiles) break;
    if (totalChars >= options.maxTotalChars) break;
    let file;
    try {
      file = await client.getContents(repo.owner, repo.name, candidate.path, ref, { allow404: true });
    } catch (error) {
      if (error instanceof AppError && error.status === 404) file = null;
      else throw error;
    }
    if (!file) {
      if (candidate.explicitMention) missingExplicit.push(candidate.path);
      continue;
    }
    if (file.content.includes("\u0000")) {
      notes.push(`${candidate.path} 看起来是二进制文件，已跳过`);
      continue;
    }
    const remaining = options.maxTotalChars - totalChars;
    const maxChars = Math.min(options.maxFileChars, remaining);
    const excerpt = file.content.slice(0, maxChars);
    if (!excerpt.trim()) continue;
    totalChars += excerpt.length;
    const id = `F${files.length + 1}`;
    files.push({
      id,
      type: "file",
      path: candidate.path,
      ref,
      refType: resolved.refType,
      versionLabel: ref,
      requestedVersion: resolved.requestedVersion,
      matchedVersion: resolved.matchedVersion,
      sha: file.sha || sha256(file.content),
      size: file.size,
      truncated: file.content.length > excerpt.length,
      url: evidenceFileUrl(repo, ref, candidate.path),
      excerpt
    });
  }
  if (missingExplicit.length) notes.push(`Issue 提到的文件在 ${ref} 中未找到：${missingExplicit.join("、")}`);
  const recent = options.recentComments > 0 ? (issue.comments ?? []).slice(-options.recentComments) : [];
  const commentEvidence = recent.map((comment) => ({
    id: `C${comment.id}`,
    type: "comment",
    commentId: String(comment.id),
    author: comment.author,
    createdAt: comment.createdAt,
    url: comment.url,
    excerpt: String(comment.body ?? "").slice(0, 1500)
  }));
  const evidence = [...files, ...commentEvidence];
  return {
    ref: resolved,
    files,
    evidence,
    evidenceVersion: evidenceVersionOf(files),
    objectiveEvidenceAvailable: files.length > 0,
    notes
  };
}
