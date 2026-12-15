import { escapeHtml, renderMarkdown, safeHttpUrl } from "../shared/markdown.js";
import { actionLabel, isTerminalStatus, isValidRequestId, parseIssueKey, statusLabel } from "../shared/request.js";
import { BOARD_INPUT_LIMITS, parseRepositoryInput } from "../shared/repo.js";
import { EXPECTED_WORKFLOWS, resolveBoardConfig } from "./config.js";
import { GitHubClient, GitHubRequestError, validateGitHubConnection } from "./github.js";
import { LocalDraftStore } from "./storage.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const MAX_TOTAL_CHARS_DEFAULT = 32000;

const WORKFLOW_FOR_ACTION = Object.freeze({
  configure: "configure.yml",
  sync: "sync.yml",
  generate: "generate.yml",
  publish: "publish.yml"
});

const WORKFLOW_FILE = Object.freeze({
  configure: ".github/workflows/configure.yml",
  sync: ".github/workflows/sync.yml",
  generate: ".github/workflows/generate.yml",
  publish: ".github/workflows/publish.yml"
});

const resolvedBoard = resolveBoardConfig();

const state = {
  board: resolvedBoard.ok ? resolvedBoard : null,
  boardError: resolvedBoard.ok ? null : resolvedBoard.error,
  github: null,
  anonymous: null,
  session: null,
  store: null,
  authError: "",
  authFormOpen: false,
  authBusy: false,
  data: {
    config: null,
    index: null,
    requestsIndex: { version: 1, requests: [] },
    issues: new Map(),
    reviews: new Map(),
    reviewsLoaded: new Set(),
    issueErrors: new Map(),
    issueLoading: new Set(),
    loading: true,
    loaded: false,
    fatalError: null
  },
  filters: { repoId: "all", status: "all", draftOnly: false, query: "" },
  refreshScope: "all",
  openKey: null,
  drafts: new Map(),
  revisions: new Map(),
  supplements: new Map(),
  supplementsOpen: new Set(),
  feedback: new Map(),
  tracked: new Map(),
  processed: new Set(),
  runCache: new Map(),
  lastPollSignature: "",
  pollTimer: null,
  pollBusy: false,
  settings: {
    open: false,
    removed: new Set(),
    lastSubmitted: null,
    baseAnalysis: null,
    busy: false
  },
  globalNotice: null,
  confirmResolver: null
};

if (resolvedBoard.ok) {
  state.anonymous = new GitHubClient({
    owner: resolvedBoard.owner,
    repo: resolvedBoard.repo,
    token: "",
    apiBase: resolvedBoard.apiBase,
    dataBranch: resolvedBoard.dataBranch
  });
  state.github = state.anonymous;
}

function escapeAttr(value) {
  return escapeHtml(value);
}

function safeLink(url) {
  return safeHttpUrl(url) || "#";
}

