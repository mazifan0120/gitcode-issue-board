import { createHash } from "node:crypto";
import { AppError } from "./errors.mjs";

export const ACTIVE_STATES = Object.freeze(["open", "progressing"]);

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function normalizeState(value) {
  const state = String(value ?? "").trim().toLowerCase();
  if (state === "open" || state === "opened") return "open";
  if (state === "progressing" || state === "in_progress" || state === "in-progress") return "progressing";
  if (state === "closed" || state === "close") return "closed";
  if (state === "rejected" || state === "reject") return "rejected";
  return state || "unknown";
}

export function isActiveState(value) {
  return ACTIVE_STATES.includes(normalizeState(value));
}

export function normalizeUser(raw) {
  if (!raw) return { login: "", name: "", id: "" };
  if (typeof raw === "string") return { login: raw, name: raw, id: "" };
  const login = String(raw.login ?? raw.username ?? raw.name ?? "").trim();
  return {
    login,
    name: String(raw.name ?? raw.nickname ?? login),
    id: raw.id !== undefined && raw.id !== null ? String(raw.id) : ""
  };
}

export function extractAssignees(issue) {
  const raw = [];
  if (Array.isArray(issue?.assignees)) raw.push(...issue.assignees);
  if (Array.isArray(issue?.assignee)) raw.push(...issue.assignee);
  else if (issue?.assignee) raw.push(issue.assignee);
  const map = new Map();
  for (const item of raw) {
    const user = normalizeUser(item);
    const key = user.login.toLowerCase() || user.id;
    if (key && !map.has(key)) map.set(key, user);
  }
  return [...map.values()];
}

export function isAssignedTo(issue, viewer) {
  if (!viewer?.login) return false;
  const viewerLogin = String(viewer.login).toLowerCase();
  return extractAssignees(issue).some((user) => {
    if (user.login && user.login.toLowerCase() === viewerLogin) return true;
    return Boolean(viewer.id && user.id && String(user.id) === String(viewer.id));
  });
}

export function isSystemComment(raw) {
  if (!raw || typeof raw !== "object") return true;
  return raw.is_system === true
    || raw.system === true
    || raw.type === "system"
    || (typeof raw.event === "string" && raw.event.trim().length > 0)
    || raw.user?.type === "system";
}

export function normalizeComment(raw, context = {}) {
  const author = normalizeUser(raw.user ?? raw.author ?? raw.created_by);
  const id = raw.id !== undefined && raw.id !== null ? String(raw.id) : `${context.number ?? "issue"}-${context.index ?? 0}`;
  const createdAt = String(raw.created_at ?? raw.createdAt ?? "");
  return {
    id,
    body: String(raw.body ?? raw.note ?? raw.content ?? ""),
    author,
    createdAt,
    updatedAt: String(raw.updated_at ?? raw.updatedAt ?? createdAt),
    url: context.issueUrl ? `${context.issueUrl}#issuecomment-${encodeURIComponent(id)}` : String(raw.html_url ?? "")
  };
}

export function issueVisibilityReason(raw) {
  const value = raw?.visibility_reason ?? raw?.visibilityReason ?? "";
  return String(value ?? "").trim().toLowerCase();
}

/** 缺失可见性字段时按公开处理；明确标为保密、内部或其他受限可见性时排除。 */
export function isPublicIssue(raw) {
  const reason = issueVisibilityReason(raw);
  return reason === "" || reason === "public";
}

/** GitCode 部署可能用不同字段表示锁定/禁止评论；任一明确限制都阻止写入。 */
export function isCommentableIssue(raw) {
  if (!raw || typeof raw !== "object") return false;
  return raw.locked !== true
    && raw.comment_locked !== true
    && raw.comments_disabled !== true
    && raw.can_comment !== false
    && raw.commentable !== false;
}

export function normalizeLabels(raw) {
  const items = Array.isArray(raw?.labels) ? raw.labels : [];
  return items
    .map((label) => typeof label === "string" ? label : label?.name)
    .filter((name) => typeof name === "string" && name.trim())
    .map((name) => name.trim())
    .slice(0, 100);
}

export function normalizeIssueType(raw) {
  const type = raw?.issue_type ?? raw?.issueType ?? raw?.type;
  if (typeof type === "string") return type.slice(0, 40);
  if (type && typeof type === "object") return String(type.title ?? type.name ?? "").slice(0, 40);
  return "";
}

export function canonicalDiscussion(snapshot) {
  return {
    repoId: String(snapshot.repoId),
    number: String(snapshot.number),
    title: snapshot.title,
    body: snapshot.body,
    state: snapshot.state,
    assignees: [...(snapshot.assignees ?? [])].map((item) => String(item.login ?? item).toLowerCase()).sort(),
    labels: [...(snapshot.labels ?? [])].sort(),
    visibilityReason: snapshot.visibilityReason ?? "",
    comments: (snapshot.comments ?? []).map((comment) => ({
      id: String(comment.id),
      body: comment.body,
      author: String(comment.author?.login ?? "").toLowerCase(),
      createdAt: comment.createdAt ?? "",
      updatedAt: comment.updatedAt ?? ""
    }))
  };
}

