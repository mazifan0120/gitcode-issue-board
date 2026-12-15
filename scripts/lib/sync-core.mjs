import {
  buildAnalysisUserPrompt,
  ANALYSIS_SYSTEM_PROMPT,
  AIClient,
  getAIConfig,
  parseAnalysisOutput
} from "./ai.mjs";
import {
  DEFAULT_ANALYSIS_OPTIONS,
  evidenceVersionOf,
  sanitizeAnalysisOptions,
  selectEvidence
} from "./evidence.mjs";
import {
  AppError,
  RequestConflictError,
  safeErrorMessage,
  secretValuesFromEnv,
  serializableError
} from "./errors.mjs";
import {
  buildIssueSnapshot,
  isActiveState,
  isAssignedTo,
  isRepoPublic,
  isPublicIssue,
  normalizeState,
  sha256,
  summarizeIssue
} from "./issues.mjs";
import {
  createOrGetRequest,
  readRequest,
  readRequestIndex,
  updateRequest,
  writeRequestToIndex
} from "./requests.mjs";
import { normalizeFullName } from "../../shared/repo.js";
import { isTerminalStatus, normalizeSyncScope } from "../../shared/request.js";

export function issueDataPath(key) {
  return `issues/${key}.json`;
}

export function reviewDataPath(key) {
  return `reviews/${key}.json`;
}

function emptyIndex() {
  return {
    version: 1,
    updatedAt: null,
    syncedAt: null,
    lastSuccessfulSyncAt: null,
    lastAttemptAt: null,
    overallStatus: "empty",
    viewer: null,
    repos: [],
    issues: []
  };
}

export function parseScopeInput(raw) {
  if (raw === "all" || raw === undefined || raw === null || raw === "") return { mode: "all", repoIds: [] };
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw === "all" ? "all" : raw.split(",").map((item) => item.trim()).filter(Boolean);
    }
  }
  const normalized = normalizeSyncScope(parsed);
  if (!normalized) throw new AppError("刷新范围格式不正确", { code: "bad_sync_scope" });
  return normalized;
}

function enabledRepos(config) {
  return (Array.isArray(config?.repos) ? config.repos : []).filter((repo) => repo && repo.enabled !== false);
}

export function resolveSyncTargets(config, scopeInput) {
  const enabled = enabledRepos(config);
  const scope = parseScopeInput(scopeInput);
  let target;
  if (scope.mode === "all") {
    target = enabled;
  } else {
    const byId = new Map(enabled.map((repo) => [String(repo.id), repo]));
    target = scope.repoIds.map((id) => byId.get(String(id))).filter(Boolean);
  }
  if (!target.length) throw new AppError("没有可同步的已启用仓库", { code: "no_enabled_repository" });
  return {
    scope: { mode: scope.mode, repoIds: target.map((repo) => String(repo.id)) },
    targets: target
  };
}

function makeSyncResult(status, overrides = {}) {
  return {
    status,
    syncedAt: null,
    newCount: 0,
    updatedCount: 0,
    refreshedCount: 0,
    removedCount: 0,
    unchangedCount: 0,
    failedCount: 0,
    repos: [],
    warning: "",
    ...overrides
  };
}

function syncSummaryText(result) {
  const base = `新增 ${result.newCount}、更新 ${result.updatedCount}、移出 ${result.removedCount}`;
  if (result.status === "ok") return base;
  return `${result.status === "partial" ? "部分完成" : "同步失败"}：${base}${result.warning ? `；${result.warning}` : ""}`;
}

function repoEntry(repo, previous = null) {
  return {
    id: String(repo.id),
    fullName: repo.fullName,
    htmlUrl: repo.htmlUrl || previous?.htmlUrl || "",
    enabled: repo.enabled !== false,
    status: previous?.status || "pending",
    stale: previous?.stale ?? true,
    accessRevoked: Boolean(previous?.accessRevoked),
    lastAttemptAt: previous?.lastAttemptAt || null,
    lastSuccessfulSyncAt: previous?.lastSuccessfulSyncAt || null,
    lastSyncedAt: previous?.lastSyncedAt || null,
    error: previous?.error || null
  };
}

