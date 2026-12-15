import { AppError, safeErrorMessage, secretValuesFromEnv, serializableError } from "./errors.mjs";
import { GitCodeClient } from "./gitcode.mjs";
import { isRepoPublic, normalizeConfiguredRepo } from "./issues.mjs";
import {
  createOrGetRequest,
  readRequest,
  readRequestIndex,
  updateRequest,
  writeRequestToIndex
} from "./requests.mjs";
import { actorFromEnv, gitcodeReadFromEnv } from "./runtime.mjs";
import { DEFAULT_ANALYSIS_OPTIONS, sanitizeAnalysisOptions } from "./evidence.mjs";
import { runSyncOperation } from "./sync-core.mjs";
import { normalizeFullName, parseRepositoryInput } from "../../shared/repo.js";
import { isValidRequestId, isTerminalStatus } from "../../shared/request.js";

export function emptyConfig() {
  return {
    version: 1,
    updatedAt: null,
    updatedBy: null,
    analysis: { ...DEFAULT_ANALYSIS_OPTIONS },
    repos: []
  };
}

export function parseConfigureChanges(raw) {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new AppError("仓库设置数据不是有效 JSON", { code: "bad_configure_input" });
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError("仓库设置数据格式不正确", { code: "bad_configure_input" });
  }
  const existing = value.existing ?? [];
  const newRepos = value.newRepos ?? value.additions ?? [];
  if (!Array.isArray(existing) || !Array.isArray(newRepos)) {
    throw new AppError("仓库设置列表格式不正确", { code: "bad_configure_input" });
  }
  if (existing.length > 100 || newRepos.length > 200) {
    throw new AppError("一次提交的仓库设置过多", { code: "bad_configure_input" });
  }
  return {
    existing: existing.map((item) => ({
      id: String(item.id ?? ""),
      enabled: item.enabled !== false,
      remove: item.remove === true
    })),
    newRepos: newRepos.map((item) => ({
      input: String(typeof item === "string" ? item : item?.input ?? "").trim(),
      enabled: item?.enabled !== false
    })),
    analysis: value.analysis && typeof value.analysis === "object" ? value.analysis : null
  };
}

function configSummary(config) {
  return {
    repoCount: config.repos.length,
    enabledCount: config.repos.filter((repo) => repo.enabled !== false).length
  };
}

function safeError(error, env) {
  return serializableError(error, secretValuesFromEnv(env));
}

async function finishRequest(data, requestId, patch, message) {
  const now = new Date().toISOString();
  return data.mutate(async (tx) => {
    const existing = await readRequest(tx, requestId);
    if (!existing) throw new AppError("设置请求回执不存在", { code: "request_not_found" });
    if (existing.status === "succeeded") return existing;
    return updateRequest(tx, requestId, patch, now);
  }, { message });
}

