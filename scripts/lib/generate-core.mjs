import {
  AIClient,
  GENERATION_SYSTEM_PROMPT,
  buildGenerationUserPrompt,
  getAIConfig,
  parseGenerationOutput
} from "./ai.mjs";
import { AppError, safeErrorMessage, secretValuesFromEnv, serializableError } from "./errors.mjs";
import { sanitizeAnalysisOptions, selectEvidence } from "./evidence.mjs";
import { sha256 } from "./issues.mjs";
import { createOrGetRequest, readRequest, updateRequest } from "./requests.mjs";
import { gitcodeReadFromEnv } from "./runtime.mjs";
import { BOARD_INPUT_LIMITS } from "../../shared/repo.js";
import { isTerminalStatus, isValidRequestId, parseIssueKey } from "../../shared/request.js";
import { reviewDataPath } from "./sync-core.mjs";

function errorRecord(error, env) {
  return serializableError(error, secretValuesFromEnv(env));
}

async function failRequest(data, requestId, env, error, message = null) {
  const now = new Date().toISOString();
  const record = errorRecord(error, env);
  return data.mutate(async (tx) => {
    const existing = await readRequest(tx, requestId);
    if (!existing) throw new AppError("生成请求回执不存在", { code: "request_not_found" });
    if (existing.status === "succeeded") return existing;
    return updateRequest(tx, requestId, {
      status: "failed",
      stage: "done",
      error: record,
      summary: message || record.message
    }, now);
  }, { message: `chore(data): record generation failure ${requestId}` });
}