function matchCandidateRepository(item, targets) {
  const rawRepo = item?.repository ?? item?.repo ?? item?.project ?? null;
  const rawId = rawRepo?.id ?? item?.repository_id ?? item?.repo_id;
  if (rawId !== undefined && rawId !== null) {
    const match = targets.find((repo) => String(repo.id) === String(rawId));
    if (match) return match;
  }
  let fullName = rawRepo?.full_name ?? rawRepo?.path_with_namespace ?? item?.repository_full_name ?? "";
  if (!fullName && rawRepo && rawRepo.name) {
    const namespace = rawRepo.namespace?.path ?? rawRepo.namespace?.name ?? rawRepo.owner?.login ?? rawRepo.owner?.username ?? "";
    if (namespace) fullName = `${namespace}/${rawRepo.name}`;
  }
  if (!fullName) return null;
  const normalized = normalizeFullName(fullName);
  return targets.find((repo) => normalizeFullName(repo.fullName) === normalized) ?? null;
}

/**
 * GitCode 不同部署对 `/user/issues` 的 state 参数支持并不一致：官方旧文档使用 progressing，
 * 但线上部分部署会 400 拒绝该值。此时回退到 state=all，并在本地按开启/进行中过滤，
 * 仍然读取完整分页；其他错误照常失败，绝不把半页结果当作完整列表。
 */
async function listActiveAssignedItems(gitcode) {
  const openItems = await gitcode.listAssignedIssues("open");
  try {
    const progressingItems = await gitcode.listAssignedIssues("progressing");
    return [...openItems, ...progressingItems];
  } catch (error) {
    if (error instanceof AppError && error.status === 400 && /invalid query parameter:\s*state/i.test(error.message)) {
      const allItems = await gitcode.listAssignedIssues("all");
      return allItems.filter((item) => item && isActiveState(item.state));
    }
    throw error;
  }
}

function apiError(error, env) {
  return serializableError(error, secretValuesFromEnv(env));
}

async function readBaseline(data, targets) {
  let baseline;
  await data.mutate(async (tx) => {
    const index = (await tx.readJson("index.json")) || emptyIndex();
    const issues = {};
    for (const summary of index.issues || []) {
      const key = summary.key;
      if (!key || !targets.some((repo) => String(repo.id) === String(summary.repoId))) continue;
      const snapshot = await tx.readJson(issueDataPath(key));
      if (snapshot) issues[key] = { snapshot };
    }
    baseline = { index, issues };
    return null;
  }, { message: "chore(data): read sync baseline" });
  return baseline;
}

async function failWholeSync({ env, data, requestId, targets, now, error, viewer = null, message }) {
  const errorRecord = apiError(error, env);
  const sync = makeSyncResult("failed", {
    repos: targets.map((repo) => ({ id: String(repo.id), status: "failed", error: errorRecord.message })),
    warning: errorRecord.message
  });
  const analysis = { status: "skipped", analyzed: 0, reused: 0, insufficient: 0, failed: 0, unavailable: 0, errors: [] };
  const updated = await data.mutate(async (tx) => {
    const index = (await tx.readJson("index.json")) || emptyIndex();
    if (!Array.isArray(index.issues)) index.issues = [];
    if (!Array.isArray(index.repos)) index.repos = [];
    for (const repo of targets) {
      const existing = index.repos.find((item) => String(item.id) === String(repo.id)) ?? repoEntry(repo);
      Object.assign(existing, {
        status: "failed",
        stale: true,
        lastAttemptAt: now,
        error: errorRecord
      });
      if (!index.repos.some((item) => String(item.id) === String(repo.id))) index.repos.push(existing);
    }
    const targetIds = new Set(targets.map((repo) => String(repo.id)));
    for (const summary of index.issues) {
      if (targetIds.has(String(summary.repoId))) summary.stale = true;
    }
    index.lastAttemptAt = now;
    index.overallStatus = "failed";
    index.lastSyncError = errorRecord;
    if (viewer) index.viewer = viewer;
    index.updatedAt = now;
    tx.writeJson("index.json", index);
    const existingRequest = await readRequest(tx, requestId);
    if (!existingRequest) throw new AppError("同步请求回执不存在", { code: "request_not_found" });
    const result = { ...(existingRequest.result || {}), sync, analysis };
    const patch = {
      status: "failed",
      stage: "done",
      result,
      error: errorRecord,
      summary: syncSummaryText(sync)
    };
    if (env.GITHUB_RUN_ID && !existingRequest.runId) patch.runId = String(env.GITHUB_RUN_ID);
    return updateRequest(tx, requestId, patch, now);
  }, { message });
  return { request: updated, result: updated.result, httpStatus: 200 };
}