export function discussionVersionOf(snapshot) {
  return sha256(JSON.stringify(canonicalDiscussion(snapshot)));
}

export function buildIssueSnapshot({ rawIssue, rawComments = [], repo, viewer, syncedAt }) {
  const repoId = String(repo.id);
  const number = String(rawIssue.number ?? rawIssue.iid ?? "").replace(/^#/, "");
  if (!/^\d{1,20}$/.test(number)) throw new AppError("GitCode Issue 编号格式不正确", { code: "bad_issue_number" });
  const htmlUrl = String(rawIssue.html_url ?? rawIssue.web_url ?? `${repo.htmlUrl}/issues/${number}`);
  const comments = [];
  rawComments.forEach((raw, index) => {
    if (!isSystemComment(raw)) comments.push(normalizeComment(raw, { number, issueUrl: htmlUrl, index }));
  });
  const author = normalizeUser(rawIssue.user ?? rawIssue.author ?? rawIssue.creator);
  const labels = normalizeLabels(rawIssue);
  const assignees = extractAssignees(rawIssue);
  const lastComment = comments.at(-1) ?? null;
  const snapshot = {
    version: 1,
    repoId,
    repository: {
      id: repoId,
      owner: repo.owner,
      name: repo.name,
      fullName: repo.fullName,
      htmlUrl: repo.htmlUrl,
      defaultBranch: repo.defaultBranch
    },
    number,
    title: String(rawIssue.title ?? "").trim() || `#${number}`,
    body: String(rawIssue.body ?? ""),
    state: normalizeState(rawIssue.state),
    author,
    assignees,
    labels,
    issueType: normalizeIssueType(rawIssue),
    visibilityReason: issueVisibilityReason(rawIssue),
    htmlUrl,
    createdAt: String(rawIssue.created_at ?? rawIssue.createdAt ?? ""),
    updatedAt: String(rawIssue.updated_at ?? rawIssue.updatedAt ?? ""),
    comments,
    commentCount: comments.length,
    lastCommentAuthor: lastComment?.author?.login ?? "",
    replyState: lastComment && String(lastComment.author?.login ?? "").toLowerCase() === String(viewer?.login ?? "").toLowerCase()
      ? "replied"
      : "pending",
    stale: false,
    lastError: null,
    syncedAt: syncedAt ?? new Date().toISOString()
  };
  snapshot.key = `${repoId}-${number}`;
  snapshot.discussionVersion = discussionVersionOf(snapshot);
  return snapshot;
}

export function summarizeIssue(snapshot) {
  return {
    key: snapshot.key,
    repoId: String(snapshot.repoId),
    repository: {
      id: String(snapshot.repository.id),
      owner: snapshot.repository.owner,
      name: snapshot.repository.name,
      fullName: snapshot.repository.fullName,
      htmlUrl: snapshot.repository.htmlUrl
    },
    number: String(snapshot.number),
    title: snapshot.title,
    state: snapshot.state,
    author: { login: snapshot.author.login, name: snapshot.author.name },
    labels: snapshot.labels,
    issueType: snapshot.issueType,
    commentCount: snapshot.commentCount,
    updatedAt: snapshot.updatedAt,
    createdAt: snapshot.createdAt,
    lastCommentAuthor: snapshot.lastCommentAuthor,
    replyState: snapshot.replyState,
    stale: Boolean(snapshot.stale),
    syncedAt: snapshot.syncedAt,
    discussionVersion: snapshot.discussionVersion,
    htmlUrl: snapshot.htmlUrl
  };
}

export function isRepoPublic(raw) {
  return raw?.private === 0 || raw?.private === "0" || raw?.private === false
    || raw?.public === 1 || raw?.public === "1" || raw?.public === true
    || String(raw?.visibility ?? "").toLowerCase() === "public";
}

export function normalizeConfiguredRepo(raw, parsed) {
  const id = String(raw.id ?? "").trim();
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(id)) throw new AppError("GitCode 仓库 ID 格式不正确", { code: "bad_repo_id" });
  const fullName = String(raw.full_name ?? raw.path_with_namespace ?? parsed.fullName);
  const [fullOwner, fullRepo] = fullName.split("/");
  return {
    id,
    owner: String(fullOwner || parsed.owner),
    name: String(fullRepo || parsed.name),
    fullName,
    htmlUrl: String(raw.web_url ?? raw.html_url ?? parsed.htmlUrl),
    defaultBranch: String(raw.default_branch ?? "main"),
    public: isRepoPublic(raw)
  };
}