function formatBeijing(iso, style = "short") {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const options = style === "full"
    ? { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
    : style === "time"
      ? { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }
      : { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  try {
    return new Intl.DateTimeFormat("zh-CN", options).format(date).replace(/\//g, "-");
  } catch {
    return "—";
  }
}

function formatShortSha(sha) {
  return String(sha ?? "").slice(0, 8);
}

function makeRequestId() {
  if (globalThis.crypto?.randomUUID) return `req-${crypto.randomUUID()}`;
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `req-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function nowIso() {
  return new Date().toISOString();
}

function enabledRepos() {
  return (state.data.config?.repos ?? []).filter((repo) => repo && repo.enabled !== false);
}

function repoById(id) {
  return (state.data.config?.repos ?? []).find((repo) => String(repo.id) === String(id)) ?? null;
}

function repoStateById(id) {
  return (state.data.index?.repos ?? []).find((repo) => String(repo.id) === String(id)) ?? null;
}

function issueSummaries() {
  return Array.isArray(state.data.index?.issues) ? state.data.index.issues : [];
}

function summaryByKey(key) {
  return issueSummaries().find((item) => item.key === key) ?? null;
}

function latestRequest(predicate) {
  const list = Array.isArray(state.data.requestsIndex?.requests) ? state.data.requestsIndex.requests : [];
  return list.find(predicate) ?? null;
}

function latestGeneratedRequest(key) {
  return latestRequest((item) => item.action === "generate" && item.status === "succeeded" && item.target?.key === key && item.result?.draftPath);
}

function unresolvedPublishRequest(key) {
  return latestRequest((item) => item.action === "publish" && item.target?.key === key && ["sending", "unknown"].includes(item.status));
}

function trackedFor(key, action = null) {
  return [...state.tracked.values()].filter((item) => item.key === key && (!action || item.action === action));
}

function trackedView(tracked) {
  let record = latestRequest((item) => item.id === tracked.requestId);
  if (record && tracked.rechecking && record.updatedAt === tracked.previousUpdatedAt) record = null;
  if (record) return { status: record.status, record, run: state.runCache.get(String(tracked.runId ?? record.runId ?? "")) ?? null };
  const run = state.runCache.get(String(tracked.runId ?? "")) ?? null;
  if (run) {
    if (["queued", "waiting", "pending", "requested"].includes(run.status)) return { status: "queued", record: null, run };
    if (["in_progress", "waiting_for_review"].includes(run.status)) return { status: "running", record: null, run };
    if (run.status === "completed") {
      if (run.conclusion === "success") return { status: "running", record: null, run };
      return { status: "failed", record: null, run, runFailed: true };
    }
  }
  return { status: tracked.requestId && tracked.dispatching ? "queued" : "queued", record: null, run };
}

function hasActiveTracked(key, action) {
  return trackedFor(key, action).some((item) => !isTerminalStatus(trackedView(item).status));
}

function viewerLogin() {
  return state.data.index?.viewer?.login || state.session?.user?.login || "";
}

function issueInEnvelope(key) {
  const summary = summaryByKey(key);
  return { issue: state.data.issues.get(key) ?? null, review: state.data.reviews.get(key) ?? null, summary };
}

function isStaleSummary(summary) {
  if (!summary) return false;
  const repoState = repoStateById(summary.repoId);
  return Boolean(summary.stale || repoState?.accessRevoked || repoState?.status === "forbidden");
}

function defaultDraft() {
  return { body: "", local: false, status: "none", savedAt: null, savedMessage: "", generatedRequestId: null, sentRequestId: null, remoteChecked: false };
}

function readLocalDraft(key) {
  if (!state.store) return null;
  return state.store.readDraft(key);
}

function ensureDraftEntry(key) {
  if (!state.session || !state.store) return defaultDraft();
  let entry = state.drafts.get(key);
  if (entry) return entry;
  const local = readLocalDraft(key);
  entry = local
    ? { body: local.body, local: true, status: "saved", savedAt: local.updatedAt, savedMessage: "", generatedRequestId: local.generatedRequestId, sentRequestId: local.sentRequestId, remoteChecked: true }
    : { ...defaultDraft() };
  state.drafts.set(key, entry);
  return entry;
}

function hydrateDraftsFromLocal() {
  state.drafts.clear();
  state.supplements.clear();
  state.revisions.clear();
  if (!state.session) return;
  for (const summary of issueSummaries()) {
    ensureDraftEntry(summary.key);
  }
}

function draftHasContent(summary) {
  if (!state.session) return false;
  const entry = ensureDraftEntry(summary.key);
  if (entry.local) return entry.body.trim().length > 0;
  return Boolean(latestGeneratedRequest(summary.key));
}

function draftStatusText(entry) {
  if (entry.status === "error") return entry.savedMessage || "保存失败：输入仍保留在当前页面";
  if (entry.status === "saved") return entry.savedAt ? `草稿 · 已自动保存 ${formatBeijing(entry.savedAt, "time")}` : "草稿 · 已自动保存";
  if (entry.status === "generated") return "已填入生成稿 · 可编辑";
  if (entry.status === "saved-empty") return "草稿已清空 · 已自动保存";
  return "草稿 · 可编辑";
}

function bumpRevision(key) {
  const next = (state.revisions.get(key) ?? 0) + 1;
  state.revisions.set(key, next);
  return next;
}

function persistTracked() {
  if (!state.store) return;
  const items = [...state.tracked.values()].filter((item) => !item.confirmOnly).map((item) => ({
    requestId: item.requestId,
    action: item.action,
    workflow: item.workflow,
    key: item.key ?? null,
    runId: item.runId ?? null,
    createdAt: item.createdAt,
    scope: item.scope ?? null,
    baselineBody: item.baselineBody,
    baselineRevision: item.baselineRevision,
    targetVersion: item.targetVersion,
    supplement: item.supplement,
    sentBody: item.sentBody,
    scopeKey: item.scopeKey,
    scopeInput: item.scopeInput,
    targetLabel: item.targetLabel,
    rechecking: Boolean(item.rechecking),
    previousUpdatedAt: item.previousUpdatedAt ?? null,
    recovered: Boolean(item.recovered)
  }));
  state.store.writeTracked(items);
}

function toast(message, tone = "info") {
  const host = $("#toast-container");
  if (!host) return;
  const node = document.createElement("div");
  node.className = `toast toast-${tone}`;
  node.textContent = message;
  host.append(node);
  setTimeout(() => node.remove(), 4500);
}

function setGlobalNotice(notice) {
  state.globalNotice = notice;
  renderGlobalNotice();
}

function renderGlobalNotice() {
  const node = $("#global-notice");
  if (!node) return;
  if (!state.globalNotice) {
    node.hidden = true;
    node.innerHTML = "";
    return;
  }
  const notice = state.globalNotice;
  node.hidden = false;
  node.className = `global-notice notice-${notice.tone || "info"}`;
  node.innerHTML = `<div class="notice-content"><strong>${escapeHtml(notice.title || "")}</strong>${notice.lines?.length ? `<ul>${notice.lines.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>` : ""}</div><button class="icon-button notice-close" type="button" data-action="dismiss-notice" aria-label="关闭提示">✕</button>`;
}

function handleError(error, fallback = "操作失败") {
  const message = error?.message || fallback;
  if (error instanceof GitHubRequestError && error.status === 401 && state.session) {
    expireSession();
    return;
  }
  setGlobalNotice({ tone: "error", title: fallback, lines: [message] });
}

/* -------------------------------------------------------------------------- */
/* 渲染：侧栏、页头与筛选                                                      */
/* -------------------------------------------------------------------------- */

function renderSidebar() {
  const repos = enabledRepos();
  const summaries = issueSummaries();
  const allCount = summaries.length;
  const repoCount = (repoId) => summaries.filter((item) => repoId === "all" || String(item.repoId) === String(repoId));
  const navItems = [{ id: "all", fullName: "全部仓库" }, ...repos.map((repo) => ({ id: String(repo.id), fullName: repo.fullName }))];
  const nav = $("#repo-nav");
  nav.innerHTML = navItems.map((repo) => {
    const items = repoCount(repo.id);
    const pending = items.filter((item) => item.replyState !== "replied").length;
    const replied = items.filter((item) => item.replyState === "replied").length;
    const active = state.filters.repoId === repo.id;
    return `<button type="button" class="repo-button${active ? " active" : ""}" data-action="select-repo" data-repo-id="${escapeAttr(repo.id)}" aria-pressed="${active}">
      <span class="repo-top"><span>${escapeHtml(repo.fullName)}</span><span class="repo-count">${items.length}</span></span>
      <span class="repo-stats"><span><i class="dot"></i>待处理 ${pending}</span><span><i class="dot green"></i>已回复 ${replied}</span></span>
    </button>`;
  }).join("");
  $("#repo-total").textContent = String(repos.length);
  $("#repo-nav-empty").hidden = repos.length > 0 || !state.data.config;
  $("#open-settings").hidden = !state.session || !state.board;
  const subtitle = $("#account-subtitle");
  const viewer = viewerLogin();
  subtitle.textContent = viewer ? `@${viewer} · 每 30 分钟同步` : "个人 Issue 工作台";
  renderAuthBox();
  renderSyncProgress();
}

function renderAuthBox() {
  const summary = $("#auth-summary");
  const openButton = $("#connect-open");
  const form = $("#connect-form");
  if (!summary) return;
  if (state.session) {
    summary.innerHTML = `<span class="auth-connected"><i class="status-dot green"></i>GitHub 已连接 <strong>@${escapeHtml(state.session.user.login)}</strong></span><button type="button" class="link-button" data-action="disconnect">断开</button>`;
    openButton.hidden = true;
    form.hidden = true;
    return;
  }
  summary.innerHTML = state.authError
    ? `<span class="auth-expired"><i class="status-dot warn"></i>${escapeHtml(state.authError)}</span>`
    : `<span class="auth-readonly"><i class="status-dot muted"></i>匿名只读 · 公开数据可查看</span>`;
  openButton.hidden = state.authFormOpen || !state.board;
  openButton.textContent = state.authError ? "重新连接 GitHub" : "连接 GitHub";
  form.hidden = !state.authFormOpen;
  if (state.authFormOpen) {
    $("#connect-submit").disabled = state.authBusy;
    $("#connect-submit").textContent = state.authBusy ? "正在校验…" : "连接";
    $("#github-token").disabled = state.authBusy;
  }
  const errorNode = $("#connect-error");
  if (state.connectError) {
    errorNode.hidden = false;
    errorNode.textContent = state.connectError;
  } else {
    errorNode.hidden = true;
    errorNode.textContent = "";
  }
}

function renderSyncProgress() {
  const node = $("#sync-progress");
  if (!node) return;
  const active = [...state.tracked.values()];
  if (!active.length) {
    node.hidden = true;
    node.innerHTML = "";
    return;
  }
  node.hidden = false;
  node.innerHTML = active.slice(0, 4).map((item) => {
    const view = trackedView(item);
    const extra = item.action === "generate" || item.action === "publish" ? " · 请勿重复操作" : "";
    return `<div class="progress-row"><span class="mini-spinner" aria-hidden="true"></span><span>${escapeHtml(actionLabel(item.action))}：${escapeHtml(statusLabel(view.status))}${extra}</span></div>`;
  }).join("");
}

function renderHeader() {
  const repos = enabledRepos();
  const index = state.data.index;
  const syncLine = $("#sync-state-line");
  const lastSync = $("#last-sync");
  if (state.data.loading && !state.data.loaded) {
    syncLine.textContent = "正在读取公开数据…";
  } else if (state.data.fatalError) {
    syncLine.textContent = "读取看板数据失败";
  } else if (!state.board) {
    syncLine.textContent = "需要先配置看板仓库";
  } else if (!state.data.config) {
    syncLine.textContent = "尚未配置 GitCode 仓库";
  } else if (!repos.length) {
    syncLine.textContent = "没有已启用的 GitCode 仓库";
  } else if (index?.overallStatus === "partial") {
    syncLine.textContent = `部分仓库数据已过期 · ${formatBeijing(index.lastAttemptAt, "short")} 尝试刷新`;
  } else if (index?.overallStatus === "failed") {
    syncLine.textContent = "最近一次同步失败 · 显示的数据可能已过期";
  } else if (index?.overallStatus === "ok") {
    syncLine.textContent = `已关联 ${repos.length} 个仓库 · 只显示指派给你的开启与进行中条目`;
  } else {
    syncLine.textContent = "等待首次同步";
  }
  const successful = index?.lastSuccessfulSyncAt || index?.syncedAt;
  lastSync.textContent = successful ? `上次同步 ${formatBeijing(successful, "short")}` : "尚未成功同步";
  lastSync.title = successful ? `北京时间 ${formatBeijing(successful, "full")}` : "尚无成功同步记录";
  lastSync.classList.toggle("is-stale", Boolean(index && ["partial", "failed"].includes(index.overallStatus)));

  const select = $("#refresh-scope");
  if (!['all', ...repos.map((repo) => String(repo.id))].includes(state.refreshScope)) state.refreshScope = "all";
  select.innerHTML = `<option value="all">全部启用仓库</option>${repos.map((repo) => `<option value="${escapeAttr(repo.id)}">${escapeHtml(repo.fullName)}</option>`).join("")}`;
  select.value = state.refreshScope;
  const activeSync = [...state.tracked.values()].some((item) => item.action === "sync");
  select.disabled = !state.session || activeSync || !repos.length;
  const button = $("#refresh-button");
  button.disabled = !state.session || activeSync || !repos.length;
  button.title = !state.session ? "连接 GitHub 后可手动刷新" : activeSync ? "同步任务正在进行中" : state.refreshScope === "all" ? "刷新全部已启用仓库" : "刷新选中的仓库";
  $("span", button).textContent = activeSync ? "同步中…" : "立即刷新";
  button.classList.toggle("is-busy", activeSync);
}

function issueMatchesRepoQuery(issue, includeDraft = true) {
  if (state.filters.repoId !== "all" && String(issue.repoId) !== String(state.filters.repoId)) return false;
  if (includeDraft && state.filters.draftOnly && !draftHasContent(issue)) return false;
  const term = state.filters.query.trim().toLowerCase();
  if (!term) return true;
  const haystack = `#${issue.number} ${issue.repository?.fullName ?? ""} ${issue.title ?? ""} @${issue.author?.login ?? ""} ${issue.repository?.name ?? ""}`.toLowerCase();
  return term.split(/\s+/).every((part) => haystack.includes(part));
}

function filteredIssues() {
  return issueSummaries().filter((issue) => {
    if (!issueMatchesRepoQuery(issue, true)) return false;
    if (state.filters.status === "pending" && issue.replyState === "replied") return false;
    if (state.filters.status === "replied" && issue.replyState !== "replied") return false;
    return true;
  });
}

function renderFilterControls() {
  const forTabs = issueSummaries().filter((issue) => issueMatchesRepoQuery(issue, true));
  const forDraft = issueSummaries().filter((issue) => {
    if (state.filters.repoId !== "all" && String(issue.repoId) !== String(state.filters.repoId)) return false;
    if (state.filters.status === "pending" && issue.replyState === "replied") return false;
    if (state.filters.status === "replied" && issue.replyState !== "replied") return false;
    const term = state.filters.query.trim().toLowerCase();
    if (!term) return true;
    return `#${issue.number} ${issue.repository?.fullName ?? ""} ${issue.title ?? ""} @${issue.author?.login ?? ""}`.toLowerCase().includes(term);
  });
  const tabs = [
    { id: "all", label: "全部", count: forTabs.length },
    { id: "pending", label: "待处理", count: forTabs.filter((issue) => issue.replyState !== "replied").length },
    { id: "replied", label: "已回复", count: forTabs.filter((issue) => issue.replyState === "replied").length }
  ];
  $("#status-tabs").innerHTML = tabs.map((tab) => `<button type="button" class="filter-pill${state.filters.status === tab.id ? " selected" : ""}" data-action="set-status" data-status="${tab.id}" aria-pressed="${state.filters.status === tab.id}">${tab.label} <span class="pill-count">${tab.count}</span></button>`).join("");
  const draftButton = $("#draft-toggle");
  draftButton.classList.toggle("selected", state.filters.draftOnly);
  draftButton.setAttribute("aria-pressed", String(state.filters.draftOnly));
  $("span", draftButton).textContent = String(forDraft.filter((issue) => draftHasContent(issue)).length);
}

function renderFilterBar() {
  const search = $("#search-input");
  if (search.value !== state.filters.query) search.value = state.filters.query;
  renderFilterControls();
}

/* -------------------------------------------------------------------------- */
/* 渲染：AI 分析、原文与讨论                                                   */
/* -------------------------------------------------------------------------- */

const FIELD_LABELS = { title: "标题", body: "正文", state: "状态", labels: "标签", assignees: "指派", visibilityReason: "可见性" };

function citationChip(id, evidenceMap) {
  const item = evidenceMap.get(String(id));
  const label = escapeHtml(String(id));
  if (!item) return `<span class="citation missing">${label}</span>`;
  const url = safeHttpUrl(item.url);
  const title = item.type === "file" ? `${item.path} · ${item.ref}` : `评论 @${item.author?.login ?? ""}`;
  if (!url) return `<span class="citation" title="${escapeAttr(title)}">${label}</span>`;
  return `<a class="citation" href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer" title="${escapeAttr(title)}">${label}</a>`;
}

function renderCitationList(items, evidenceMap) {
  if (!Array.isArray(items) || !items.length) return `<p class="muted small">暂无</p>`;
  return `<ul class="analysis-list">${items.map((item) => `<li>${escapeHtml(item.text)}${item.citations?.length ? ` <span class="citations">${item.citations.map((id) => citationChip(id, evidenceMap)).join("")}</span>` : ""}${item.confidence ? ` <span class="speculation-tag">${escapeHtml(item.confidence)}</span>` : ""}</li>`).join("")}</ul>`;
}

function renderReview(issue, review) {
  const head = `<div class="pane-head"><h3>AI 分析</h3><span class="not-sent">未发至 GitCode</span></div>`;
  if (!review) {
    return `<div class="pane review-pane">${head}<div class="review-empty"><p>尚无分析结果。</p><p class="small muted">同步会自动生成分析；缺少证据或模型不可用时，仍可手写回复。</p></div></div>`;
  }
  const outdated = review.status === "stale" || (review.status === "ready" && review.sourceVersion && review.sourceVersion !== issue.discussionVersion);
  const usable = ["ready", "stale"].includes(review.status) && typeof review.summary === "string" && review.summary.trim();
  const evidenceMap = new Map((review.evidence ?? []).map((item) => [String(item.id), item]));
  const parts = [head];
  if (outdated) {
    parts.push(`<div class="inline-warning review-warning"><strong>分析已过期</strong><span>Issue 讨论或引用文件的版本已变化，等待下次同步更新。${escapeHtml(review.error?.message ?? "")}</span></div>`);
  }
  if (usable) {
    parts.push(`<p class="review-summary">${escapeHtml(review.summary)}</p>`);
    const flags = [];
    flags.push(review.evidenceSufficient ? `<span class="analysis-flag sufficient">证据较充分</span>` : `<span class="analysis-flag insufficient">证据不足</span>`);
    if (review.generatedAt) flags.push(`<span class="review-time">${escapeHtml(formatBeijing(review.generatedAt, "short"))} 生成${review.model ? ` · ${escapeHtml(review.model)}` : ""}</span>`);
    parts.push(`<div class="review-flags">${flags.join("")}</div>`);
    if (review.evidenceNote) parts.push(`<p class="evidence-note">${escapeHtml(review.evidenceNote)}</p>`);
    if (review.evidenceRef) {
      const ref = review.evidenceRef;
      parts.push(`<p class="version-line"><span class="version-chip">${escapeHtml(ref.refType === "default" ? "默认分支" : ref.refType === "tag" ? "标签" : "分支")} <code>${escapeHtml(ref.ref)}</code></span>${ref.note ? `<span>${escapeHtml(ref.note)}</span>` : ""}</p>`);
    }
    parts.push(`<section class="analysis-section"><h4>已有证据</h4>${renderCitationList(review.knownFacts, evidenceMap)}</section>`);
    parts.push(`<section class="analysis-section"><h4>可能原因</h4>${renderCitationList(review.possibleCauses, evidenceMap)}</section>`);
    parts.push(`<section class="analysis-section"><h4>待补信息</h4>${Array.isArray(review.missingInfo) && review.missingInfo.length ? `<ul class="analysis-list">${review.missingInfo.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>` : `<p class="muted small">暂无</p>`}</section>`);
    parts.push(`<section class="analysis-section"><h4>建议下一步</h4>${renderCitationList(review.nextSteps, evidenceMap)}</section>`);
    if (review.objectiveEvidenceAvailable === false) {
      parts.push(`<div class="inline-warning evidence-insufficient"><strong>证据不足</strong><span>没有找到可核对的仓库文件依据，以上仅说明当前无法判断；请补充版本、报错路径或复现信息。</span></div>`);
    }
    if (review.evidence?.length) {
      parts.push(`<details class="source-list"><summary>查看引用来源（${review.evidence.length}）</summary><ul>${review.evidence.map((item) => {
        const url = safeHttpUrl(item.url);
        const label = item.type === "file" ? `${item.id} · ${item.path} · ${item.ref || item.versionLabel || ""}` : `${item.id} · 评论 @${item.author?.login ?? ""}`;
        return `<li>${url ? `<a href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>` : escapeHtml(label)}${item.type === "file" && item.sha ? ` <span class="muted">@ ${escapeHtml(formatShortSha(item.sha))}</span>` : ""}</li>`;
      }).join("")}</ul></details>`);
    }
    if (review.evidenceNotes?.length) parts.push(`<p class="evidence-footnote">检索说明：${escapeHtml(review.evidenceNotes.join("；"))}</p>`);
    if (outdated && review.error?.message) parts.push(`<p class="evidence-footnote error-text">最近一次更新失败：${escapeHtml(review.error.message)}</p>`);
    return `<div class="pane review-pane">${parts.join("")}</div>`;
  }
  if (review.status === "unavailable") {
    parts.push(`<div class="review-empty"><p><strong>AI 分析暂不可用</strong></p><p>${escapeHtml(review.error?.message || "尚未配置 AI 服务。")}</p><p class="small muted">同步快照仍然有效；可以手写回复，或在配置 AI 后重新同步。</p></div>`);
  } else if (review.status === "failed") {
    parts.push(`<div class="review-empty"><p><strong>本次分析失败</strong></p><p>${escapeHtml(review.error?.message || "模型调用失败，未生成分析。")}</p><p class="small muted">原讨论和草稿不受影响；可重新同步重试。</p></div>`);
  } else {
    parts.push(`<div class="review-empty"><p>暂无分析内容。</p></div>`);
  }
  if (review.evidenceNotes?.length) parts.push(`<p class="evidence-footnote">检索说明：${escapeHtml(review.evidenceNotes.join("；"))}</p>`);
  return `<div class="pane review-pane">${parts.join("")}</div>`;
}

function renderOriginal(issue) {
  const comments = Array.isArray(issue.comments) ? issue.comments : [];
  const viewer = String(viewerLogin()).toLowerCase();
  const labels = (issue.labels ?? []).map((label) => `<span class="label-chip">${escapeHtml(label)}</span>`).join("");
  const commentsHtml = comments.length
    ? `<ol class="comments-list">${comments.map((comment) => {
      const login = comment.author?.login ?? "unknown";
      const own = login.toLowerCase() === viewer;
      const url = safeHttpUrl(comment.url);
      const initial = escapeHtml((login || "?").slice(0, 1).toUpperCase());
      return `<li class="comment${own ? " own" : ""}">
        <div class="comment-head"><span class="avatar" aria-hidden="true">${initial}</span><span class="comment-author">@${escapeHtml(login)}</span>${own ? `<span class="you-tag">我</span>` : ""}<time datetime="${escapeAttr(comment.createdAt || "")}" title="北京时间">${escapeHtml(formatBeijing(comment.createdAt, "short"))}</time>${url ? `<a class="comment-link" href="${escapeAttr(url)}" target="_blank" rel="noopener noreferrer">查看</a>` : ""}</div>
        <div class="markdown-body comment-body">${renderMarkdown(comment.body || "（空评论）")}</div>
      </li>`;
    }).join("")}</ol>`
    : `<p class="muted no-comments">还没有评论。</p>`;
  return `<div class="pane original-pane">
    <div class="pane-head"><h3>问题与讨论</h3><span class="pane-meta">${escapeHtml(issue.repository?.fullName ?? "")} · #${escapeHtml(issue.number)}</span></div>
    <div class="issue-byline"><span>@${escapeHtml(issue.author?.login ?? "")}</span><span>${escapeHtml(formatBeijing(issue.createdAt, "short"))} 创建</span>${issue.state ? `<span class="state-chip">${issue.state === "progressing" ? "进行中" : issue.state === "open" ? "开启" : escapeHtml(issue.state)}</span>` : ""}</div>
    ${labels ? `<div class="labels-row">${labels}</div>` : ""}
    <div class="markdown-body issue-description">${issue.body?.trim() ? renderMarkdown(issue.body) : `<p class="muted">没有正文。</p>`}</div>
    <div class="discussion-title"><span>讨论</span><span class="count">${comments.length}</span><span class="discussion-hint">已忽略系统事件</span></div>
    ${commentsHtml}
    <div class="original-foot"><a href="${escapeAttr(safeLink(issue.htmlUrl))}" target="_blank" rel="noopener noreferrer">在 GitCode 查看原帖 ↗</a></div>
  </div>`;
}

/* -------------------------------------------------------------------------- */
/* 渲染：操作反馈、回复框与 Issue 列表                                         */
/* -------------------------------------------------------------------------- */

function renderChanges(changes) {
  if (!changes) return "";
  const blocks = [];
  for (const comment of changes.newComments ?? []) {
    blocks.push(`<div class="dynamic-item"><div class="dynamic-head"><span>@${escapeHtml(comment.author || "")} 新增评论</span><time>${escapeHtml(formatBeijing(comment.createdAt, "short"))}</time></div><div class="markdown-body">${renderMarkdown(comment.body || "")}</div></div>`);
  }
  for (const comment of changes.removedComments ?? []) {
    blocks.push(`<div class="dynamic-item"><div class="dynamic-head"><span>@${escapeHtml(comment.author || "")} 的评论已不可见</span></div><div class="markdown-body muted">${renderMarkdown(comment.body || "")}</div></div>`);
  }
  for (const change of changes.issueChanges ?? []) {
    const label = FIELD_LABELS[change.field] || change.field;
    if (change.field === "body") {
      blocks.push(`<details class="dynamic-item"><summary>正文已变化 · 查看更新后的内容</summary><div class="markdown-body">${renderMarkdown(change.after || "")}</div></details>`);
    } else {
      const show = (value) => Array.isArray(value) ? value.join("、") : typeof value === "object" && value !== null ? JSON.stringify(value) : String(value ?? "无");
      blocks.push(`<div class="dynamic-item"><div class="dynamic-head"><span>${escapeHtml(label)}已变化</span></div><div class="change-values"><span class="before">${escapeHtml(show(change.before))}</span><span>→</span><span class="after">${escapeHtml(show(change.after))}</span></div></div>`);
    }
  }
  return blocks.length ? `<div class="dynamic-changes">${blocks.join("")}</div>` : `<p class="small muted">讨论版本已变化，请查看更新后的原文。</p>`;
}

function renderFeedback(feedback) {
  if (!feedback) return "";
  const icon = feedback.tone === "success" ? "✓" : feedback.tone === "warning" ? "!" : feedback.tone === "error" ? "×" : "i";
  const links = [];
  if (feedback.issueUrl && safeHttpUrl(feedback.issueUrl)) links.push(`<a href="${escapeAttr(safeHttpUrl(feedback.issueUrl))}" target="_blank" rel="noopener noreferrer">打开原帖核对 ↗</a>`);
  if (feedback.commentUrl && safeHttpUrl(feedback.commentUrl)) links.push(`<a href="${escapeAttr(safeHttpUrl(feedback.commentUrl))}" target="_blank" rel="noopener noreferrer">查看新评论 ↗</a>`);
  if (feedback.runId && state.session) links.push(`<a href="${escapeAttr(state.github.runUrl(feedback.runId))}" target="_blank" rel="noopener noreferrer">查看工作流日志 ↗</a>`);
  return `<div class="feedback feedback-${escapeAttr(feedback.tone || "info")}" role="status">
    <span class="feedback-icon" aria-hidden="true">${icon}</span>
    <div class="feedback-content">
      ${feedback.title ? `<strong>${escapeHtml(feedback.title)}</strong>` : ""}
      ${feedback.message ? `<p>${escapeHtml(feedback.message)}</p>` : ""}
      ${feedback.changes ? renderChanges(feedback.changes) : ""}
      ${feedback.sentBody !== undefined && feedback.sentBody !== null ? `<div class="sent-comment"><span class="sent-label">已发布的评论</span><div class="markdown-body">${renderMarkdown(feedback.sentBody)}</div></div>` : ""}
      ${feedback.code === "delivery_unconfirmed" && feedback.requestId ? `<div class="feedback-actions"><button type="button" class="button small-button" data-action="recheck" data-request-id="${escapeAttr(feedback.requestId)}">重新核对</button><span class="small muted">只回查原帖，不会重发评论</span></div>` : ""}
      ${links.length ? `<div class="feedback-links">${links.join("")}</div>` : ""}
    </div>
  </div>`;
}

function renderOperationPanel(key) {
  const parts = [];
  const feedback = state.feedback.get(key);
  if (feedback) parts.push(renderFeedback(feedback));
  const active = trackedFor(key).filter((item) => ["generate", "publish"].includes(item.action));
  const activeIds = new Set();
  for (const tracked of active) {
    const view = trackedView(tracked);
    if (isTerminalStatus(view.status)) continue;
    activeIds.add(tracked.requestId);
    const runId = tracked.runId || view.run?.id;
    const title = tracked.action === "generate" ? "正在生成回复草稿" : "正在发布最终回复";
    parts.push(`<div class="feedback feedback-progress" role="status"><span class="feedback-icon mini-spinner" aria-hidden="true"></span><div class="feedback-content"><strong>${title} · ${escapeHtml(statusLabel(view.status))}</strong><p class="small">${tracked.action === "generate" ? "完成后仅在正文仍未被修改时填入，不会自动发布。" : "按编辑框正文快照提交；结果以原帖评论回执为准。"}${runId && state.session ? ` <a href="${escapeAttr(state.github.runUrl(runId))}" target="_blank" rel="noopener noreferrer">查看运行 ↗</a>` : ""}</p></div></div>`);
  }
  const unresolved = unresolvedPublishRequest(key);
  if (unresolved && unresolved.status === "unknown" && !activeIds.has(unresolved.id) && feedback?.requestId !== unresolved.id) {
    parts.push(renderFeedback({
      tone: "warning",
      title: "上一发布请求待核实",
      message: "评论可能已经发出，但尚未取得确定结果。已暂停重复发送；请先人工核对原帖，再点击「重新核对」只回查结果。",
      code: "delivery_unconfirmed",
      requestId: unresolved.id,
      issueUrl: unresolved.result?.issueUrl || state.data.issues.get(key)?.htmlUrl || ""
    }));
  } else if (unresolved && unresolved.status === "sending" && !activeIds.has(unresolved.id)) {
    parts.push(`<div class="feedback feedback-progress"><span class="feedback-icon mini-spinner" aria-hidden="true"></span><div class="feedback-content"><strong>发布请求正在执行 · ${escapeHtml(statusLabel("sending"))}</strong><p class="small">该 Issue 的发布已锁定，请等待回执，不要重复提交。</p></div></div>`);
  }
  return parts.join("");
}

function composerState(key, summary, issue) {
  const draft = state.session ? ensureDraftEntry(key) : defaultDraft();
  const activeGen = trackedFor(key, "generate").find((item) => !isTerminalStatus(trackedView(item).status));
  const activePub = trackedFor(key, "publish").find((item) => !isTerminalStatus(trackedView(item).status));
  const unresolved = unresolvedPublishRequest(key);
  const stale = isStaleSummary(summary);
  const repoState = repoStateById(summary.repoId);
  let publishDisabledReason = "";
  if (!state.session) publishDisabledReason = "连接 GitHub 后才能发布";
  else if (!draft.body.trim()) publishDisabledReason = "回复正文为空或仅含空白";
  else if (activeGen) publishDisabledReason = "正在生成回复，暂时禁用发布";
  else if (activePub) publishDisabledReason = "评论正在发布中";
  else if (unresolved) publishDisabledReason = unresolved.status === "unknown" ? "存在待核实的发布请求，已暂停重复发送" : "该 Issue 的发布请求正在执行";
  else if (stale || repoState?.accessRevoked) publishDisabledReason = "快照已过期或访问权限已变化，请先刷新同步";
  let generateDisabledReason = "";
  if (!state.session) generateDisabledReason = "连接 GitHub 后才能生成";
  else if (activeGen) generateDisabledReason = "正在生成回复";
  else if (activePub) generateDisabledReason = "正在发布，暂不能生成";
  return {
    draft, activeGen, activePub, unresolved, stale,
    generateDisabled: Boolean(generateDisabledReason), generateDisabledReason,
    publishDisabled: Boolean(publishDisabledReason), publishDisabledReason
  };
}

function renderComposer(key, summary, issue) {
  const cs = composerState(key, summary, issue);
  const connected = Boolean(state.session);
  const login = viewerLogin() || state.session?.user?.login || "";
  const title = issue?.title || summary.title;
  const supplement = state.supplements.get(key) ?? "";
  const generatedLabel = cs.activeGen ? `生成中 · ${statusLabel(trackedView(cs.activeGen).status)}` : "生成";
  const publishLabel = cs.activePub ? `发布中 · ${statusLabel(trackedView(cs.activePub).status)}` : "发布";
  const publishTitle = cs.publishDisabled ? ` title="${escapeAttr(cs.publishDisabledReason)}"` : "";
  const generateTitle = cs.generateDisabled ? ` title="${escapeAttr(cs.generateDisabledReason)}"` : "";
  return `<div class="editor">
    <div class="composer-head">
      <div class="composer-title"><label for="reply-${escapeAttr(key)}">回复</label><span class="composer-target" title="${escapeAttr(`${summary.repository.fullName} · #${summary.number} ${title}`)}">${escapeHtml(summary.repository.fullName)} · #${escapeHtml(summary.number)} ${escapeHtml(title)}</span></div>
      <span class="composer-by">${connected ? `以 @${escapeHtml(login)} 身份发布` : "匿名只读 · 连接 GitHub 后可编辑"}</span>
    </div>
    <textarea id="reply-${escapeAttr(key)}" class="reply-editor" data-role="editor" data-key="${escapeAttr(key)}" rows="4" maxlength="${BOARD_INPUT_LIMITS.draftChars}" placeholder="${connected ? "写下回复，或点击「生成」获取可编辑的草稿" : "匿名只能查看；连接 GitHub 后可以草稿、生成与发布"}" ${connected ? "" : "disabled"} spellcheck="false">${escapeHtml(cs.draft.body)}</textarea>
    <div class="composer-subline"><span class="draft-status" data-role="draft-status" data-key="${escapeAttr(key)}" aria-live="polite">${connected && cs.draft.body.trim() ? escapeHtml(draftStatusText(cs.draft)) : ""}</span></div>
    <details class="supplement" data-key="${escapeAttr(key)}"${state.supplementsOpen.has(key) ? " open" : ""}>
      <summary>补充要求（可选）<span class="supplement-hint">仅用于本次生成，不会公开</span></summary>
      <textarea data-role="supplement" data-key="${escapeAttr(key)}" rows="2" maxlength="${BOARD_INPUT_LIMITS.supplementChars}" placeholder="例如：更简短一些，提醒补充错误日志，不要承诺修复时间" ${connected ? "" : "disabled"}>${escapeHtml(supplement)}</textarea>
    </details>
    <div class="composer-foot"><small>仅发布上方回复框中的内容</small><span class="push"></span>
      <button type="button" class="button" data-action="generate" data-key="${escapeAttr(key)}"${generateTitle} ${cs.generateDisabled ? "disabled" : ""}>${escapeHtml(generatedLabel)}</button>
      <button type="button" class="button primary" data-action="publish" data-key="${escapeAttr(key)}"${publishTitle} ${cs.publishDisabled ? "disabled" : ""}>${escapeHtml(publishLabel)}</button>
    </div>
  </div>`;
}

function cardSummaryHtml(summary, open) {
  const replied = summary.replyState === "replied";
  const draft = draftHasContent(summary);
  const stale = isStaleSummary(summary);
  const repo = summary.repository?.fullName || "";
  return `<button type="button" class="issue-summary" data-action="toggle-issue" data-key="${escapeAttr(summary.key)}" aria-expanded="${open}" aria-controls="panel-${escapeAttr(summary.key)}">
    <span class="summary-row">
      <span class="badge ${replied ? "replied" : "pending"}">${replied ? "已回复" : "待处理"}</span>
      <span class="issue-number">#${escapeHtml(summary.number)}</span>
      <strong class="issue-title">${escapeHtml(summary.title)}</strong>
      <span class="summary-flags">${draft ? `<span class="flag-draft">有草稿</span>` : ""}${stale ? `<span class="flag-stale">快照过期</span>` : ""}</span>
      <span class="summary-right">${escapeHtml(repo)} <span class="summary-dot">·</span> ${escapeHtml(formatBeijing(summary.updatedAt, "short"))}</span>
      <span class="chevron" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M6 3.5L10.5 8L6 12.5"/></svg></span>
    </span>
    <span class="summary-meta"><span>${escapeHtml(repo)}</span><span>@${escapeHtml(summary.author?.login ?? "")}</span><span>${Number(summary.commentCount ?? 0)} 条评论</span>${summary.issueType ? `<span class="type-chip">${escapeHtml(summary.issueType)}</span>` : ""}${(summary.labels ?? []).filter((label) => label !== summary.issueType).slice(0, 3).map((label) => `<span class="label-chip subtle">${escapeHtml(label)}</span>`).join("")}</span>
  </button>`;
}

function renderIssuePanelBody(summary) {
  const key = summary.key;
  if (state.data.issueErrors.has(key)) {
    return `<div class="panel-state error-state"><p>${escapeHtml(state.data.issueErrors.get(key))}</p><button type="button" class="button small-button" data-action="retry-issue" data-key="${escapeAttr(key)}">重试</button></div>`;
  }
  const issue = state.data.issues.get(key);
  if (!issue) {
    return `<div class="panel-state"><span class="mini-spinner" aria-hidden="true"></span> 正在载入原文、讨论与 AI 分析…</div>`;
  }
  const review = state.data.reviews.get(key) ?? null;
  const operation = renderOperationPanel(key);
  return `<div class="issue-panel-inner">
    <div class="duo">${renderOriginal(issue)}${renderReview(issue, review)}</div>
    <p class="public-data-note" role="note"><strong>公开范围提示</strong> 分析仅用于看板展示，不会自动填入回复框或发送到 GitCode。分析和生成稿保存在 GitHub 仓库的 <code>data</code> 分支，公开仓库的任何读者均可查看；删除文件后历史提交仍可能保留旧内容。</p>
    ${operation ? `<div class="operation-panel" data-operation-key="${escapeAttr(key)}">${operation}</div>` : `<div class="operation-panel is-empty" data-operation-key="${escapeAttr(key)}"></div>`}
    ${renderComposer(key, summary, issue)}
  </div>`;
}

function renderContent() {
  const root = $("#content");
  const end = $("#end-note");
  const activeBefore = document.activeElement;
  const focusRole = activeBefore?.dataset?.role;
  const focusKey = activeBefore?.dataset?.key;
  const selectionStart = focusRole === "editor" || focusRole === "supplement" ? activeBefore.selectionStart : null;
  const selectionEnd = focusRole === "editor" || focusRole === "supplement" ? activeBefore.selectionEnd : null;

  if (!state.board) {
    root.innerHTML = `<div class="state-card"><div class="empty-icon">⌂</div><h2>无法识别看板仓库</h2><p>${escapeHtml(state.boardError)}</p><p class="small muted">例如：通过 <code>https://&lt;用户名&gt;.github.io/&lt;看板仓库&gt;/</code> 打开，或编辑 <code>site-config.js</code>。</p></div>`;
    end.hidden = true;
    return;
  }
  if (state.data.loading && !state.data.loaded) {
    root.innerHTML = `<div class="state-card loading-state"><span class="mini-spinner" aria-hidden="true"></span><div><strong>正在读取公开看板</strong><p>第一次读取可能需要几秒，匿名访问无需令牌。</p></div></div>`;
    end.hidden = true;
    return;
  }
  if (state.data.fatalError) {
    root.innerHTML = `<div class="state-card error-state"><div class="empty-icon">!</div><h2>暂时无法读取看板</h2><p>${escapeHtml(state.data.fatalError)}</p><button type="button" class="button" data-action="retry-load">重新读取</button></div>`;
    end.hidden = true;
    return;
  }
  const repos = enabledRepos();
  if (!state.data.config) {
    root.innerHTML = `<div class="state-card"><div class="empty-icon">◌</div><h2>还没有配置 GitCode 仓库</h2><p>${state.session ? "连接成功。请先添加要跟踪的公开 GitCode 仓库，保存后会校验权限并执行首次同步。" : "这是一个公开只读工作台。连接 GitHub 后，可以配置仓库、生成和发布回复。"}</p>
      <button type="button" class="button primary" data-action="${state.session ? "open-settings" : "open-connect"}">${state.session ? "配置仓库" : "连接 GitHub"}</button>
      <p class="small muted">首次配置由看板仓库的 GitHub Actions 完成；不需要 GitCode 或 AI 密钥输入到页面。</p></div>`;
    end.hidden = true;
    return;
  }
  if (!repos.length) {
    root.innerHTML = `<div class="state-card"><div class="empty-icon">◌</div><h2>没有已启用的仓库</h2><p>${state.session ? "在仓库设置中添加或启用至少一个公开 GitCode 仓库后，即可开始同步。" : "看板当前没有启用的仓库。连接仓库所有者账号后可修改设置。"}</p>${state.session ? `<button type="button" class="button primary" data-action="open-settings">打开仓库设置</button>` : ""}</div>`;
    end.hidden = true;
    return;
  }
  const visible = filteredIssues();
  if (!visible.length) {
    end.hidden = true;
    if (issueSummaries().length === 0) {
      const index = state.data.index;
      if (!index || !index.lastAttemptAt) {
        root.innerHTML = `<div class="state-card"><div class="empty-icon">↻</div><h2>尚未同步</h2><p>仓库设置已就绪，但还没有同步过 Issue。${state.session ? "点击「立即刷新」开始读取指派给你的条目。" : "请等待仓库所有者完成首次同步。"}</p>${state.session ? `<button type="button" class="button primary" data-action="refresh-all">立即刷新</button>` : ""}</div>`;
      } else if (["failed", "partial"].includes(index.overallStatus)) {
        const reason = index.lastSyncError?.message || "GitHub Actions 没有返回成功结果";
        root.innerHTML = `<div class="state-card error-state"><div class="empty-icon">!</div><h2>同步失败或未完整完成</h2><p>${escapeHtml(reason)}</p><p class="small muted">上次成功同步：${escapeHtml(formatBeijing(index.lastSuccessfulSyncAt || index.syncedAt || null, "full"))}（北京时间）</p>${state.session ? `<button type="button" class="button" data-action="refresh-all">重试刷新</button>` : ""}</div>`;
      } else {
        root.innerHTML = `<div class="state-card"><div class="empty-icon">✓</div><h2>暂无指派给你的待处理 Issue</h2><p>已完整读取当前开启与进行中的指派列表。被关闭、拒绝、转派或设为保密的条目不会出现在这里。</p><p class="small muted">上次成功同步：${escapeHtml(formatBeijing(index.lastSuccessfulSyncAt || index.syncedAt, "full"))}（北京时间）</p></div>`;
      }
    } else {
      root.innerHTML = `<div class="state-card compact"><div class="empty-icon">⌕</div><h2>没有符合筛选条件的 Issue</h2><p>当前仓库、状态、草稿或搜索条件组合下没有结果。搜索和筛选不会改变工作流数据。</p><button type="button" class="button" data-action="clear-filters">清除全部筛选</button></div>`;
    }
    return;
  }

  const visibleKeys = new Set(visible.map((item) => item.key));
  let effectiveOpenKey;
  if (state.openKey === "__none__") {
    effectiveOpenKey = null;
  } else if (visibleKeys.has(state.openKey)) {
    effectiveOpenKey = state.openKey;
  } else {
    effectiveOpenKey = visible[0].key;
    state.openKey = effectiveOpenKey;
  }
  end.hidden = false;

  root.innerHTML = visible.map((summary) => {
    const open = summary.key === effectiveOpenKey;
    const replied = summary.replyState === "replied";
    return `<article class="issue-card${open ? " open" : ""}${replied ? " done" : ""}${isStaleSummary(summary) ? " stale" : ""}" data-key="${escapeAttr(summary.key)}">
      ${cardSummaryHtml(summary, open)}
      <div class="issue-panel" id="panel-${escapeAttr(summary.key)}"${open ? "" : " hidden"}>${open ? renderIssuePanelBody(summary) : ""}</div>
    </article>`;
  }).join("");
  if (effectiveOpenKey && !state.data.issues.has(effectiveOpenKey) && !state.data.issueLoading.has(effectiveOpenKey) && !state.data.issueErrors.has(effectiveOpenKey)) {
    void ensureIssueLoaded(effectiveOpenKey);
  }
  if (focusRole && focusKey) {
    const next = root.querySelector(`[data-role="${focusRole}"][data-key="${CSS.escape(focusKey)}"]`);
    if (next && !next.disabled) {
      next.focus({ preventScroll: true });
      if (selectionStart !== null && typeof next.setSelectionRange === "function") {
        try { next.setSelectionRange(selectionStart, selectionEnd); } catch { /* non-text input */ }
      }
    }
  }
}

function renderAll() {
  renderSidebar();
  renderHeader();
  renderFilterBar();
  renderContent();
  renderGlobalNotice();
}

function updateCountsOnly() {
  renderSidebar();
  renderFilterControls();
  renderHeader();
  renderContent();
}

/* -------------------------------------------------------------------------- */
/* 数据读取与缓存                                                              */
/* -------------------------------------------------------------------------- */

function cacheBustedForNewData() {
  state.data.epoch = (state.data.epoch ?? 0) + 1;
  state.data.issues.clear();
  state.data.reviews.clear();
  state.data.reviewsLoaded.clear();
  state.data.issueErrors.clear();
  state.data.issueLoading.clear();
}

async function readBoardData() {
  const client = state.github;
  const [configFile, indexFile, requestsFile] = await Promise.all([
    client.readDataFile("config/repos.json"),
    client.readDataFile("index.json"),
    client.readDataFile("requests/index.json")
  ]);
  return {
    config: configFile?.value ?? null,
    index: indexFile?.value ?? null,
    requestsIndex: requestsFile?.value ?? { version: 1, updatedAt: null, requests: [] }
  };
}

async function loadInitialData(options = {}) {
  const preserve = Boolean(options.preserve);
  if (!state.board) {
    state.data.loading = false;
    state.data.loaded = true;
    renderAll();
    return;
  }
  if (!preserve || !state.data.loaded) {
    state.data.loading = true;
    state.data.fatalError = null;
    renderAll();
  }
  try {
    const data = await readBoardData();
    state.data.config = data.config;
    state.data.index = data.index;
    state.data.requestsIndex = data.requestsIndex;
    state.data.fatalError = null;
    state.data.loading = false;
    state.data.loaded = true;
    const repos = enabledRepos();
    if (state.filters.repoId !== "all" && !repos.some((repo) => String(repo.id) === String(state.filters.repoId))) state.filters.repoId = "all";
    if (!["all", ...repos.map((repo) => String(repo.id))].includes(state.refreshScope)) state.refreshScope = "all";
    if (state.openKey && !summaryByKey(state.openKey)) state.openKey = null;
    cacheBustedForNewData();
    if (state.session) {
      hydrateDraftsFromLocal();
      mergeRecoveredTracked();
    }
    renderAll();
    if (state.openKey) void ensureIssueLoaded(state.openKey);
    ensurePolling();
  } catch (error) {
    if (error instanceof GitHubRequestError && error.status === 401 && state.session) {
      expireSession();
      return;
    }
    state.data.loading = false;
    state.data.loaded = preserve ? state.data.loaded : true;
    if (preserve && state.data.loaded) throw error;
    state.data.fatalError = error?.message || "读取公开看板数据失败";
    state.data.fatalErrorCode = error?.code ?? "";
    renderAll();
  }
}

async function refreshData(options = {}) {
  try {
    const data = await readBoardData();
    state.data.config = data.config;
    state.data.index = data.index;
    state.data.requestsIndex = data.requestsIndex;
    state.data.fatalError = null;
    const repos = enabledRepos();
    if (state.filters.repoId !== "all" && !repos.some((repo) => String(repo.id) === String(state.filters.repoId))) state.filters.repoId = "all";
    if (!["all", ...repos.map((repo) => String(repo.id))].includes(state.refreshScope)) state.refreshScope = "all";
    if (state.openKey && !summaryByKey(state.openKey)) state.openKey = null;
    cacheBustedForNewData();
    if (state.session) {
      for (const summary of issueSummaries()) ensureDraftEntry(summary.key);
      mergeRecoveredTracked();
    }
    renderAll();
    if (state.openKey) void ensureIssueLoaded(state.openKey);
  } catch (error) {
    if (!options.silent) handleError(error, "刷新看板数据失败");
    else throw error;
  }
}

async function ensureIssueLoaded(key, force = false) {
  if (!state.board) return;
  if (!force && (state.data.issues.has(key) || state.data.reviewsLoaded.has(key))) return;
  if (state.data.issueLoading.has(key)) return;
  const epoch = state.data.epoch ?? 0;
  state.data.issueLoading.add(key);
  state.data.issueErrors.delete(key);
  try {
    const [issueFile, reviewFile] = await Promise.all([
      state.github.readDataFile(`issues/${key}.json`),
      state.github.readDataFile(`reviews/${key}.json`)
    ]);
    if (epoch !== (state.data.epoch ?? 0)) return;
    if (!issueFile?.value) {
      state.data.issueErrors.set(key, "找不到该 Issue 的快照，可能已被移出；请刷新列表。");
    } else {
      state.data.issues.set(key, issueFile.value);
      state.data.reviews.set(key, reviewFile?.value ?? null);
      state.data.reviewsLoaded.add(key);
    }
  } catch (error) {
    if (epoch !== (state.data.epoch ?? 0)) return;
    if (error instanceof GitHubRequestError && error.status === 401 && state.session) {
      expireSession();
      return;
    }
    state.data.issueErrors.set(key, `读取原文与分析失败：${error?.message || "未知错误"}`);
  } finally {
    if (epoch === (state.data.epoch ?? 0)) state.data.issueLoading.delete(key);
  }
  if (epoch !== (state.data.epoch ?? 0)) return;
  if (state.session && state.openKey === key) void hydrateGeneratedDraft(key);
  renderContent();
}

async function hydrateGeneratedDraft(key) {
  if (!state.session || !state.store) return;
  const entry = ensureDraftEntry(key);
  if (entry.local || entry.remoteChecked) return;
  entry.remoteChecked = true;
  const request = latestGeneratedRequest(key);
  if (!request) return;
  const revisionAtStart = state.revisions.get(key) ?? 0;
  try {
    const file = await state.github.readDataFile(request.result.draftPath);
    const body = file?.value?.body;
    if (typeof body !== "string" || !body.trim()) return;
    const current = ensureDraftEntry(key);
    if (current.local || current.body || (state.revisions.get(key) ?? 0) !== revisionAtStart) return;
    current.body = body;
    current.local = true;
    current.status = "generated";
    current.savedAt = nowIso();
    current.generatedRequestId = request.id;
    const saved = state.store.writeDraft(key, { body, updatedAt: current.savedAt, generatedRequestId: request.id });
    if (!saved) {
      current.status = "error";
      current.savedMessage = "读取到生成稿，但浏览器无法自动保存；输入框仍保留该内容";
    }
    bumpRevision(key);
    if (state.openKey === key) renderContent();
  } catch {
    // 读取生成稿失败不阻塞手工编辑；正文仍为空。
  }
}

/* -------------------------------------------------------------------------- */
/* 草稿编辑、生成与发布                                                        */
/* -------------------------------------------------------------------------- */

function persistCurrentDraft(key, extra = {}) {
  const entry = state.session ? ensureDraftEntry(key) : null;
  if (!entry || !state.store) return false;
  const savedAt = nowIso();
  const ok = state.store.writeDraft(key, {
    body: entry.body,
    updatedAt: savedAt,
    generatedRequestId: extra.generatedRequestId ?? entry.generatedRequestId,
    sentRequestId: extra.sentRequestId ?? entry.sentRequestId
  });
  entry.local = true;
  if (ok) {
    entry.status = entry.body.trim() ? (extra.generatedRequestId ? "generated" : "saved") : "saved-empty";
    entry.savedAt = savedAt;
    entry.savedMessage = "";
  } else {
    entry.status = "error";
    entry.savedMessage = "保存失败：浏览器存储不可用，输入仍保留在当前页面";
  }
  if (extra.generatedRequestId) entry.generatedRequestId = extra.generatedRequestId;
  if (extra.sentRequestId) entry.sentRequestId = extra.sentRequestId;
  return ok;
}

function onEditorInput(event) {
  const area = event.target.closest?.('[data-role="editor"]');
  if (!area) return;
  const key = area.dataset.key;
  if (!state.session) return;
  const entry = ensureDraftEntry(key);
  entry.body = area.value;
  bumpRevision(key);
  persistCurrentDraft(key);
  const status = $(`[data-role="draft-status"][data-key="${CSS.escape(key)}"]`);
  if (status) status.textContent = entry.body.trim() ? draftStatusText(entry) : entry.status === "error" ? entry.savedMessage : "";
  updateComposerButtonsOnly(key);
  renderSidebar();
  renderFilterControls();
  renderHeader();
}

function updateComposerButtonsOnly(key) {
  const summary = summaryByKey(key);
  if (!summary) return;
  const cs = composerState(key, summary, state.data.issues.get(key));
  const card = $(`.issue-card[data-key="${CSS.escape(key)}"]`);
  if (!card) return;
  const gen = card.querySelector('[data-action="generate"]');
  const pub = card.querySelector('[data-action="publish"]');
  if (gen) {
    gen.disabled = cs.generateDisabled;
    gen.title = cs.generateDisabled ? cs.generateDisabledReason : "";
    gen.textContent = cs.activeGen ? `生成中 · ${statusLabel(trackedView(cs.activeGen).status)}` : "生成";
  }
  if (pub) {
    pub.disabled = cs.publishDisabled;
    pub.title = cs.publishDisabled ? cs.publishDisabledReason : "";
    pub.textContent = cs.activePub ? `发布中 · ${statusLabel(trackedView(cs.activePub).status)}` : "发布";
  }
}

function updateOperationPanel(key) {
  const summary = summaryByKey(key);
  const card = $(`.issue-card[data-key="${CSS.escape(key)}"]`);
  if (!card || !summary) return;
  let panel = card.querySelector(".operation-panel");
  if (!panel) {
    const inner = card.querySelector(".issue-panel-inner");
    if (!inner) return;
    panel = document.createElement("div");
    panel.className = "operation-panel";
    panel.dataset.operationKey = key;
    const editor = inner.querySelector(".editor");
    inner.insertBefore(panel, editor);
  }
  const html = renderOperationPanel(key);
  panel.innerHTML = html;
  panel.classList.toggle("is-empty", !html);
}

function showConfirm(title, message, confirmText = "确认") {
  const dialog = $("#confirm-dialog");
  $("#confirm-title").textContent = title;
  $("#confirm-message").textContent = message;
  $("#confirm-ok").textContent = confirmText;
  return new Promise((resolve) => {
    state.confirmResolver = resolve;
    dialog.showModal();
  });
}

function resolveConfirm(value) {
  const dialog = $("#confirm-dialog");
  if (dialog.open) dialog.close();
  const resolve = state.confirmResolver;
  state.confirmResolver = null;
  if (resolve) resolve(value);
}

async function dispatchTracked({ action, inputs, key = null, extra = {} }) {
  if (!state.session) {
    openConnectForm();
    return { ok: false, error: "未连接 GitHub" };
  }
  const requestId = makeRequestId();
  const tracked = {
    requestId,
    action,
    workflow: WORKFLOW_FOR_ACTION[action],
    key,
    runId: null,
    createdAt: nowIso(),
    dispatching: true,
    ...extra
  };
  state.tracked.set(requestId, tracked);
  persistTracked();
  renderSyncProgress();
  renderHeader();
  try {
    await state.github.dispatchWorkflow(tracked.workflow, { request_id: requestId, ...inputs });
    tracked.dispatching = false;
    persistTracked();
    ensurePolling();
    return { ok: true, requestId, tracked };
  } catch (error) {
    state.tracked.delete(requestId);
    persistTracked();
    renderSyncProgress();
    renderHeader();
    if (error instanceof GitHubRequestError && error.status === 401) {
      expireSession();
    }
    return { ok: false, error: error?.message || "触发 GitHub Actions 失败" };
  }
}

async function onGenerateClick(key) {
  if (!state.session) return;
  const summary = summaryByKey(key);
  const issue = state.data.issues.get(key);
  if (!summary || !issue) return;
  const cs = composerState(key, summary, issue);
  if (cs.generateDisabled || cs.activeGen) return;
  if (cs.draft.body.trim()) {
    const ok = await showConfirm("用 AI 生成稿覆盖当前正文？", "当前回复框里已有内容。继续生成会在结果返回时替换它；如果生成期间你继续输入，新输入不会被覆盖。", "继续生成");
    if (!ok) return;
  }
  const supplement = (state.supplements.get(key) ?? "").trim();
  if (supplement.length > BOARD_INPUT_LIMITS.supplementChars) {
    state.feedback.set(key, { tone: "error", title: "补充要求过长", message: `请控制在 ${BOARD_INPUT_LIMITS.supplementChars} 字符以内。` });
    updateOperationPanel(key);
    return;
  }
  state.feedback.delete(key);
  const baselineRevision = state.revisions.get(key) ?? 0;
  const result = await dispatchTracked({
    action: "generate",
    key,
    inputs: { issue_key: key, expected_version: issue.discussionVersion, supplement },
    extra: { baselineBody: cs.draft.body, baselineRevision, targetVersion: issue.discussionVersion, supplement }
  });
  if (!result.ok) {
    state.feedback.set(key, { tone: "error", title: "生成任务未能启动", message: result.error });
    updateOperationPanel(key);
    updateComposerButtonsOnly(key);
    return;
  }
  updateOperationPanel(key);
  updateComposerButtonsOnly(key);
  renderSyncProgress();
  renderHeader();
}

async function onPublishClick(key) {
  if (!state.session) return;
  const summary = summaryByKey(key);
  const issue = state.data.issues.get(key);
  if (!summary || !issue) return;
  const cs = composerState(key, summary, issue);
  if (cs.publishDisabled || cs.activePub) return;
  const bodySnapshot = cs.draft.body;
  state.feedback.delete(key);
  const result = await dispatchTracked({
    action: "publish",
    key,
    inputs: { issue_key: key, expected_version: issue.discussionVersion, body: bodySnapshot },
    extra: { targetVersion: issue.discussionVersion, sentBody: bodySnapshot, bodyHash: null }
  });
  if (!result.ok) {
    state.feedback.set(key, { tone: "error", title: "发布任务未能启动", message: result.error });
    updateOperationPanel(key);
    updateComposerButtonsOnly(key);
    renderSyncProgress();
    renderHeader();
    return;
  }
  updateOperationPanel(key);
  updateComposerButtonsOnly(key);
  renderSyncProgress();
  renderHeader();
}

/* -------------------------------------------------------------------------- */
/* 请求跟踪、回执处理与轮询                                                    */
/* -------------------------------------------------------------------------- */

function mergeRecoveredTracked() {
  if (!state.session || !state.store) return;
  for (const saved of state.store.readTracked()) {
    if (!saved || !isValidRequestId(saved.requestId) || !WORKFLOW_FOR_ACTION[saved.action]) continue;
    if (!state.tracked.has(saved.requestId)) {
      state.tracked.set(saved.requestId, {
        ...saved,
        workflow: saved.workflow || WORKFLOW_FOR_ACTION[saved.action],
        dispatching: false,
        recovered: true
      });
    }
  }
  const actorId = String(state.session.user.id);
  for (const record of state.data.requestsIndex?.requests ?? []) {
    if (String(record.actor?.id ?? "") !== actorId) continue;
    if (!["running", "sending"].includes(record.status)) continue;
    if (!WORKFLOW_FOR_ACTION[record.action] || state.tracked.has(record.id)) continue;
    state.tracked.set(record.id, {
      requestId: record.id,
      action: record.action,
      workflow: WORKFLOW_FOR_ACTION[record.action],
      key: record.target?.key ?? null,
      runId: record.runId ? String(record.runId) : null,
      createdAt: record.createdAt,
      recovered: true,
      dispatching: false
    });
  }
  persistTracked();
  renderSyncProgress();
}

function ensurePolling() {
  if (state.pollTimer || state.pollBusy) return;
  if (!state.session || !state.tracked.size) return;
  state.pollTimer = setTimeout(() => {
    state.pollTimer = null;
    void pollOnce();
  }, 350);
}

function stopPolling() {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

async function findRunForTracked(tracked) {
  let runs;
  try {
    runs = await state.github.listWorkflowRuns(tracked.workflow);
  } catch (error) {
    if (error instanceof GitHubRequestError && error.status === 401) throw error;
    return null;
  }
  const matches = runs.filter((run) => String(run.display_title ?? run.name ?? "").includes(tracked.requestId));
  matches.sort((a, b) => Number(b.id) - Number(a.id));
  const run = matches[0];
  if (run) {
    tracked.runId = String(run.id);
    state.runCache.set(tracked.runId, run);
    persistTracked();
    return run;
  }
  return null;
}

async function pollOnce() {
  if (state.pollBusy || !state.session) return;
  state.pollBusy = true;
  let shouldRender = false;
  try {
    const requestsFile = await state.github.readDataFile("requests/index.json");
    const nextIndex = requestsFile?.value ?? { version: 1, updatedAt: null, requests: [] };
    if (JSON.stringify(nextIndex) !== JSON.stringify(state.data.requestsIndex)) {
      state.data.requestsIndex = nextIndex;
      shouldRender = true;
    }
    for (const tracked of [...state.tracked.values()]) {
      if (!state.tracked.has(tracked.requestId)) continue;
      const isIgnoredRecheckRecord = (candidate) => Boolean(tracked.rechecking && candidate && candidate.updatedAt === tracked.previousUpdatedAt);
      const indexRecord = latestRequest((item) => item.id === tracked.requestId);
      let record = isIgnoredRecheckRecord(indexRecord) ? null : indexRecord;
      if (!indexRecord) {
        // 回执索引每 200 条会裁剪；直接按请求编号再查一次，避免长任务回执被挤出索引。
        try {
          const detail = await state.github.readDataFile(`requests/${tracked.requestId}.json`);
          if (detail?.value && !isIgnoredRecheckRecord(detail.value)) record = detail.value;
        } catch (error) {
          if (error instanceof GitHubRequestError && error.status === 401) throw error;
        }
      }
      if (record && isTerminalStatus(record.status)) {
        await processTerminalRequest(tracked, record);
        shouldRender = true;
        continue;
      }
      if (record?.runId && !tracked.runId) {
        tracked.runId = String(record.runId);
        persistTracked();
      }
      if (!tracked.runId) {
        const found = await findRunForTracked(tracked);
        if (found) shouldRender = true;
      }
      if (tracked.runId) {
        let run;
        try {
          run = await state.github.getWorkflowRun(tracked.runId);
        } catch (error) {
          if (error instanceof GitHubRequestError && error.status === 401) throw error;
          continue;
        }
        const before = JSON.stringify(state.runCache.get(tracked.runId) ?? null);
        state.runCache.set(tracked.runId, run);
        if (JSON.stringify(run) !== before) shouldRender = true;
        if (run?.status === "completed") {
          if (!record) {
            try {
              const detail = await state.github.readDataFile(`requests/${tracked.requestId}.json`);
              if (detail?.value && !isIgnoredRecheckRecord(detail.value)) record = detail.value;
            } catch { /* the synthetic failure below is safe and does not resend */ }
          }
          if (record && isTerminalStatus(record.status)) {
            await processTerminalRequest(tracked, record);
            shouldRender = true;
            continue;
          }
          const okConclusion = ["success", "neutral", "skipped"].includes(run.conclusion);
          if (!record && isIgnoredRecheckRecord(indexRecord) && okConclusion) {
            // 重跑刚成功、回执索引尚未刷新时多等一轮，避免把上一次的待核实状态误当作新结果。
            continue;
          }
          const synthetic = {
            id: tracked.requestId,
            action: tracked.action,
            status: okConclusion ? "failed" : "failed",
            target: tracked.key ? { key: tracked.key } : null,
            result: null,
            summary: okConclusion ? "工作流已完成，但没有找到请求回执" : `工作流执行${run.conclusion === "cancelled" ? "已取消" : "失败"}，未写入请求回执`,
            error: {
              code: "workflow_failed",
              message: okConclusion
                ? "GitHub Actions 已完成，但仓库中没有找到对应的请求回执。请查看工作流日志确认配置与权限。"
                : "GitHub Actions 未成功完成，仓库中没有写入请求回执。请打开运行日志检查操作者 ID、令牌权限或工作流错误；本次没有自动重发。"
            },
            runId: tracked.runId
          };
          await processTerminalRequest(tracked, synthetic);
          shouldRender = true;
        }
      }
    }
  } catch (error) {
    if (error instanceof GitHubRequestError && error.status === 401) {
      expireSession();
      return;
    }
    // 轮询的临时网络错误不打断编辑；保留待查编号，下一轮继续。
    state.pollError = error?.message || "";
  } finally {
    state.pollBusy = false;
    if (shouldRender && state.session) {
      // 轮询只更新进度与按钮状态，不重建正文区域，避免打断正在进行的输入或输入法组合。
      renderSidebar();
      renderHeader();
      renderFilterControls();
      renderGlobalNotice();
      const keys = new Set([...state.tracked.values()].map((item) => item.key).filter(Boolean));
      if (state.openKey && state.openKey !== "__none__") keys.add(state.openKey);
      for (const key of keys) {
        updateOperationPanel(key);
        updateComposerButtonsOnly(key);
      }
    }
    if (state.session && state.tracked.size) ensurePolling();
  }
}

function dismissTracked(tracked) {
  state.tracked.delete(tracked.requestId);
  persistTracked();
  renderSyncProgress();
}

async function processTerminalRequest(tracked, record) {
  if (state.processed.has(tracked.requestId)) {
    dismissTracked(tracked);
    return;
  }
  state.processed.add(tracked.requestId);
  dismissTracked(tracked);
  try {
    if (tracked.action === "generate") await handleGenerateTerminal(tracked, record);
    else if (tracked.action === "publish") await handlePublishTerminal(tracked, record);
    else if (tracked.action === "sync") await handleSyncTerminal(tracked, record);
    else if (tracked.action === "configure") await handleConfigureTerminal(tracked, record);
  } catch (error) {
    if (error instanceof GitHubRequestError && error.status === 401) {
      expireSession();
      return;
    }
    if (tracked.key) {
      state.feedback.set(tracked.key, {
        tone: "error",
        title: `${actionLabel(tracked.action)}已完成，但读取结果失败`,
        message: `${record.summary || record.error?.message || ""} ${error?.message || ""}`.trim(),
        runId: record.runId || tracked.runId
      });
    } else {
      setGlobalNotice({ tone: "error", title: `${actionLabel(tracked.action)}结果读取失败`, lines: [error?.message || "未知错误"] });
    }
    renderAll();
  }
  updateComposerButtonsOnly(tracked.key);
  updateOperationPanel(tracked.key);
  ensurePolling();
}

async function handleGenerateTerminal(tracked, record) {
  const key = record.target?.key || tracked.key;
  const result = record.result || {};
  if (record.status === "succeeded") {
    const file = result.draftPath ? await state.github.readDataFile(result.draftPath) : null;
    const body = file?.value?.body;
    if (typeof body !== "string" || !body.trim()) {
      state.feedback.set(key, { tone: "error", title: "生成成功，但未能读取草稿", message: "草稿文件缺失或为空；原稿已保留，可重新生成。", runId: record.runId || tracked.runId });
      renderAll();
      return;
    }
    const entry = ensureDraftEntry(key);
    const revision = state.revisions.get(key) ?? 0;
    const targetMatches = key === tracked.key;
    const baselineMatches = targetMatches && (tracked.baselineRevision !== undefined
      ? (tracked.recovered ? entry.body === tracked.baselineBody : revision === tracked.baselineRevision && entry.body === tracked.baselineBody)
      : !entry.local && !entry.body.trim());
    if (baselineMatches) {
      entry.body = body;
      bumpRevision(key);
      const saved = persistCurrentDraft(key, { generatedRequestId: tracked.requestId });
      if (saved) entry.status = "generated";
      state.feedback.set(key, saved
        ? { tone: "success", title: "生成稿已填入", message: "可以继续修改；只有点击「发布」才会发送到 GitCode。" }
        : { tone: "warning", title: "生成稿已填入，但自动保存失败", message: "输入仍保留在当前页面。请检查浏览器是否禁用了本地存储；不要关闭页面，复制正文以保留。" });
    } else {
      state.feedback.set(key, {
        tone: "warning",
        title: "生成稿已保存，但未覆盖当前草稿",
        message: "生成期间正文有新的输入，或目标已变化。你的当前草稿保持不变；可在需要时重新生成。",
        runId: record.runId || tracked.runId
      });
      toast("生成稿未覆盖你在生成期间的新输入", "warning");
    }
  } else if (record.status === "stale") {
    state.feedback.set(key, { tone: "warning", title: "Issue 已有更新，本次未采用生成结果", message: record.error?.message || "请刷新后重新生成。", runId: record.runId || tracked.runId });
    await refreshData({ silent: true });
  } else {
    state.feedback.set(key, {
      tone: "error",
      title: "生成失败，原稿已保留",
      message: record.error?.message || "AI 服务不可用或未配置。仍可继续手写回复，或稍后重新生成。",
      runId: record.runId || tracked.runId
    });
  }
  renderAll();
}

async function handlePublishTerminal(tracked, record) {
  const key = record.target?.key || tracked.key;
  const result = record.result || {};
  if (record.status === "succeeded") {
    let sentBody = typeof tracked.sentBody === "string" ? tracked.sentBody : null;
    if (sentBody === null) {
      try {
        const detail = await state.github.readDataFile(`requests/${tracked.requestId}.json`);
        if (typeof detail?.value?.body === "string") sentBody = detail.value.body;
      } catch { /* body is only needed for clearing the local draft */ }
    }
    let cleared = false;
    const entry = ensureDraftEntry(key);
    if (sentBody !== null && entry.body === sentBody) {
      entry.body = "";
      entry.generatedRequestId = null;
      bumpRevision(key);
      persistCurrentDraft(key, { sentRequestId: tracked.requestId });
      cleared = true;
    }
    state.feedback.set(key, {
      tone: "success",
      title: "回复已发布到 GitCode",
      message: cleared
        ? "评论已成功发送，编辑框已清空；之后的新编辑会继续保留。"
        : "评论已成功发送。发布期间你继续编辑的正文没有被清空，已保留为新草稿。",
      commentUrl: result.commentUrl || "",
      issueUrl: result.issueUrl || state.data.issues.get(key)?.htmlUrl || "",
      sentBody,
      requestId: tracked.requestId,
      runId: record.runId || tracked.runId
    });
    await refreshData({ silent: true });
  } else if (record.status === "unknown") {
    state.feedback.set(key, {
      tone: "warning",
      title: "评论状态待核实，已暂停重复发送",
      message: result.message || record.error?.message || "评论可能已经发出，但未取得确定结果。请先人工核对原帖。",
      code: "delivery_unconfirmed",
      requestId: tracked.requestId,
      issueUrl: result.issueUrl || state.data.issues.get(key)?.htmlUrl || "",
      runId: record.runId || tracked.runId
    });
    await refreshData({ silent: true });
  } else if (record.status === "stale") {
    const changeSummary = result.changes
      ? `新增 ${result.changes.newComments?.length ?? 0} 条评论，${result.changes.issueChanges?.length ?? 0} 项内容变化。`
      : "";
    state.feedback.set(key, {
      tone: "warning",
      title: "发布前发现新动态，本次未发送",
      message: `${record.error?.message || result.message || "请查看下面的新增内容，草稿已保留。"} ${changeSummary}`.trim(),
      code: "discussion_changed",
      changes: result.changes,
      requestId: tracked.requestId,
      runId: record.runId || tracked.runId
    });
    await refreshData({ silent: true });
  } else if (record.status === "blocked") {
    state.feedback.set(key, {
      tone: "error",
      title: "发布已阻止",
      message: record.error?.message || result.message || "当前状态不允许发布。",
      code: result.reason || record.error?.code || "blocked",
      issueUrl: state.data.issues.get(key)?.htmlUrl || "",
      runId: record.runId || tracked.runId
    });
    if (["target_not_found", "target_disabled", "target_forbidden", "not_eligible", "discussion_changed"].includes(result.reason)) {
      await refreshData({ silent: true });
    }
  } else {
    state.feedback.set(key, {
      tone: "error",
      title: "发布失败，草稿已保留",
      message: record.error?.message || "GitCode 拒绝了评论请求；恢复权限或稍后可重新发布。",
      runId: record.runId || tracked.runId
    });
    await refreshData({ silent: true });
  }
  renderAll();
}

function syncResultLines(result, record) {
  const lines = [];
  const sync = result?.sync;
  const analysis = result?.analysis;
  if (sync) {
    lines.push(`快照：新增 ${sync.newCount ?? 0} · 更新 ${sync.updatedCount ?? 0} · 移出 ${sync.removedCount ?? 0} · 成功时间 ${formatBeijing(sync.syncedAt || null, "full")}`);
    if (sync.warning) lines.push(`同步提示：${sync.warning}`);
  } else if (record?.error?.message) {
    lines.push(record.error.message);
  }
  if (analysis) {
    if (analysis.status === "skipped") lines.push("AI 分析：本次未执行（同步未完成）。");
    else lines.push(`AI 分析：新分析 ${analysis.analyzed ?? 0} · 复用 ${analysis.reused ?? 0} · 证据不足 ${analysis.insufficient ?? 0} · 失败 ${analysis.failed ?? 0} · 不可用 ${analysis.unavailable ?? 0}`);
    for (const item of (analysis.errors ?? []).slice(0, 2)) if (item?.message) lines.push(`分析提示：${item.key && item.key !== "*" ? `#${item.key.split("-").pop()} ` : ""}${item.message}`);
  }
  return lines;
}

async function handleSyncTerminal(tracked, record) {
  const result = record.result || {};
  await refreshData({ silent: true });
  const sync = result.sync;
  let tone = "success";
  let title = "同步完成";
  if (record.status === "failed" || sync?.status === "failed") { tone = "error"; title = "同步失败，旧快照已保留并标记过期"; }
  else if (record.status === "blocked") { tone = "error"; title = "同步被阻止"; }
  else if (sync?.status === "partial") { tone = "warning"; title = "同步部分完成，失败范围保留旧快照"; }
  else if (result.analysis?.status === "partial" || result.analysis?.status === "unavailable") { tone = "warning"; title = "同步完成，AI 分析未全部成功"; }
  setGlobalNotice({ tone, title, lines: syncResultLines(result, record) });
  renderAll();
}

async function handleConfigureTerminal(tracked, record) {
  const result = record.result || {};
  if (record.status === "succeeded") {
    await refreshData({ silent: true });
    const tone = result.sync ? (result.sync.status === "ok" ? "success" : "warning") : "success";
    const title = result.sync ? "仓库设置已保存，首次同步已完成" : "仓库设置已保存";
    setGlobalNotice({ tone, title, lines: syncResultLines(result, record) });
    state.settings.lastSubmitted = null;
    renderAll();
    return;
  }
  if (Array.isArray(result.fieldErrors) && result.fieldErrors.length) {
    await refreshData({ silent: true });
    openSettings({ preset: state.settings.lastSubmitted, fieldErrors: result.fieldErrors });
    return;
  }
  setGlobalNotice({ tone: "error", title: "仓库设置保存失败", lines: [record.error?.message || record.summary || "请稍后重试"] });
  await refreshData({ silent: true });
  renderAll();
}

async function recheckPublish(requestId) {
  if (!state.session) {
    openConnectForm();
    return;
  }
  if (state.tracked.has(requestId)) return;
  let detail = null;
  try {
    detail = (await state.github.readDataFile(`requests/${requestId}.json`))?.value ?? null;
  } catch (error) {
    handleError(error, "读取发布请求失败");
    return;
  }
  if (!detail || detail.action !== "publish") {
    setGlobalNotice({ tone: "error", title: "无法重新核对", lines: ["找不到对应的发布请求回执。"] });
    return;
  }
  if (detail.status === "succeeded") {
    await refreshData({ silent: true });
    setGlobalNotice({ tone: "success", title: "该发布请求已成功", lines: [`评论 ID：${detail.commentId || detail.result?.commentId || "—"}`] });
    return;
  }
  if (!["unknown", "sending"].includes(detail.status)) return;
  const tracked = {
    requestId: detail.id,
    action: "publish",
    workflow: WORKFLOW_FOR_ACTION.publish,
    key: detail.target.key,
    runId: null,
    createdAt: detail.createdAt,
    dispatching: true,
    recovered: true,
    rechecking: true,
    previousUpdatedAt: detail.updatedAt,
    sentBody: detail.body,
    targetVersion: detail.expectedDiscussionVersion
  };
  // 重新核对沿用同一 request_id；清理上一次终态的内存去重标记，服务端仍按请求编号幂等处理。
  state.processed.delete(requestId);
  state.tracked.set(requestId, tracked);
  persistTracked();
  renderSyncProgress();
  renderHeader();
  try {
    await state.github.dispatchWorkflow(WORKFLOW_FOR_ACTION.publish, {
      request_id: detail.id,
      issue_key: detail.target.key,
      expected_version: detail.expectedDiscussionVersion || "",
      body: detail.body || ""
    });
    tracked.dispatching = false;
    persistTracked();
    ensurePolling();
    updateOperationPanel(detail.target.key);
    updateComposerButtonsOnly(detail.target.key);
  } catch (error) {
    state.tracked.delete(requestId);
    persistTracked();
    handleError(error, "重新核对任务未能启动");
  }
}

/* -------------------------------------------------------------------------- */
/* 手动同步                                                                    */
/* -------------------------------------------------------------------------- */

function scopeKeyFor(enabledIds, scopeValue) {
  if (scopeValue === "all") return `all:${[...new Set(enabledIds.map(String))].sort().join(",")}`;
  return `selected:${String(scopeValue)}`;
}

async function dispatchSync(scopeOverride = undefined) {
  if (!state.session) {
    openConnectForm();
    return;
  }
  const repos = enabledRepos();
  if (!repos.length) return;
  const requested = scopeOverride ?? state.refreshScope;
  const enabledIds = repos.map((repo) => String(repo.id));
  const scopeValue = requested === "all" || !enabledIds.includes(String(requested)) ? "all" : String(requested);
  const keyForScope = scopeKeyFor(enabledIds, scopeValue);
  const duplicate = [...state.tracked.values()].find((item) => item.action === "sync" && item.scopeKey === keyForScope);
  if (duplicate) {
    toast("相同刷新范围的请求已在执行，已合并，不会重复触发工作流。", "info");
    return;
  }
  const inputs = { scope: scopeValue === "all" ? "all" : JSON.stringify([scopeValue]) };
  const label = scopeValue === "all" ? "全部启用仓库" : repoById(scopeValue)?.fullName || scopeValue;
  state.globalNotice = null;
  const result = await dispatchTracked({
    action: "sync",
    key: null,
    inputs,
    extra: { scopeKey: keyForScope, scopeInput: inputs.scope, targetLabel: label }
  });
  if (!result.ok) {
    setGlobalNotice({ tone: "error", title: "刷新任务未能启动", lines: [result.error] });
    return;
  }
  setGlobalNotice({ tone: "info", title: `已提交刷新：${label}`, lines: ["任务已排队；同步和分析完成前不会报告成功，旧快照与草稿会保留。"] });
  renderAll();
}

/* -------------------------------------------------------------------------- */
/* GitHub 连接与账号生命周期                                                   */
/* -------------------------------------------------------------------------- */

function openConnectForm() {
  if (state.session || !state.board) return;
  state.authFormOpen = true;
  state.connectError = "";
  renderAuthBox();
  const input = $("#github-token");
  if (input) setTimeout(() => input.focus(), 0);
}

function closeConnectForm() {
  state.authFormOpen = false;
  state.connectError = "";
  const input = $("#github-token");
  if (input) input.value = "";
  renderAuthBox();
}

async function connectGitHub(token) {
  state.authBusy = true;
  state.connectError = "";
  renderAuthBox();
  let result;
  try {
    result = await validateGitHubConnection({ board: state.board, token });
  } catch (error) {
    state.connectError = error?.message || "连接 GitHub 失败";
    state.authBusy = false;
    renderAuthBox();
    return;
  }
  const client = new GitHubClient({
    owner: state.board.owner,
    repo: state.board.repo,
    token,
    apiBase: state.board.apiBase,
    dataBranch: state.board.dataBranch,
    defaultBranch: result.repo.default_branch
  });
  state.session = { user: result.user, repo: result.repo };
  state.github = client;
  state.store = new LocalDraftStore(state.board.fullName, result.user.id);
  state.authBusy = false;
  state.authFormOpen = false;
  state.authError = "";
  state.connectError = "";
  state.tracked.clear();
  state.runCache.clear();
  state.processed.clear();
  state.feedback.clear();
  const input = $("#github-token");
  if (input) input.value = "";
  for (const summary of issueSummaries()) ensureDraftEntry(summary.key);
  await loadInitialData({ preserve: true });
  mergeRecoveredTracked();
  renderAll();
  toast(`已连接 GitHub：@${result.user.login}`, "success");
  if (!state.data.config && !state.data.fatalError) openSettings();
  ensurePolling();
}

function dropSession(expired) {
  stopPolling();
  state.session = null;
  state.github = state.anonymous;
  state.store = null;
  state.tracked.clear();
  state.runCache.clear();
  state.drafts.clear();
  state.revisions.clear();
  state.supplements.clear();
  state.supplementsOpen.clear();
  state.feedback.clear();
  state.pollBusy = false;
  state.authBusy = false;
  state.authError = expired ? "GitHub 登录已失效，请重新连接。" : "";
  state.authFormOpen = Boolean(expired);
  state.connectError = "";
  const input = $("#github-token");
  if (input) input.value = "";
  renderAll();
  if (expired) {
    setGlobalNotice({ tone: "warning", title: "GitHub 连接已失效", lines: ["已停止轮询，令牌已从页面内存清除。重新连接后会恢复待查请求编号；不会自动重复发起发布。"] });
  }
}

function disconnectGitHub() {
  dropSession(false);
  toast("已断开 GitHub，页面令牌已清除。", "info");
}

function expireSession() {
  dropSession(true);
}

/* -------------------------------------------------------------------------- */
/* 仓库设置                                                                    */
/* -------------------------------------------------------------------------- */

function settingsStatusText(repo) {
  const stateEntry = repoStateById(repo.id);
  if (!stateEntry) return "尚未同步";
  if (stateEntry.status === "forbidden") return "无法访问 · 已清出列表";
  if (stateEntry.status === "failed") return "最近同步失败 · 快照过期";
  if (stateEntry.status === "partial") return "部分 Issue 读取失败";
  if (stateEntry.status === "ok") return `已同步 ${formatBeijing(stateEntry.lastSuccessfulSyncAt, "short")}`;
  if (stateEntry.status === "disabled") return "已停用 · 不参与同步和发布";
  return "等待同步";
}

function showSettingsErrors(errors) {
  const node = $("#settings-errors");
  if (!errors?.length) {
    node.hidden = true;
    node.innerHTML = "";
    return;
  }
  node.hidden = false;
  node.innerHTML = `<strong>以下设置未通过校验，配置没有改动：</strong><ul>${errors.map((item) => `<li>${escapeHtml(item.input ? `${item.input}：` : "")}${escapeHtml(item.message || "")}</li>`).join("")}</ul>`;
}

function openSettings(options = {}) {
  if (!state.session) {
    openConnectForm();
    return;
  }
  const dialog = $("#settings-dialog");
  const config = state.data.config ?? { repos: [], analysis: {} };
  const defaultAnalysis = { maxFiles: 6, maxFileChars: 8000, recentComments: 12, includeRelatedTests: true };
  const baseAnalysis = config.analysis ?? defaultAnalysis;
  state.settings.baseAnalysis = { ...baseAnalysis };
  state.settings.removed = new Set();
  const preset = options.preset ?? null;
  const existingPreset = new Map((preset?.changes?.existing ?? []).map((item) => [String(item.id), item]));
  const rows = [];
  for (const repo of config.repos ?? []) {
    const op = existingPreset.get(String(repo.id));
    if (op?.remove) {
      state.settings.removed.add(String(repo.id));
      continue;
    }
    const enabled = op ? op.enabled !== false : repo.enabled !== false;
    rows.push(`<div class="settings-repo-row" data-setting-id="${escapeAttr(String(repo.id))}">
      <div class="settings-repo-main"><strong>${escapeHtml(repo.fullName)}</strong><span class="settings-repo-status">${escapeHtml(settingsStatusText(repo))}</span></div>
      <label class="toggle-label"><input class="setting-repo-enabled" type="checkbox"${enabled ? " checked" : ""}> 启用</label>
      <button type="button" class="button ghost small-button" data-action="settings-remove" data-id="${escapeAttr(String(repo.id))}">移除</button>
    </div>`);
  }
  $("#settings-existing").innerHTML = rows.length ? rows.join("") : `<p class="muted settings-empty">还没有已保存的 GitCode 仓库。</p>`;
  $("#settings-new-repos").value = preset?.newText ?? "";
  const analysis = preset?.changes?.analysis ?? baseAnalysis;
  $("#opt-max-files").value = String(analysis.maxFiles ?? defaultAnalysis.maxFiles);
  $("#opt-max-file-chars").value = String(analysis.maxFileChars ?? defaultAnalysis.maxFileChars);
  $("#opt-recent-comments").value = String(analysis.recentComments ?? defaultAnalysis.recentComments);
  $("#opt-related-tests").checked = analysis.includeRelatedTests !== false;
  state.settings.analysisSource = analysis;
  showSettingsErrors(options.fieldErrors ?? []);
  $("#settings-status").textContent = "";
  state.settings.busy = false;
  $("#settings-save").disabled = false;
  $("#settings-save").textContent = "保存设置";
  if (!dialog.open) dialog.showModal();
  state.settings.open = true;
}

function closeSettings() {
  const dialog = $("#settings-dialog");
  if (state.settings.busy) return;
  if (dialog.open) dialog.close();
  state.settings.open = false;
  showSettingsErrors([]);
}

function removeSettingRow(id) {
  if (state.settings.busy) return;
  const row = $(`.settings-repo-row[data-setting-id="${CSS.escape(String(id))}"]`);
  if (row) row.remove();
  state.settings.removed.add(String(id));
  if (!$("#settings-existing .settings-repo-row")) {
    $("#settings-existing").innerHTML = `<p class="muted settings-empty">没有保留的已配置仓库；保存后将移除或停用相应仓库。</p>`;
  }
}

function collectSettingsChanges() {
  const errors = [];
  const existing = [];
  for (const repo of state.data.config?.repos ?? []) {
    const id = String(repo.id);
    if (state.settings.removed.has(id)) {
      existing.push({ id, enabled: false, remove: true });
      continue;
    }
    const row = $(`.settings-repo-row[data-setting-id="${CSS.escape(id)}"]`);
    const checkbox = row?.querySelector(".setting-repo-enabled");
    existing.push({ id, enabled: checkbox ? checkbox.checked : repo.enabled !== false, remove: false });
  }
  const newText = $("#settings-new-repos").value;
  const lines = newText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > BOARD_INPUT_LIMITS.lines) errors.push({ input: "添加仓库", message: `一次最多填写 ${BOARD_INPUT_LIMITS.lines} 行` });
  const newRepos = [];
  const seen = new Set();
  for (const line of lines) {
    const parsed = parseRepositoryInput(line);
    if (!parsed.ok) {
      errors.push({ input: line, message: parsed.error });
      continue;
    }
    const key = parsed.fullName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    newRepos.push({ input: line, enabled: true });
  }
  const intInRange = (selector, label, min, max) => {
    const raw = $(selector).value.trim();
    const number = Number(raw);
    if (!raw || !Number.isInteger(number) || number < min || number > max) {
      errors.push({ input: label, message: `请输入 ${min}–${max} 的整数` });
      return null;
    }
    return number;
  };
  const maxFiles = intInRange("#opt-max-files", "最多读取文件数", 1, 10);
  const maxFileChars = intInRange("#opt-max-file-chars", "单文件最多字符", 1000, 30000);
  const recentComments = intInRange("#opt-recent-comments", "近期讨论最多条数", 0, 50);
  const analysis = {
    maxFiles,
    maxFileChars,
    maxTotalChars: state.settings.analysisSource?.maxTotalChars ?? state.settings.baseAnalysis?.maxTotalChars ?? MAX_TOTAL_CHARS_DEFAULT,
    recentComments,
    includeRelatedTests: $("#opt-related-tests").checked
  };
  return { errors, changes: { existing, newRepos, analysis }, newText };
}

async function saveSettings() {
  if (state.settings.busy) return;
  const collected = collectSettingsChanges();
  if (collected.errors.length) {
    showSettingsErrors(collected.errors);
    $("#settings-status").textContent = "请先修正校验错误";
    return;
  }
  showSettingsErrors([]);
  state.settings.busy = true;
  $("#settings-save").disabled = true;
  $("#settings-save").textContent = "正在提交…";
  $("#settings-status").textContent = "正在触发 configure.yml…";
  state.settings.lastSubmitted = { changes: collected.changes, newText: collected.newText };
  const result = await dispatchTracked({ action: "configure", key: null, inputs: { changes: JSON.stringify(collected.changes) } });
  state.settings.busy = false;
  $("#settings-save").disabled = false;
  $("#settings-save").textContent = "保存设置";
  if (!result.ok) {
    showSettingsErrors([{ input: "", message: result.error || "触发工作流失败" }]);
    $("#settings-status").textContent = "提交失败，设置尚未保存";
    return;
  }
  const dialog = $("#settings-dialog");
  if (dialog.open) dialog.close();
  state.settings.open = false;
  setGlobalNotice({ tone: "info", title: "仓库设置已提交", lines: ["正在校验仓库格式、访问权限与公开可见性；通过后会写入配置并执行首次同步。"] });
  renderAll();
}

/* -------------------------------------------------------------------------- */
/* 事件绑定与初始化                                                            */
/* -------------------------------------------------------------------------- */

function onDocumentClick(event) {
  const actionNode = event.target.closest?.("[data-action]");
  if (!actionNode) return;
  const action = actionNode.dataset.action;
  const key = actionNode.dataset.key || "";
  if (action === "select-repo") {
    const id = actionNode.dataset.repoId;
    state.filters.repoId = id;
    state.openKey = null;
    state.refreshScope = id === "all" ? "all" : id;
    renderAll();
  } else if (action === "set-status") {
    state.filters.status = actionNode.dataset.status;
    state.openKey = null;
    renderFilterControls();
    renderContent();
  } else if (action === "toggle-draft") {
    // 该按钮使用 aria-pressed，没有 data-action；保留分支兼容键盘触发的自定义事件。
  } else if (action === "toggle-issue") {
    state.openKey = state.openKey === key ? "__none__" : key;
    renderContent();
    if (state.openKey === key) void ensureIssueLoaded(key);
  } else if (action === "generate") {
    event.preventDefault();
    void onGenerateClick(key);
  } else if (action === "publish") {
    event.preventDefault();
    void onPublishClick(key);
  } else if (action === "recheck") {
    event.preventDefault();
    void recheckPublish(actionNode.dataset.requestId);
  } else if (action === "clear-filters") {
    state.filters = { repoId: "all", status: "all", draftOnly: false, query: "" };
    state.openKey = null;
    $("#search-input").value = "";
    renderAll();
  } else if (action === "retry-load") {
    void loadInitialData();
  } else if (action === "retry-issue") {
    state.data.issueErrors.delete(key);
    void ensureIssueLoaded(key, true);
  } else if (action === "refresh-all") {
    void dispatchSync(state.refreshScope);
  } else if (action === "dismiss-notice") {
    setGlobalNotice(null);
  } else if (action === "open-settings") {
    openSettings();
  } else if (action === "open-connect") {
    openConnectForm();
  } else if (action === "disconnect") {
    disconnectGitHub();
  } else if (action === "settings-remove") {
    removeSettingRow(actionNode.dataset.id);
  }
}

function onContentInput(event) {
  const role = event.target?.dataset?.role;
  if (role === "editor") onEditorInput(event);
  else if (role === "supplement") state.supplements.set(event.target.dataset.key, event.target.value);
}

function resetFiltersIfOpenWasHidden() {
  const visible = new Set(filteredIssues().map((item) => item.key));
  if (state.openKey && state.openKey !== "__none__" && !visible.has(state.openKey)) state.openKey = null;
}

function bindEvents() {
  document.addEventListener("click", onDocumentClick);
  $("#content").addEventListener("input", onContentInput);
  $("#content").addEventListener("toggle", (event) => {
    const details = event.target;
    if (details?.matches?.("details.supplement")) {
      const key = details.dataset.key;
      if (details.open) state.supplementsOpen.add(key);
      else state.supplementsOpen.delete(key);
    }
  }, true);
  $("#search-input").addEventListener("input", (event) => {
    state.filters.query = event.target.value;
    resetFiltersIfOpenWasHidden();
    renderFilterControls();
    renderContent();
  });
  $("#draft-toggle").addEventListener("click", () => {
    state.filters.draftOnly = !state.filters.draftOnly;
    state.openKey = null;
    renderFilterControls();
    renderContent();
  });
  $("#refresh-button").addEventListener("click", () => { void dispatchSync(state.refreshScope); });
  $("#refresh-scope").addEventListener("change", (event) => {
    state.refreshScope = event.target.value;
    renderHeader();
  });
  $("#connect-open").addEventListener("click", openConnectForm);
  $("#connect-cancel").addEventListener("click", closeConnectForm);
  $("#connect-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (state.authBusy) return;
    const token = $("#github-token").value;
    if (!token.trim()) {
      state.connectError = "请输入 GitHub 令牌";
      renderAuthBox();
      return;
    }
    void connectGitHub(token);
  });
  $("#open-settings").addEventListener("click", () => openSettings());
  $("#settings-close").addEventListener("click", closeSettings);
  $("#settings-cancel").addEventListener("click", closeSettings);
  $("#settings-save").addEventListener("click", () => { void saveSettings(); });
  $("#settings-dialog").addEventListener("cancel", (event) => {
    if (state.settings.busy) event.preventDefault();
  });
  $("#settings-dialog").addEventListener("close", () => {
    if (!state.settings.busy) {
      state.settings.open = false;
      showSettingsErrors([]);
    }
  });
  $("#confirm-ok").addEventListener("click", () => resolveConfirm(true));
  $("#confirm-cancel").addEventListener("click", () => resolveConfirm(false));
  $("#confirm-dialog").addEventListener("cancel", (event) => {
    event.preventDefault();
    resolveConfirm(false);
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.session && state.data.loaded) ensurePolling();
  });
}

function init() {
  bindEvents();
  if (!state.board) {
    state.data.loading = false;
    state.data.loaded = true;
    renderAll();
    return;
  }
  renderAll();
  void loadInitialData();
}

init();