async function claimSyncRequest({ data, requestId, scopeInput, actor, runId, now, requestAction, createRequest, env }) {
  return data.mutate(async (tx) => {
    const existing = await readRequest(tx, requestId);
    if (existing) {
      if (existing.action !== requestAction) throw new RequestConflictError("请求编号已被另一类操作使用");
      if (isTerminalStatus(existing.status)) return { done: true, request: existing };
    }
    const config = await tx.readJson("config/repos.json");
    let resolved;
    try {
      if (!config || !Array.isArray(config.repos)) throw new AppError("尚未配置 GitCode 仓库", { code: "not_configured" });
      resolved = resolveSyncTargets(config, scopeInput);
    } catch (error) {
      if (!createRequest && existing) throw error;
      const errorRecord = apiError(error, env);
      const sync = makeSyncResult("failed", { warning: errorRecord.message });
      const analysis = { status: "skipped", analyzed: 0, reused: 0, insufficient: 0, failed: 0, unavailable: 0, errors: [] };
      const full = {
        version: 1,
        id: requestId,
        action: requestAction,
        status: "failed",
        stage: "done",
        actor,
        runId: runId || null,
        createdAt: now,
        updatedAt: now,
        scope: null,
        target: null,
        result: { sync, analysis },
        error: errorRecord,
        summary: errorRecord.message
      };
      const index = writeRequestToIndex(await readRequestIndex(tx), full);
      tx.writeJson(`requests/${requestId}.json`, full);
      tx.writeJson("requests/index.json", index);
      return { done: true, request: full };
    }
    if (existing) {
      const updated = await updateRequest(tx, requestId, {
        status: "running",
        stage: "syncing",
        scope: resolved.scope,
        runId: runId || existing.runId || null,
        error: null,
        summary: "正在读取 GitCode 指派列表与讨论"
      }, now);
      return { done: false, request: updated, config, ...resolved };
    }
    if (!createRequest) throw new AppError("同步阶段缺少请求回执", { code: "request_not_found" });
    const created = await createOrGetRequest(tx, {
      id: requestId,
      action: requestAction,
      status: "running",
      stage: "syncing",
      actor,
      runId: runId || null,
      scope: resolved.scope,
      target: null,
      summary: "正在读取 GitCode 指派列表与讨论",
      result: {}
    }, now);
    return { done: false, request: created.request, config, ...resolved };
  }, { message: `chore(data): claim sync ${requestId}` });
}

function reviewHasUsableAnalysis(review) {
  return Boolean(review && ["ready", "stale"].includes(review.status) && typeof review.summary === "string" && review.summary.trim());
}

function baseReview({ key, issue, newestSourceVersion, newestEvidenceVersion, now, old = null }) {
  return {
    version: 1,
    key,
    repoId: String(issue.repoId),
    issueNumber: String(issue.number),
    status: "stale",
    stale: true,
    staleReason: "",
    sourceVersion: old?.sourceVersion ?? newestSourceVersion,
    evidenceVersion: old?.evidenceVersion ?? newestEvidenceVersion,
    latestSourceVersion: newestSourceVersion,
    latestEvidenceVersion: newestEvidenceVersion,
    evidenceRef: old?.evidenceRef ?? null,
    evidence: old?.evidence ?? [],
    evidenceNotes: old?.evidenceNotes ?? [],
    objectiveEvidenceAvailable: old?.objectiveEvidenceAvailable ?? false,
    summary: old?.summary ?? "",
    evidenceSufficient: old?.evidenceSufficient ?? false,
    evidenceNote: old?.evidenceNote ?? "",
    knownFacts: old?.knownFacts ?? [],
    possibleCauses: old?.possibleCauses ?? [],
    missingInfo: old?.missingInfo ?? [],
    nextSteps: old?.nextSteps ?? [],
    generatedAt: old?.generatedAt ?? null,
    lastAttemptAt: now,
    model: old?.model ?? null,
    protocol: old?.protocol ?? null,
    error: null
  };
}

function failedOrStaleReview(options) {
  const { old, issue, selection, now, error, kind } = options;
  if (reviewHasUsableAnalysis(old)) {
    const reasons = [];
    if (old.sourceVersion !== issue.discussionVersion) reasons.push("source_changed");
    if (selection && old.evidenceVersion !== selection.evidenceVersion) reasons.push("evidence_changed");
    if (!reasons.length) reasons.push("analysis_failed");
    return {
      ...old,
      status: "stale",
      stale: true,
      staleReason: [...new Set([...(old.staleReason ? [old.staleReason] : []), ...reasons])].join(","),
      latestSourceVersion: issue.discussionVersion,
      latestEvidenceVersion: selection?.evidenceVersion ?? null,
      lastAttemptAt: now,
      error: error ?? old.error ?? null
    };
  }
  return {
    ...baseReview({
      key: issue.key,
      issue,
      newestSourceVersion: issue.discussionVersion,
      newestEvidenceVersion: selection?.evidenceVersion ?? null,
      now,
      old: null
    }),
    status: kind,
    stale: true,
    staleReason: kind === "unavailable" ? "ai_unavailable" : "analysis_failed",
    evidenceRef: selection?.ref ?? null,
    evidence: selection?.evidence ?? [],
    evidenceNotes: selection?.notes ?? [],
    objectiveEvidenceAvailable: selection?.objectiveEvidenceAvailable ?? false,
    error: error ?? null
  };
}