export async function runGenerateOperation({ env, data, requestId, key, expectedVersion, supplement = "", actor }) {
  if (!isValidRequestId(requestId)) throw new AppError("请求编号格式不正确", { code: "bad_request_id" });
  const parsedKey = parseIssueKey(key);
  if (!parsedKey) throw new AppError("Issue 标识格式不正确", { code: "bad_issue_key" });
  const supplementText = String(supplement ?? "").slice(0, BOARD_INPUT_LIMITS.supplementChars + 1);
  if (supplementText.length > BOARD_INPUT_LIMITS.supplementChars) {
    throw new AppError(`补充要求不能超过 ${BOARD_INPUT_LIMITS.supplementChars} 字符`, { code: "supplement_too_long" });
  }
  const now = new Date().toISOString();
  const runId = env.GITHUB_RUN_ID ? String(env.GITHUB_RUN_ID) : null;

  const claim = await data.mutate(async (tx) => {
    const existing = await readRequest(tx, requestId);
    if (existing) {
      if (existing.action !== "generate") throw new AppError("请求编号已被另一类操作使用", { code: "request_conflict" });
      if (isTerminalStatus(existing.status)) return { done: true, request: existing };
      const updated = await updateRequest(tx, requestId, {
        status: "running",
        stage: "generating",
        runId: runId || existing.runId || null,
        error: null,
        summary: "正在生成回复草稿"
      }, now);
      return { done: false, request: updated };
    }
    const created = await createOrGetRequest(tx, {
      id: requestId,
      action: "generate",
      status: "running",
      stage: "generating",
      actor,
      runId,
      target: { key: parsedKey.key, repoId: parsedKey.repoId, number: parsedKey.number },
      expectedVersion: String(expectedVersion ?? ""),
      supplement: supplementText,
      summary: "正在生成回复草稿",
      result: {}
    }, now);
    return { done: false, request: created.request };
  }, { message: `chore(data): claim generate ${requestId}` });
  if (claim.done) return { request: claim.request, result: claim.request.result };

  let snapshot;
  await data.mutate(async (tx) => {
    const config = await tx.readJson("config/repos.json");
    const repo = (config?.repos ?? []).find((item) => String(item.id) === parsedKey.repoId);
    const index = await tx.readJson("index.json");
    const issue = await tx.readJson(`issues/${parsedKey.key}.json`);
    const review = await tx.readJson(reviewDataPath(parsedKey.key));
    snapshot = { config, repo, index, issue, review };
    return null;
  }, { message: "chore(data): read generation inputs" });

  const { config, repo, index, issue, review } = snapshot;
  if (!config || !repo) {
    const failed = await failRequest(data, requestId, env, new AppError("目标仓库不在看板配置中", { code: "target_not_configured" }), "目标仓库未配置");
    return { request: failed };
  }
  if (repo.enabled === false) {
    const failed = await failRequest(data, requestId, env, new AppError("目标仓库已停用，不能生成回复", { code: "target_disabled" }), "目标仓库已停用");
    return { request: failed };
  }
  const repoState = (index?.repos ?? []).find((item) => String(item.id) === parsedKey.repoId);
  if (repoState?.accessRevoked || repoState?.status === "forbidden") {
    const failed = await failRequest(data, requestId, env, new AppError("目标仓库已失去访问权限，不能生成回复", { code: "target_forbidden" }), "目标仓库已失去访问权限");
    return { request: failed };
  }
  if (!issue || issue.repoId !== parsedKey.repoId || String(issue.number) !== parsedKey.number) {
    const failed = await failRequest(data, requestId, env, new AppError("Issue 已不在当前待办中，不能生成回复", { code: "target_not_found" }), "Issue 已不在当前待办中");
    return { request: failed };
  }
  const expected = String(expectedVersion ?? "");
  if (!expected || issue.discussionVersion !== expected) {
    const staleNow = new Date().toISOString();
    const request = await data.mutate(async (tx) => {
      const existing = await readRequest(tx, requestId);
      if (!existing || existing.status === "succeeded") return existing;
      return updateRequest(tx, requestId, {
        status: "stale",
        stage: "done",
        error: { code: "issue_changed", message: "Issue 已有更新，生成已中止；请刷新后重新生成。" },
        summary: "Issue 已有更新，生成已中止",
        result: { reason: "issue_changed", currentVersion: issue.discussionVersion }
      }, staleNow);
    }, { message: `chore(data): generation stale ${requestId}` });
    return { request };
  }

  let aiConfig;
  let aiClient;
  try {
    aiConfig = getAIConfig(env);
    if (!aiConfig) throw new AppError("未配置 AI 服务，暂时无法生成；仍可手写回复或继续编辑原稿。", { code: "ai_not_configured" });
    aiClient = new AIClient(aiConfig);
    let promptReview = review;
    const reviewIsCurrent = review && review.status === "ready" && !review.stale && review.sourceVersion === issue.discussionVersion;
    if (!reviewIsCurrent) {
      // 没有可用分析时重新读取当前版本的仓库证据；读取失败才退回已有证据/仅基于 Issue。
      try {
        const evidenceClient = gitcodeReadFromEnv(env);
        const selection = await selectEvidence({
          client: evidenceClient,
          repo,
          issue,
          rawOptions: sanitizeAnalysisOptions(config.analysis ?? {})
        });
        promptReview = { ...(review ?? {}), status: "stale", stale: true, evidence: selection.evidence };
      } catch {
        promptReview = review;
      }
    }
    const userPrompt = buildGenerationUserPrompt({ issue, review: promptReview, supplement: supplementText });
    const raw = await aiClient.complete(GENERATION_SYSTEM_PROMPT, userPrompt);
    const generated = parseGenerationOutput(raw, BOARD_INPUT_LIMITS.draftChars);

    const committed = await data.mutate(async (tx) => {
      const existing = await readRequest(tx, requestId);
      if (!existing) throw new AppError("生成请求回执不存在", { code: "request_not_found" });
      if (existing.status === "succeeded") return existing;
      const currentIssue = await tx.readJson(`issues/${parsedKey.key}.json`);
      if (!currentIssue || currentIssue.discussionVersion !== issue.discussionVersion) {
        return updateRequest(tx, requestId, {
          status: "stale",
          stage: "done",
          error: { code: "issue_changed", message: "生成期间 Issue 已有更新，结果未保存为草稿；请刷新后重新生成。" },
          summary: "生成期间 Issue 已有更新，结果未采用",
          result: { reason: "issue_changed", currentVersion: currentIssue?.discussionVersion ?? null }
        }, new Date().toISOString());
      }
      const draftPath = `drafts/${parsedKey.key}/${requestId}.json`;
      const draft = {
        version: 1,
        key: parsedKey.key,
        repoId: parsedKey.repoId,
        issueNumber: parsedKey.number,
        requestId,
        body: generated.body,
        createdAt: new Date().toISOString(),
        sourceVersion: issue.discussionVersion,
        reviewSourceVersion: review?.sourceVersion ?? null,
        model: aiConfig.model,
        protocol: aiConfig.protocol
      };
      tx.writeJson(draftPath, draft);
      return updateRequest(tx, requestId, {
        status: "succeeded",
        stage: "done",
        error: null,
        summary: "生成稿已保存，可编辑后发布",
        result: {
          draftPath,
          sourceVersion: issue.discussionVersion,
          bodyHash: sha256(generated.body),
          chars: generated.body.length
        }
      }, new Date().toISOString());
    }, { message: `chore(data): save generated draft ${requestId}` });
    return { request: committed, result: committed.result };
  } catch (error) {
    const failed = await failRequest(data, requestId, env, error);
    return { request: failed };
  }
}