export async function runConfigureOperation({ env, data, requestId, changes, actor }) {
  if (!isValidRequestId(requestId)) throw new AppError("请求编号格式不正确", { code: "bad_request_id" });
  const now = new Date().toISOString();
  const runId = env.GITHUB_RUN_ID ? String(env.GITHUB_RUN_ID) : null;

  const claim = await data.mutate(async (tx) => {
    const existing = await readRequest(tx, requestId);
    if (existing) {
      if (existing.action !== "configure") throw new AppError("请求编号已被另一类操作使用", { code: "request_conflict" });
      if (isTerminalStatus(existing.status)) return { done: true, request: existing };
      if (existing.syncRepoIds && ["configured", "syncing", "analyzing"].includes(existing.stage)) {
        return { done: false, resume: true, request: existing };
      }
      const updated = await updateRequest(tx, requestId, {
        status: "running",
        stage: "validating",
        runId: runId || existing.runId || null,
        error: null,
        summary: "正在校验仓库地址与访问权限"
      }, now);
      return { done: false, resume: false, request: updated };
    }
    const created = await createOrGetRequest(tx, {
      id: requestId,
      action: "configure",
      status: "running",
      stage: "validating",
      actor,
      runId,
      target: null,
      scope: null,
      summary: "正在校验仓库地址与访问权限",
      result: {}
    }, now);
    return { done: false, resume: false, request: created.request };
  }, { message: `chore(data): claim configure ${requestId}` });

  if (claim.done) return { request: claim.request, result: claim.request.result };

  let gitcode;
  if (claim.resume) {
    gitcode = gitcodeReadFromEnv(env);
    const scopeInput = JSON.stringify(claim.request.syncRepoIds);
    return runSyncOperation({
      env,
      data,
      gitcode,
      requestId,
      scopeInput,
      actor,
      requestAction: "configure",
      createRequest: false,
      finalizeRequest: true,
      baseResult: claim.request.result || {}
    });
  }

  let parsed;
  try {
    parsed = parseConfigureChanges(changes);
  } catch (error) {
    const errorRecord = safeError(error, env);
    const failed = await finishRequest(data, requestId, {
      status: "failed",
      stage: "done",
      error: errorRecord,
      summary: "设置数据无效",
      result: { configured: false, fieldErrors: [], sync: null, analysis: null }
    }, `chore(data): reject configure ${requestId}`);
    return { request: failed, failed: true };
  }

  try {
    gitcode = gitcodeReadFromEnv(env);
  } catch (error) {
    const errorRecord = safeError(error, env);
    const failed = await finishRequest(data, requestId, {
      status: "failed",
      stage: "done",
      error: errorRecord,
      summary: errorRecord.message,
      result: { configured: false, fieldErrors: [], sync: null, analysis: null }
    }, `chore(data): fail configure ${requestId}`);
    return { request: failed, failed: true };
  }

  let currentConfig;
  await data.mutate(async (tx) => {
    currentConfig = (await tx.readJson("config/repos.json")) || emptyConfig();
    if (!Array.isArray(currentConfig.repos)) currentConfig.repos = [];
    return null;
  }, { message: "chore(data): read configuration" });

  const fieldErrors = [];
  const removedIds = new Set(parsed.existing.filter((item) => item.remove).map((item) => item.id));
  const keptRepos = currentConfig.repos.filter((repo) => !removedIds.has(String(repo.id)));
  const currentByName = new Map(keptRepos.map((repo) => [normalizeFullName(repo.fullName), repo]));
  const validatedNew = [];
  const seenInputs = new Set();
  let tokenFailure = null;

  for (const item of parsed.newRepos) {
    if (!item.input) {
      fieldErrors.push({ input: "", message: "仓库地址不能为空" });
      continue;
    }
    const parsedRepo = parseRepositoryInput(item.input);
    if (!parsedRepo.ok) {
      fieldErrors.push({ input: item.input, message: parsedRepo.error });
      continue;
    }
    const nameKey = normalizeFullName(parsedRepo.fullName);
    if (seenInputs.has(nameKey)) continue; // 本次输入里重复填写，只保留一次。
    seenInputs.add(nameKey);
    if (currentByName.has(nameKey)) continue; // 与现有仓库重复，不重复保存。
    let raw;
    try {
      raw = await gitcode.getRepository(parsedRepo.owner, parsedRepo.name);
    } catch (error) {
      if (error instanceof AppError && error.status === 401) {
        tokenFailure = error;
        break;
      }
      if (error instanceof AppError && (error.status === 403 || error.status === 404)) {
        fieldErrors.push({ input: item.input, message: "无法访问仓库：不存在，或读取令牌没有访问权限" });
        continue;
      }
      fieldErrors.push({ input: item.input, message: `校验失败：${safeErrorMessage(error, secretValuesFromEnv(env))}` });
      continue;
    }
    if (!isRepoPublic(raw)) {
      fieldErrors.push({ input: item.input, message: "仅支持公开仓库；私有仓库或无法确认可见性的仓库不会被保存" });
      continue;
    }
    let normalized;
    try {
      normalized = normalizeConfiguredRepo(raw, parsedRepo);
    } catch (error) {
      fieldErrors.push({ input: item.input, message: error.message });
      continue;
    }
    if (currentByName.has(normalizeFullName(normalized.fullName)) || validatedNew.some((repo) => String(repo.id) === String(normalized.id) || normalizeFullName(repo.fullName) === normalizeFullName(normalized.fullName))) {
      continue;
    }
    validatedNew.push({
      ...normalized,
      public: true,
      enabled: item.enabled !== false,
      addedAt: now,
      updatedAt: now,
      addedBy: String(actor?.id ?? ""),
      validatedAt: now
    });
  }

  if (tokenFailure) {
    const errorRecord = safeError(tokenFailure, env);
    const failed = await finishRequest(data, requestId, {
      status: "failed",
      stage: "done",
      error: errorRecord,
      summary: "GITCODE_READ_TOKEN 无效或权限不足",
      result: { configured: false, fieldErrors, sync: null, analysis: null }
    }, `chore(data): reject configure ${requestId}`);
    return { request: failed, failed: true };
  }

  if (fieldErrors.length) {
    const failed = await finishRequest(data, requestId, {
      status: "failed",
      stage: "done",
      error: { code: "configure_validation_failed", message: `有 ${fieldErrors.length} 项仓库设置未通过校验` },
      summary: "仓库设置未保存：存在校验错误",
      result: { configured: false, fieldErrors, sync: null, analysis: null }
    }, `chore(data): reject configure ${requestId}`);
    return { request: failed, failed: true };
  }

  const requestedAnalysis = parsed.analysis ? sanitizeAnalysisOptions(parsed.analysis) : sanitizeAnalysisOptions(currentConfig.analysis);
  let committed;
  await data.mutate(async (tx) => {
    const latest = (await tx.readJson("config/repos.json")) || emptyConfig();
    if (!Array.isArray(latest.repos)) latest.repos = [];
    const previous = latest.repos.map((repo) => ({ ...repo }));
    const previousById = new Map(previous.map((repo) => [String(repo.id), repo]));
    let nextRepos = previous.map((repo) => ({ ...repo }));
    const ops = parsed.existing.filter((item) => item.id);
    for (const op of ops) {
      const index = nextRepos.findIndex((repo) => String(repo.id) === op.id);
      if (index === -1) continue;
      if (op.remove) nextRepos.splice(index, 1);
      else nextRepos[index] = { ...nextRepos[index], enabled: op.enabled, updatedAt: now };
    }
    const syncIds = [];
    const addEnabledIds = [];
    for (const addition of validatedNew) {
      const duplicate = nextRepos.some((repo) => String(repo.id) === String(addition.id) || normalizeFullName(repo.fullName) === normalizeFullName(addition.fullName));
      if (duplicate) continue;
      nextRepos.push({ ...addition });
      if (addition.enabled) addEnabledIds.push(String(addition.id));
    }
    for (const repo of nextRepos) {
      const old = previousById.get(String(repo.id));
      if (repo.enabled !== false && (!old || old.enabled === false)) syncIds.push(String(repo.id));
      if (addEnabledIds.includes(String(repo.id)) && !syncIds.includes(String(repo.id))) syncIds.push(String(repo.id));
    }
    // 清空可能无法解释的重复启用项。
    syncIds.splice(0, syncIds.length, ...[...new Set(syncIds)]);
    const nextConfig = {
      version: 1,
      updatedAt: now,
      updatedBy: String(actor?.id ?? env.BOARD_ALLOWED_OWNER_ID ?? ""),
      analysis: requestedAnalysis,
      repos: nextRepos
    };
    tx.writeJson("config/repos.json", nextConfig);

    // 停用或移除的仓库：立即清出当前列表、快照和分析，之后所有工作流也会再次校验启用状态。
    const nextIds = new Set(nextRepos.map((repo) => String(repo.id)));
    const purgeIds = new Set([
      ...previous.filter((repo) => !nextIds.has(String(repo.id))).map((repo) => String(repo.id)),
      ...nextRepos.filter((repo) => repo.enabled === false).map((repo) => String(repo.id))
    ]);
    const index = (await tx.readJson("index.json")) || {
      version: 1, updatedAt: null, syncedAt: null, lastSuccessfulSyncAt: null, lastAttemptAt: null,
      overallStatus: "empty", viewer: null, repos: [], issues: []
    };
    if (!Array.isArray(index.issues)) index.issues = [];
    if (!Array.isArray(index.repos)) index.repos = [];
    for (const repoId of purgeIds) {
      for (const path of [...tx.listPaths("issues/"), ...tx.listPaths("reviews/")]) {
        const match = /^(?:issues|reviews)\/([A-Za-z0-9_.-]+)-(\d+)\.json$/.exec(path);
        if (match && String(match[1]) === repoId) tx.delete(path);
      }
      index.issues = index.issues.filter((item) => String(item.repoId) !== repoId);
      if (nextIds.has(repoId)) {
        const configured = nextRepos.find((repo) => String(repo.id) === repoId);
        let status = index.repos.find((item) => String(item.id) === repoId);
        if (!status) {
          status = { id: repoId, fullName: configured.fullName, htmlUrl: configured.htmlUrl, enabled: false, status: "disabled", stale: false, accessRevoked: false, lastAttemptAt: null, lastSuccessfulSyncAt: null, lastSyncedAt: null, error: null };
          index.repos.push(status);
        }
        Object.assign(status, { enabled: false, status: "disabled", stale: false, accessRevoked: false, error: null });
      } else {
        index.repos = index.repos.filter((item) => String(item.id) !== repoId);
      }
    }
    index.repos = index.repos.filter((status) => nextIds.has(String(status.id)));
    for (const status of index.repos) {
      status.enabled = nextRepos.find((repo) => String(repo.id) === String(status.id))?.enabled !== false;
    }
    index.updatedAt = now;
    tx.writeJson("index.json", index);

    const existingRequest = await readRequest(tx, requestId);
    if (!existingRequest) throw new AppError("设置请求回执不存在", { code: "request_not_found" });
    const result = {
      ...(existingRequest.result || {}),
      configured: true,
      config: configSummary(nextConfig),
      sync: null,
      analysis: null
    };
    const hasSync = syncIds.length > 0;
    const updated = await updateRequest(tx, requestId, {
      status: hasSync ? "running" : "succeeded",
      stage: hasSync ? "configured" : "done",
      summary: hasSync ? "设置已保存，准备首次同步" : "设置已保存",
      syncRepoIds: syncIds,
      result,
      error: null,
      runId: runId || existingRequest.runId || null
    }, now);
    committed = { request: updated, syncIds, nextConfig };
  }, { message: `chore(data): save configuration (${requestId})` });

  if (!committed.syncIds.length) {
    return { request: committed.request, result: committed.request.result };
  }

  return runSyncOperation({
    env,
    data,
    gitcode,
    requestId,
    scopeInput: JSON.stringify(committed.syncIds),
    actor,
    requestAction: "configure",
    createRequest: false,
    finalizeRequest: true,
    baseResult: committed.request.result || {}
  });
}