function deterministicInsufficientReview({ issue, selection, now }) {
  return {
    ...baseReview({
      key: issue.key,
      issue,
      newestSourceVersion: issue.discussionVersion,
      newestEvidenceVersion: selection.evidenceVersion,
      now,
      old: null
    }),
    status: "ready",
    stale: false,
    staleReason: "",
    evidenceRef: selection.ref,
    evidence: selection.evidence,
    evidenceNotes: selection.notes,
    objectiveEvidenceAvailable: false,
    summary: "仓库中未读取到与问题直接相关的文件证据，暂不能判断原因。",
    evidenceSufficient: false,
    evidenceNote: selection.notes.join("；") || "未找到 README、Issue 提到的文件或相关测试。",
    knownFacts: [],
    possibleCauses: [],
    missingInfo: ["请补充相关文件路径、版本、报错日志或最小复现信息。"],
    nextSteps: [{ text: "补充可公开的复现步骤与相关文件位置后，再重新同步以更新分析。", citations: [] }],
    generatedAt: now,
    lastAttemptAt: now
  };
}

async function analyzeOneIssue({ issue, repo, old, env, gitcode, aiConfig, aiClient, cache, options, now }) {
  const secrets = secretValuesFromEnv(env);
  let selection;
  try {
    selection = await selectEvidence({ client: gitcode, repo, issue, rawOptions: options, cache });
  } catch (error) {
    return {
      action: "write",
      review: failedOrStaleReview({ old, issue, selection: null, now, error: apiError(error, env), kind: "failed" }),
      outcome: "failed"
    };
  }

  if (
    old
    && old.status === "ready"
    && !old.stale
    && old.sourceVersion === issue.discussionVersion
    && old.evidenceVersion === selection.evidenceVersion
  ) {
    return { action: "reuse", review: old, outcome: "reused" };
  }

  if (!selection.objectiveEvidenceAvailable) {
    return {
      action: "write",
      review: deterministicInsufficientReview({ issue, selection, now }),
      outcome: "insufficient"
    };
  }

  if (!aiConfig) {
    const error = { code: "ai_not_configured", message: "未配置 AI 服务（AI_PROTOCOL、AI_BASE_URL、AI_MODEL、AI_API_KEY），无法自动分析。" };
    return {
      action: "write",
      review: failedOrStaleReview({ old, issue, selection, now, error, kind: "unavailable" }),
      outcome: "unavailable"
    };
  }

  try {
    const validIds = selection.evidence.map((item) => item.id);
    const userPrompt = buildAnalysisUserPrompt({ issue, evidence: selection.evidence, analysisOptions: options });
    const raw = await aiClient.complete(ANALYSIS_SYSTEM_PROMPT, userPrompt);
    const parsed = parseAnalysisOutput(raw, validIds);
    if (!selection.objectiveEvidenceAvailable) parsed.evidenceSufficient = false;
    const review = {
      ...baseReview({
        key: issue.key,
        issue,
        newestSourceVersion: issue.discussionVersion,
        newestEvidenceVersion: selection.evidenceVersion,
        now,
        old: null
      }),
      status: "ready",
      stale: false,
      staleReason: "",
      sourceVersion: issue.discussionVersion,
      evidenceVersion: selection.evidenceVersion,
      latestSourceVersion: issue.discussionVersion,
      latestEvidenceVersion: selection.evidenceVersion,
      evidenceRef: selection.ref,
      evidence: selection.evidence,
      evidenceNotes: selection.notes,
      objectiveEvidenceAvailable: selection.objectiveEvidenceAvailable,
      ...parsed,
      generatedAt: now,
      lastAttemptAt: now,
      model: aiConfig.model,
      protocol: aiConfig.protocol,
      error: null
    };
    return { action: "write", review, outcome: "analyzed" };
  } catch (error) {
    return {
      action: "write",
      review: failedOrStaleReview({
        old,
        issue,
        selection,
        now,
        error: apiError(error, secrets),
        kind: "failed"
      }),
      outcome: "failed"
    };
  }
}

function combineAnalysisOutcome(current, next) {
  const updated = { ...current };
  updated[next] = (updated[next] ?? 0) + 1;
  return updated;
}

/**
 * 同步、分析并写入回执。配置工作流会传入 createRequest=false / finalizeRequest=false，
 * 在同一个 configure 回执中串联首次同步。
 */
export async function runSyncOperation(opts) {
  const {
    env,
    data,
    gitcode,
    aiClient: providedAiClient,
    requestId,
    scopeInput = "all",
    actor = {},
    requestAction = "sync",
    createRequest = true,
    finalizeRequest = true,
    baseResult = {},
    retryBaseMs = 0
  } = opts;
  const now = new Date().toISOString();
  const runId = env.GITHUB_RUN_ID ? String(env.GITHUB_RUN_ID) : null;
  const secrets = secretValuesFromEnv(env);

  let claim;
  try {
    claim = await claimSyncRequest({ data, requestId, scopeInput, actor, runId, now, requestAction, createRequest, env });
  } catch (error) {
    // 请求编号冲突等无法写回的情况由调用方处理。
    throw error;
  }
  if (claim.done) return { request: claim.request, result: claim.request.result };
  const { config, targets, scope, request: claimedRequest } = claim;

  const baseline = await readBaseline(data, targets);
  // 每次同步都重新确认仓库仍公开且可访问：仓库后来变为私有/不可访问时，不读取其 Issue，也不送入模型。
  const blockedRepos = new Map();
  let allowedTargets = targets;
  try {
    for (const repo of targets) {
      let rawRepo;
      try {
        rawRepo = await gitcode.getRepository(repo.owner, repo.name);
      } catch (error) {
        if (error instanceof AppError && error.status === 401) throw error;
        if (error instanceof AppError && (error.status === 403 || error.status === 404)) {
          blockedRepos.set(String(repo.id), {
            error: apiError(new AppError("仓库已失去访问权限或不存在，已停止读取并清出当前公开数据。", { code: "repository_inaccessible" }), env)
          });
          continue;
        }
        throw error;
      }
      if (!isRepoPublic(rawRepo)) {
        blockedRepos.set(String(repo.id), {
          error: apiError(new AppError("仓库已不再公开，已停止读取、分析并清出当前公开数据。", { code: "repository_not_public" }), env)
        });
      }
    }
    allowedTargets = targets.filter((repo) => !blockedRepos.has(String(repo.id)));
  } catch (error) {
    return failWholeSync({
      env,
      data,
      requestId,
      targets,
      now,
      error,
      message: `chore(data): record failed sync ${requestId}`
    });
  }
  let viewer;
  let allItems;
  try {
    viewer = await gitcode.getUser();
    allItems = [];
    if (allowedTargets.length) {
      allItems = await listActiveAssignedItems(gitcode);
    }
  } catch (error) {
    return failWholeSync({
      env,
      data,
      requestId,
      targets,
      now,
      error,
      viewer,
      message: `chore(data): record failed sync ${requestId}`
    });
  }

  // 先按启用仓库与当前指派账号过滤。未配置仓库 C 的条目不会进入后续请求、模型或存储。
  const candidatesByKey = new Map();
  const candidateRepoByKey = new Map();
  for (const raw of allItems) {
    const repo = matchCandidateRepository(raw, allowedTargets);
    if (!repo) continue;
    if (!isAssignedTo(raw, viewer)) continue;
    if (!isActiveState(raw.state)) continue;
    const number = String(raw.number ?? raw.iid ?? "").replace(/^#/, "");
    if (!/^\d{1,20}$/.test(number)) continue;
    const key = `${repo.id}-${number}`;
    if (!candidatesByKey.has(key)) {
      candidatesByKey.set(key, raw);
      candidateRepoByKey.set(key, repo);
    }
  }

  const fetched = new Map();
  const failedKeys = new Map();
  const forbiddenRepos = new Map();
  let credentialFailure = null;

  const candidateEntries = [...candidatesByKey.entries()];
  for (const [key, candidate] of candidateEntries) {
    const repo = candidateRepoByKey.get(key);
    if (forbiddenRepos.has(String(repo.id))) continue;
    const number = String(candidate.number ?? candidate.iid).replace(/^#/, "");
    try {
      let detail;
      try {
        detail = await gitcode.getIssue(repo.owner, repo.name, number);
      } catch (error) {
        if (error instanceof AppError && error.status === 403) {
          forbiddenRepos.set(String(repo.id), error);
          continue;
        }
        if (error instanceof AppError && error.status === 404) continue; // 已被删除或无权查看：不保留旧条目。
        if (error instanceof AppError && error.status === 401) {
          credentialFailure = error;
          break;
        }
        throw error;
      }
      if (!detail || !isActiveState(detail.state) || !isAssignedTo(detail, viewer) || !isPublicIssue(detail)) {
        continue; // 已关闭、转派或转为保密：成功读取后移出待办。
      }
      let rawComments;
      try {
        rawComments = await gitcode.listComments(repo.owner, repo.name, number);
      } catch (error) {
        if (error instanceof AppError && error.status === 403) {
          forbiddenRepos.set(String(repo.id), error);
          continue;
        }
        if (error instanceof AppError && error.status === 404) rawComments = [];
        else if (error instanceof AppError && error.status === 401) {
          credentialFailure = error;
          break;
        } else throw error;
      }
      const snapshot = buildIssueSnapshot({ rawIssue: detail, rawComments, repo, viewer, syncedAt: now });
      fetched.set(key, snapshot);
    } catch (error) {
      if (error instanceof AppError && error.status === 401) {
        credentialFailure = error;
        break;
      }
      const old = baseline.issues[key]?.snapshot;
      failedKeys.set(key, { repoId: String(repo.id), number, error: apiError(error, env), hadOld: Boolean(old) });
    }
  }

  if (credentialFailure) {
    return failWholeSync({
      env,
      data,
      requestId,
      targets,
      now,
      error: credentialFailure,
      viewer,
      message: `chore(data): record rejected sync ${requestId}`
    });
  }

  // 逐仓生成最终结果；只有完整读取列表后才移除未出现的旧条目。
  const outcomes = [];
  for (const repo of targets) {
    const repoId = String(repo.id);
    const oldSummaries = (baseline.index.issues || []).filter((item) => String(item.repoId) === repoId);
    const oldKeys = oldSummaries.map((item) => item.key);
    const oldRepoState = (baseline.index.repos || []).find((item) => String(item.id) === repoId) ?? null;
    const forbidden = forbiddenRepos.get(repoId);
    const blockedRepo = blockedRepos.get(repoId);
    if (forbidden || blockedRepo) {
      outcomes.push({
        repo,
        status: "forbidden",
        stale: true,
        purge: true,
        oldKeys,
        updates: new Map(),
        removeKeys: new Set(oldKeys),
        oldRepoState,
        error: blockedRepo?.error ?? apiError(forbidden, env)
      });
      continue;
    }
    const repoFailures = [...failedKeys.entries()].filter(([, info]) => info.repoId === repoId);
    const updates = new Map();
    const removeKeys = new Set(oldKeys);
    let newCount = 0;
    let updatedCount = 0;
    let refreshedCount = 0;
    let unchangedCount = 0;
    for (const [key, snapshot] of fetched) {
      if (String(snapshot.repoId) !== repoId) continue;
      removeKeys.delete(key);
      const old = baseline.issues[key]?.snapshot;
      const oldSummary = oldSummaries.find((item) => item.key === key);
      if (!old) {
        updates.set(key, { snapshot, kind: "new" });
        newCount += 1;
      } else if (old.discussionVersion !== snapshot.discussionVersion) {
        updates.set(key, { snapshot, kind: "updated" });
        updatedCount += 1;
      } else if (old.stale || oldSummary?.stale) {
        updates.set(key, { snapshot, kind: "refreshed" });
        refreshedCount += 1;
      } else {
        unchangedCount += 1;
      }
    }
    for (const [key, info] of repoFailures) {
      removeKeys.delete(key);
      const old = baseline.issues[key]?.snapshot;
      if (old) {
        updates.set(key, {
          snapshot: { ...old, stale: true, lastError: info.error },
          kind: "stale",
          preserveReview: true
        });
      }
    }
    const partial = repoFailures.length > 0;
    outcomes.push({
      repo,
      status: partial ? "partial" : "ok",
      stale: partial,
      purge: false,
      oldKeys,
      updates,
      removeKeys,
      oldRepoState,
      error: partial ? { code: "issue_read_failed", message: `${repoFailures.length} 个 Issue 读取失败，已保留其旧快照并标记过期` } : null,
      counts: { newCount, updatedCount, refreshedCount, unchangedCount, failedCount: repoFailures.length }
    });
  }

  let sync = makeSyncResult(outcomes.some((item) => item.status !== "ok") ? "partial" : "ok");
  for (const outcome of outcomes) {
    if (outcome.counts) {
      sync.newCount += outcome.counts.newCount;
      sync.updatedCount += outcome.counts.updatedCount;
      sync.refreshedCount += outcome.counts.refreshedCount;
      sync.unchangedCount += outcome.counts.unchangedCount;
      sync.failedCount += outcome.counts.failedCount;
    }
    sync.removedCount += outcome.removeKeys.size;
    sync.repos.push({
      id: String(outcome.repo.id),
      fullName: outcome.repo.fullName,
      status: outcome.status,
      stale: outcome.stale,
      ...(outcome.error ? { error: outcome.error.message } : {})
    });
  }
  sync.syncedAt = sync.status === "ok" ? now : (baseline.index.lastSuccessfulSyncAt || baseline.index.syncedAt || null);
  sync.warning = outcomes.filter((item) => item.error).map((item) => `${item.repo.fullName}：${item.error.message}`).join("；");

  let analysis = { status: "pending", analyzed: 0, reused: 0, insufficient: 0, failed: 0, unavailable: 0, errors: [] };
  const commit = await data.mutate(async (tx) => {
    const index = (await tx.readJson("index.json")) || emptyIndex();
    if (!Array.isArray(index.issues)) index.issues = [];
    if (!Array.isArray(index.repos)) index.repos = [];
    const targetIds = new Set(targets.map((repo) => String(repo.id)));

    for (const outcome of outcomes) {
      const repoId = String(outcome.repo.id);
      if (outcome.purge) {
        const keys = new Set([...outcome.oldKeys, ...index.issues.filter((item) => String(item.repoId) === repoId).map((item) => item.key)]);
        for (const path of tx.listPaths("issues/")) {
          const match = /^issues\/([A-Za-z0-9_.-]+)-(\d+)\.json$/.exec(path);
          if (match && String(match[1]) === repoId) keys.add(`${match[1]}-${match[2]}`);
        }
        for (const key of keys) {
          tx.delete(issueDataPath(key));
          tx.delete(reviewDataPath(key));
        }
        index.issues = index.issues.filter((item) => String(item.repoId) !== repoId);
      } else {
        for (const key of outcome.removeKeys) {
          tx.delete(issueDataPath(key));
          tx.delete(reviewDataPath(key));
          index.issues = index.issues.filter((item) => item.key !== key);
        }
        for (const [key, update] of outcome.updates) {
          const current = await tx.readJson(issueDataPath(key));
          const base = baseline.issues[key]?.snapshot ?? null;
          // 数据分支被并发更新（例如发布成功追加了新评论）时，不拿较旧的远端快照覆盖。
          if ((current && (!base || current.discussionVersion !== base.discussionVersion)) || (!current && base)) {
            continue;
          }
          tx.writeJson(issueDataPath(key), update.snapshot);
          const summary = summarizeIssue(update.snapshot);
          index.issues = index.issues.filter((item) => item.key !== key);
          index.issues.push(summary);
        }
      }
    }

    const previousIssues = new Map(index.issues.map((item) => [item.key, item]));
    index.issues = [...previousIssues.values()].sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));

    for (const outcome of outcomes) {
      const repoId = String(outcome.repo.id);
      const existingStatus = index.repos.find((item) => String(item.id) === repoId) ?? repoEntry(outcome.repo, outcome.oldRepoState);
      if (outcome.status === "forbidden") {
        Object.assign(existingStatus, {
          enabled: outcome.repo.enabled !== false,
          status: "forbidden",
          stale: true,
          accessRevoked: true,
          lastAttemptAt: now,
          error: outcome.error
        });
      } else if (outcome.status === "partial") {
        Object.assign(existingStatus, {
          enabled: outcome.repo.enabled !== false,
          status: "partial",
          stale: true,
          accessRevoked: false,
          lastAttemptAt: now,
          error: outcome.error
        });
      } else {
        Object.assign(existingStatus, {
          enabled: outcome.repo.enabled !== false,
          status: "ok",
          stale: false,
          accessRevoked: false,
          lastAttemptAt: now,
          lastSyncedAt: now,
          lastSuccessfulSyncAt: now,
          error: null
        });
      }
      if (!index.repos.some((item) => String(item.id) === repoId)) index.repos.push(existingStatus);
    }
    index.viewer = viewer;
    index.updatedAt = now;
    index.lastAttemptAt = now;
    index.lastSyncRequestId = requestId;
    index.overallStatus = sync.status === "ok" ? "ok" : "partial";
    index.lastSyncError = sync.status === "ok" ? null : { code: "sync_partial", message: sync.warning || "部分仓库未完整同步" };
    if (sync.status === "ok") {
      index.syncedAt = now;
      index.lastSuccessfulSyncAt = now;
    }
    tx.writeJson("index.json", index);

    const existingRequest = await readRequest(tx, requestId);
    if (!existingRequest) throw new AppError("同步请求回执不存在", { code: "request_not_found" });
    return updateRequest(tx, requestId, {
      stage: "analyzing",
      summary: "快照已同步，正在检查并更新 AI 分析",
      runId: runId || existingRequest.runId || null,
      result: { ...(existingRequest.result || {}), ...baseResult, sync, analysis: { status: "running", analyzed: 0, reused: 0, insufficient: 0, failed: 0, unavailable: 0, errors: [] } }
    }, now);
  }, { message: `chore(data): sync ${targets.map((item) => item.fullName).join(", ")} (${requestId})` });

  // 读取提交后的活跃快照，逐条核对证据版本并安排分析。
  let analysisInput;
  await data.mutate(async (tx) => {
    const index = (await tx.readJson("index.json")) || emptyIndex();
    const targetIds = new Set(targets.map((repo) => String(repo.id)));
    const items = [];
    for (const summary of index.issues || []) {
      if (!targetIds.has(String(summary.repoId)) || summary.stale) continue;
      const issue = await tx.readJson(issueDataPath(summary.key));
      if (!issue) continue;
      const repo = targets.find((entry) => String(entry.id) === String(summary.repoId));
      if (!repo) continue;
      const old = await tx.readJson(reviewDataPath(summary.key));
      items.push({ issue, repo, old });
    }
    analysisInput = { items, config };
    return null;
  }, { message: "chore(data): read analysis inputs" });

  let aiConfig = null;
  let aiClient = providedAiClient ?? null;
  try {
    aiConfig = getAIConfig(env);
    if (aiConfig && !aiClient) aiClient = new AIClient(aiConfig);
  } catch (error) {
    // 配置不合法时所有需要模型的分析会明确记为不可用。
    aiConfig = null;
    analysis.errors.push({ key: "*", message: safeErrorMessage(error, secrets) });
  }

  const options = sanitizeAnalysisOptions(config?.analysis ?? DEFAULT_ANALYSIS_OPTIONS);
  const cache = new Map();
  const reviewWrites = [];
  for (const { issue, repo, old } of analysisInput.items) {
    const result = await analyzeOneIssue({ issue, repo, old, env, gitcode, aiConfig, aiClient, cache, options, now });
    analysis = combineAnalysisOutcome(analysis, result.outcome);
    if (["failed", "unavailable"].includes(result.outcome) && result.review?.error?.message) {
      analysis.errors.push({ key: issue.key, message: result.review.error.message });
    }
    if (result.action === "write") {
      reviewWrites.push({ key: issue.key, review: result.review, issueVersion: issue.discussionVersion });
    }
  }

  if (reviewWrites.length) {
    await data.mutate(async (tx) => {
      for (const write of reviewWrites) {
        const current = await tx.readJson(issueDataPath(write.key));
        if (!current || current.discussionVersion !== write.issueVersion) continue; // Issue 变化后不写入错配分析。
        tx.writeJson(reviewDataPath(write.key), write.review);
      }
      return null;
    }, { message: `chore(data): write analyses for ${requestId}` });
  }

  if (analysis.failed > 0) {
    analysis.status = "partial";
  } else if (analysis.unavailable > 0) {
    analysis.status = (analysis.analyzed === 0 && analysis.insufficient === 0 && analysis.reused === 0) ? "unavailable" : "partial";
  } else {
    analysis.status = "ok";
  }
  analysis.reused = analysis.reused ?? 0;
  analysis.analyzed = analysis.analyzed ?? 0;
  analysis.insufficient = analysis.insufficient ?? 0;
  analysis.failed = analysis.failed ?? 0;
  analysis.unavailable = analysis.unavailable ?? 0;
  sync.summary = syncSummaryText(sync);
  const combined = { ...baseResult, sync, analysis };

  if (!finalizeRequest) {
    return {
      request: { ...commit, result: combined },
      result: combined,
      sync,
      analysis
    };
  }

  const finalStatus = sync.status === "ok" ? "succeeded" : "failed";
  let finalRequest = commit;
  const finalNow = new Date().toISOString();
  const finished = await data.mutate(async (tx) => {
    const existing = await readRequest(tx, requestId);
    if (!existing || existing.status === "succeeded") return existing;
    return updateRequest(tx, requestId, {
      status: finalStatus,
      stage: "done",
      result: combined,
      error: finalStatus === "failed" ? { code: "sync_incomplete", message: sync.warning || "同步或分析未完整完成" } : null,
      summary: syncSummaryText(sync),
      runId: runId || existing.runId || null
    }, finalNow);
  }, { message: `chore(data): finish sync ${requestId}` });
  finalRequest = finished;
  return { request: finalRequest, result: combined, sync, analysis };
}
