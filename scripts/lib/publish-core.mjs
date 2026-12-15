import { AppError, GitCodeApiError, safeErrorMessage, secretValuesFromEnv, serializableError } from "./errors.mjs";
import { isSystemComment, buildIssueSnapshot, discussionVersionOf, isActiveState, isAssignedTo, isPublicIssue, isCommentableIssue, sha256, summarizeIssue } from "./issues.mjs";
import { createOrGetRequest, readRequest, updateRequest } from "./requests.mjs";
import { actorFromEnv, gitcodePublishFromEnv } from "./runtime.mjs";
import { issueDataPath, reviewDataPath } from "./sync-core.mjs";
import { BOARD_INPUT_LIMITS } from "../../shared/repo.js";
import { isTerminalStatus, isValidRequestId, parseIssueKey } from "../../shared/request.js";

function errRecord(error, env) {
  return serializableError(error, secretValuesFromEnv(env));
}

export function publishLockPath(key) {
  return `publish-locks/${key}.json`;
}

export function normalizeBodyForCompare(value) {
  return String(value ?? "").replace(/\r\n?/g, "\n").replace(/\n+$/, "");
}

export function findMatchingSentComments({ comments, publisherLogin, body, knownCommentIds = [], startedAt }) {
  const known = new Set((knownCommentIds ?? []).map(String));
  const wantedBody = normalizeBodyForCompare(body);
  const login = String(publisherLogin ?? "").toLowerCase();
  const startMs = Date.parse(startedAt);
  const lowerBound = Number.isFinite(startMs) ? startMs - 5 * 60 * 1000 : Number.NEGATIVE_INFINITY;
  return (comments ?? []).filter((comment) => {
    if (isSystemComment(comment)) return false;
    const author = String(comment.user?.login ?? comment.author?.login ?? "").toLowerCase();
    if (!login || author !== login) return false;
    if (known.has(String(comment.id))) return false;
    if (normalizeBodyForCompare(comment.body) !== wantedBody) return false;
    const created = Date.parse(comment.created_at ?? comment.createdAt ?? "");
    if (Number.isFinite(created) && created < lowerBound) return false;
    return true;
  });
}

export function diffSnapshots(before, after) {
  const changes = { newComments: [], removedComments: [], issueChanges: [] };
  const oldMap = new Map((before?.comments ?? []).map((item) => [String(item.id), item]));
  const newMap = new Map((after?.comments ?? []).map((item) => [String(item.id), item]));
  for (const comment of after?.comments ?? []) {
    if (!oldMap.has(String(comment.id))) {
      changes.newComments.push({
        id: String(comment.id),
        author: comment.author?.login ?? "",
        createdAt: comment.createdAt ?? "",
        body: comment.body ?? "",
        url: comment.url ?? ""
      });
    }
  }
  for (const comment of before?.comments ?? []) {
    if (!newMap.has(String(comment.id))) {
      changes.removedComments.push({ id: String(comment.id), author: comment.author?.login ?? "", body: comment.body ?? "" });
    }
  }
  const fields = ["title", "body", "state", "labels", "assignees", "visibilityReason"];
  for (const field of fields) {
    const beforeValue = field === "assignees"
      ? (before?.assignees ?? []).map((item) => item.login).sort()
      : before?.[field];
    const afterValue = field === "assignees"
      ? (after?.assignees ?? []).map((item) => item.login).sort()
      : after?.[field];
    if (JSON.stringify(beforeValue ?? null) !== JSON.stringify(afterValue ?? null)) {
      changes.issueChanges.push({
        field,
        before: beforeValue ?? null,
        after: afterValue ?? null
      });
    }
  }
  return changes;
}

async function finishFailed(data, requestId, env, error, message = null, extraResult = {}) {
  const now = new Date().toISOString();
  const record = errRecord(error, env);
  return data.mutate(async (tx) => {
    const existing = await readRequest(tx, requestId);
    if (!existing) throw new AppError("发布请求回执不存在", { code: "request_not_found" });
    if (existing.status === "succeeded") return existing;
    const updated = await updateRequest(tx, requestId, {
      status: "failed",
      stage: "done",
      error: record,
      summary: message || record.message,
      result: { ...(existing.result || {}), ...extraResult }
    }, now);
    const lock = await tx.readJson(publishLockPath(existing.target?.key));
    if (lock && lock.requestId === requestId && ["sending", "unknown"].includes(lock.status)) {
      tx.writeJson(publishLockPath(existing.target.key), { ...lock, status: "failed", updatedAt: now, error: record });
    }
    return updated;
  }, { message: `chore(data): record publish failure ${requestId}` });
}

async function markBlocked(data, requestId, reason, message, extraResult = {}, extraPatch = {}) {
  const now = new Date().toISOString();
  return data.mutate(async (tx) => {
    const existing = await readRequest(tx, requestId);
    if (!existing) throw new AppError("发布请求回执不存在", { code: "request_not_found" });
    if (existing.status === "succeeded") return existing;
    return updateRequest(tx, requestId, {
      status: "blocked",
      stage: "done",
      error: { code: reason, message },
      summary: message,
      result: { ...(existing.result || {}), reason, message, ...extraResult },
      ...extraPatch
    }, now);
  }, { message: `chore(data): block publish ${requestId}` });
}

async function recordStaleDynamics({ data, requestId, env, fresh, oldIssue }) {
  const now = new Date().toISOString();
  const changes = diffSnapshots(oldIssue, fresh);
  const freshSummary = summarizeIssue(fresh);
  return data.mutate(async (tx) => {
    const existing = await readRequest(tx, requestId);
    if (!existing) throw new AppError("发布请求回执不存在", { code: "request_not_found" });
    if (existing.status === "succeeded") return existing;
    const index = await tx.readJson("index.json");
    const current = await tx.readJson(issueDataPath(fresh.key));
    const baselineVersion = oldIssue?.discussionVersion ?? null;
    // 仅在列表仍由用户看到的旧版本（或已是同一新版本）时替换，避免覆盖并发更新的快照。
    if (!current || current.discussionVersion === baselineVersion || current.discussionVersion === fresh.discussionVersion) {
      tx.writeJson(issueDataPath(fresh.key), fresh);
      if (index && Array.isArray(index.issues)) {
        index.issues = index.issues.filter((item) => item.key !== fresh.key);
        index.issues.push(freshSummary);
        index.issues.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
        index.updatedAt = now;
        tx.writeJson("index.json", index);
      }
    }
    return updateRequest(tx, requestId, {
      status: "stale",
      stage: "done",
      error: { code: "discussion_changed", message: "发布前发现 Issue 有新动态，本次未发送评论；草稿已保留。" },
      summary: `发布前发现新动态（新增 ${changes.newComments.length} 条评论，${changes.issueChanges.length} 项内容变化），未发送`,
      result: {
        reason: "discussion_changed",
        message: "发布前发现 Issue 有新动态，请查看更新后再次发布。",
        currentVersion: fresh.discussionVersion,
        changes
      }
    }, now);
  }, { message: `chore(data): stop stale publish ${requestId}` });
}

async function finalizePublishSuccess({ data, request, env, publisher, gitcodeComment, viaReconcile = false }) {
  const now = new Date().toISOString();
  const commentId = String(gitcodeComment.id);
  let outcome;
  await data.mutate(async (tx) => {
    const existing = await readRequest(tx, request.id);
    if (!existing) throw new AppError("发布请求回执不存在", { code: "request_not_found" });
    if (existing.status === "succeeded") {
      outcome = existing;
      return existing;
    }
    const key = existing.target.key;
    const issue = await tx.readJson(issueDataPath(key));
    const issueUrl = issue?.htmlUrl ?? existing.result?.issueUrl ?? "";
    const commentUrl = issueUrl ? `${issueUrl}#issuecomment-${encodeURIComponent(commentId)}` : "";
    const index = await tx.readJson("index.json");
    if (issue) {
      const author = publisher?.login
        ? { login: String(publisher.login), name: String(publisher.name ?? publisher.login), id: String(publisher.id ?? "") }
        : issue.author;
      if (!issue.comments.some((item) => String(item.id) === commentId)) {
        issue.comments.push({
          id: commentId,
          body: String(gitcodeComment.body ?? existing.body ?? ""),
          author,
          createdAt: String(gitcodeComment.created_at ?? now),
          updatedAt: String(gitcodeComment.updated_at ?? gitcodeComment.created_at ?? now),
          url: commentUrl
        });
      }
      issue.commentCount = issue.comments.length;
      issue.lastCommentAuthor = issue.comments.at(-1)?.author?.login ?? author.login;
      issue.replyState = String(issue.lastCommentAuthor).toLowerCase() === String(author.login).toLowerCase() ? "replied" : "pending";
      issue.stale = false;
      issue.lastError = null;
      issue.updatedAt = now;
      issue.discussionVersion = discussionVersionOf(issue);
      tx.writeJson(issueDataPath(key), issue);
      if (index && Array.isArray(index.issues)) {
        index.issues = index.issues.filter((item) => item.key !== key);
        index.issues.push(summarizeIssue(issue));
        index.issues.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
        index.updatedAt = now;
        tx.writeJson("index.json", index);
      }
    }
    const lockPath = publishLockPath(key);
    const lock = await tx.readJson(lockPath);
    if (lock && lock.requestId === request.id) {
      tx.writeJson(lockPath, { ...lock, status: "succeeded", commentId, updatedAt: now, resolvedAt: now });
    }
    const result = {
      commentId,
      commentUrl,
      issueUrl,
      bodyHash: existing.bodyHash,
      sentAt: now,
      reconciled: Boolean(viaReconcile)
    };
    outcome = await updateRequest(tx, request.id, {
      status: "succeeded",
      stage: "done",
      commentId,
      commentUrl,
      resolvedAt: now,
      publisher: publisher ? { login: publisher.login, id: publisher.id } : existing.publisher,
      error: null,
      summary: `已发布评论 #${commentId}`,
      result
    }, now);
    return outcome;
  }, { message: `chore(data): confirm publish ${request.id} as comment ${commentId}` });
  return outcome;
}

async function markUnknown({ data, requestId, env, error, issueUrl, summary, reconciled = false }) {
  const now = new Date().toISOString();
  const record = errRecord(error, env);
  const message = "评论可能已经发出，但尚未取得确定结果。为避免重复评论，请先打开原帖人工核对；确认后可使用「重新核对」，系统只会回查，不会自动重发。";
  let updated;
  await data.mutate(async (tx) => {
    const existing = await readRequest(tx, requestId);
    if (!existing) throw new AppError("发布请求回执不存在", { code: "request_not_found" });
    if (existing.status === "succeeded") { updated = existing; return existing; }
    const key = existing.target?.key;
    const lock = key ? await tx.readJson(publishLockPath(key)) : null;
    if (lock && lock.requestId === requestId) {
      tx.writeJson(publishLockPath(key), { ...lock, status: "unknown", updatedAt: now, error: record });
    }
    updated = await updateRequest(tx, requestId, {
      status: "unknown",
      stage: "done",
      error: { code: "delivery_unconfirmed", message: `${message}${record.message ? `（${record.message}）` : ""}` },
      summary: summary || "评论是否发出尚未确定，待核实",
      result: {
        reason: "delivery_unconfirmed",
        message,
        issueUrl: issueUrl || existing.result?.issueUrl || "",
        reconciled: Boolean(reconciled),
        detail: record.message
      }
    }, now);
    return updated;
  }, { message: `chore(data): mark publish unknown ${requestId}` });
  return updated;
}

async function reconcileExisting({ data, gitcode, env, request }) {
  const key = request.target.key;
  let currentSnapshot;
  await data.mutate(async (tx) => {
    currentSnapshot = {
      issue: await tx.readJson(issueDataPath(key)),
      config: await tx.readJson("config/repos.json")
    };
    return null;
  }, { message: "chore(data): read publish reconciliation target" });
  const config = currentSnapshot.config;
  const repoConfig = (config?.repos ?? []).find((repo) => String(repo.id) === String(request.target.repoId));
  let publisher;
  try {
    publisher = await gitcode.getUser();
  } catch (error) {
    return markUnknown({ data, requestId: request.id, env, error, issueUrl: request.result?.issueUrl || currentSnapshot.issue?.htmlUrl || "", reconciled: true });
  }
  const expectedLogin = request.publisher?.login;
  if (expectedLogin && String(expectedLogin).toLowerCase() !== String(publisher.login).toLowerCase()) {
    return markUnknown({
      data,
      requestId: request.id,
      env,
      error: new AppError("当前评论令牌账号与发送时账号不一致，无法自动核对原帖", { code: "reconcile_identity_mismatch" }),
      issueUrl: currentSnapshot.issue?.htmlUrl || request.result?.issueUrl || "",
      reconciled: true
    });
  }
  if (!repoConfig || !currentSnapshot.issue) {
    return markUnknown({
      data,
      requestId: request.id,
      env,
      error: new AppError("当前看板数据缺少目标仓库或 Issue，无法自动回查原帖", { code: "reconcile_target_missing" }),
      issueUrl: request.result?.issueUrl || "",
      reconciled: true
    });
  }
  let comments;
  let issue;
  try {
    issue = await gitcode.getIssue(repoConfig.owner, repoConfig.name, request.target.number);
    comments = await gitcode.listComments(repoConfig.owner, repoConfig.name, request.target.number);
  } catch (error) {
    return markUnknown({ data, requestId: request.id, env, error, issueUrl: currentSnapshot.issue?.htmlUrl || "", reconciled: true });
  }
  const matches = findMatchingSentComments({
    comments,
    publisherLogin: publisher.login,
    body: request.body,
    knownCommentIds: request.knownCommentIds,
    startedAt: request.sendingStartedAt
  });
  if (matches.length === 1) {
    return finalizePublishSuccess({ data, request, env, publisher, gitcodeComment: matches[0], viaReconcile: true });
  }
  if (matches.length > 1) {
    return markUnknown({
      data,
      requestId: request.id,
      env,
      error: new AppError(`回查原帖发现 ${matches.length} 条可能匹配的评论，无法唯一确认，已暂停自动重发`, { code: "reconcile_ambiguous" }),
      issueUrl: currentSnapshot.issue?.htmlUrl || issue?.html_url || "",
      reconciled: true
    });
  }
  // 找不到匹配评论时仍不能证明未发送（可能尚未落库或已被修改）；保持待核实并保留锁定。
  const existing = await data.mutate(async (tx) => {
    const req = await readRequest(tx, request.id);
    if (!req || req.status === "succeeded") return req;
    const now = new Date().toISOString();
    const lock = await tx.readJson(publishLockPath(key));
    if (lock && lock.requestId === request.id) {
      tx.writeJson(publishLockPath(key), { ...lock, status: "unknown", updatedAt: now });
    }
    return updateRequest(tx, request.id, {
      status: "unknown",
      stage: "done",
      publisher: { login: publisher.login, id: publisher.id },
      error: {
        code: "delivery_unconfirmed",
        message: "回查原帖没有找到与作者、时间和正文完全匹配的新评论，仍无法确认是否已发送。系统不会自动重发；请先打开原帖人工核对。"
      },
      summary: "回查未找到匹配评论，仍需人工核对",
      result: {
        reason: "delivery_unconfirmed",
        message: "回查原帖未找到完全匹配的新评论，仍无法确认是否发送。请打开原帖人工核对；系统不会自动重发。",
        issueUrl: currentSnapshot.issue?.htmlUrl || issue?.html_url || request.result?.issueUrl || "",
        reconciled: true,
        checkedAt: now
      }
    }, now);
  }, { message: `chore(data): keep publish unknown ${request.id}` });
  return existing;
}

function normalizeRawComment(raw) {
  return {
    id: String(raw.id ?? raw.note?.id ?? ""),
    body: String(raw.body ?? raw.note?.body ?? ""),
    created_at: raw.created_at ?? raw.createdAt ?? new Date().toISOString(),
    updated_at: raw.updated_at ?? raw.updatedAt ?? raw.created_at ?? new Date().toISOString()
  };
}

export async function runPublishOperation({ env, data, requestId, key, expectedVersion, body, actor }) {
  if (!isValidRequestId(requestId)) throw new AppError("请求编号格式不正确", { code: "bad_request_id" });
  const parsedKey = parseIssueKey(key);
  const now = new Date().toISOString();
  const runId = env.GITHUB_RUN_ID ? String(env.GITHUB_RUN_ID) : null;

  let claim;
  try {
    claim = await data.mutate(async (tx) => {
      const existing = await readRequest(tx, requestId);
      if (existing) {
        if (existing.action !== "publish") throw new AppError("请求编号已被另一类操作使用", { code: "request_conflict" });
        if (["sending", "unknown"].includes(existing.status)) return { done: false, mode: "reconcile", request: existing };
        if (isTerminalStatus(existing.status)) return { done: true, request: existing };
        return { done: false, mode: "continue", request: existing };
      }
      const localErrors = [];
      if (!parsedKey) localErrors.push("Issue 标识格式不正确");
      if (!String(expectedVersion ?? "")) localErrors.push("缺少讨论版本");
      if (typeof body !== "string" || !body.trim()) localErrors.push("回复正文不能为空");
      if (typeof body === "string" && body.length > BOARD_INPUT_LIMITS.draftChars) localErrors.push(`回复正文不能超过 ${BOARD_INPUT_LIMITS.draftChars} 字符`);
      if (localErrors.length) {
        const error = { code: "bad_publish_input", message: localErrors.join("；") };
        const failed = {
          version: 1, id: requestId, action: "publish", status: "failed", stage: "done",
          actor, runId, target: { key: parsedKey?.key ?? String(key ?? ""), repoId: parsedKey?.repoId ?? "", number: parsedKey?.number ?? "" },
          expectedDiscussionVersion: String(expectedVersion ?? ""), body: typeof body === "string" ? body : "",
          bodyHash: "", createdAt: now, updatedAt: now, summary: error.message, error, result: {}
        };
        const idx = await tx.readJson("requests/index.json");
        const entry = {
          id: failed.id, action: failed.action, status: failed.status, createdAt: now, updatedAt: now,
          actor: { id: String(actor?.id ?? ""), login: actor?.login ?? "" }, target: failed.target, scope: null,
          runId: runId || null, stage: "done", summary: failed.summary, result: {}, error
        };
        const requests = Array.isArray(idx?.requests) ? idx.requests.filter((item) => item.id !== requestId) : [];
        requests.unshift(entry);
        tx.writeJson(`requests/${requestId}.json`, failed);
        tx.writeJson("requests/index.json", { version: 1, updatedAt: now, requests: requests.slice(0, 200) });
        return { done: true, request: failed };
      }
      const full = {
        version: 1,
        id: requestId,
        action: "publish",
        status: "running",
        stage: "validating",
        actor,
        runId,
        target: { key: parsedKey.key, repoId: parsedKey.repoId, number: parsedKey.number },
        expectedDiscussionVersion: String(expectedVersion),
        body,
        bodyHash: sha256(body),
        summary: "正在校验发布目标与讨论版本",
        result: {},
        error: null,
        createdAt: now,
        updatedAt: now
      };
      const created = await createOrGetRequest(tx, full, now);
      return { done: false, mode: "continue", request: created.request };
    }, { message: `chore(data): claim publish ${requestId}` });
  } catch (error) {
    throw error;
  }
  if (claim.done) return { request: claim.request, result: claim.request.result };

  // 未决记录：先回查，不重新发送。
  if (claim.mode === "reconcile") {
    let gitcode;
    try {
      gitcode = gitcodePublishFromEnv(env);
    } catch (error) {
      return { request: await markUnknown({ data, requestId, env, error, issueUrl: claim.request.result?.issueUrl || "", reconciled: true }) };
    }
    const reconciled = await reconcileExisting({ data, gitcode, env, request: claim.request });
    return { request: reconciled, result: reconciled.result };
  }

  // 继续或首次执行都使用回执中持久化的正文快照，保证重跑语义一致。
  let requestSnapshot;
  await data.mutate(async (tx) => {
    requestSnapshot = {
      request: await readRequest(tx, requestId),
      config: await tx.readJson("config/repos.json"),
      index: await tx.readJson("index.json"),
      issue: await tx.readJson(issueDataPath(parsedKey.key)),
      review: await tx.readJson(reviewDataPath(parsedKey.key)),
      lock: await tx.readJson(publishLockPath(parsedKey.key))
    };
    return null;
  }, { message: "chore(data): read publish inputs" });
  const request = requestSnapshot.request;
  const config = requestSnapshot.config;
  const repoConfig = (config?.repos ?? []).find((repo) => String(repo.id) === parsedKey.repoId);
  const repoState = (requestSnapshot.index?.repos ?? []).find((repo) => String(repo.id) === parsedKey.repoId);
  const oldIssue = requestSnapshot.issue;
  if (!repoConfig) {
    return { request: await markBlocked(data, requestId, "target_not_configured", "目标仓库不在看板配置中，不能发布。") };
  }
  if (repoConfig.enabled === false) {
    return { request: await markBlocked(data, requestId, "target_disabled", "目标仓库已停用，不能发布。") };
  }
  if (repoState?.accessRevoked || repoState?.status === "forbidden") {
    return { request: await markBlocked(data, requestId, "target_forbidden", "已失去目标仓库的访问权限，不能发布。") };
  }
  if (!oldIssue) {
    return { request: await markBlocked(data, requestId, "target_not_found", "目标 Issue 已不在当前待办中（可能已关闭、转派或移除），不能发布。") };
  }
  // 未决的发布锁优先于新请求的动态比较：即使原帖因未知结果多出一条评论，也不能再发送第二条。
  if (requestSnapshot.lock && requestSnapshot.lock.requestId !== requestId && ["sending", "unknown"].includes(requestSnapshot.lock.status)) {
    return {
      request: await markBlocked(
        data,
        requestId,
        "publish_pending_other",
        "该 Issue 有另一条发布请求正在执行或待核实，已暂停发送。请等待其完成或先核对原帖。",
        { otherRequestId: requestSnapshot.lock.requestId }
      )
    };
  }
  let gitcode;
  try {
    gitcode = gitcodePublishFromEnv(env);
  } catch (error) {
    return { request: await finishFailed(data, requestId, env, error, "缺少可用的 GitCode 评论令牌") };
  }
  let publisher;
  try {
    publisher = await gitcode.getUser();
  } catch (error) {
    return { request: await finishFailed(data, requestId, env, error, "无法使用评论令牌识别 GitCode 账号") };
  }
  const expectedLogin = String(requestSnapshot.index?.viewer?.login ?? "").toLowerCase();
  if (!expectedLogin || publisher.login.toLowerCase() !== expectedLogin) {
    return { request: await finishFailed(data, requestId, env, new AppError("GitCode 评论令牌不是看板所绑定的账号，已拒绝发布。", { code: "publisher_identity_mismatch" }), "评论令牌账号与看板账号不一致，已拒绝发布") };
  }
  let rawIssue;
  let rawComments;
  try {
    rawIssue = await gitcode.getIssue(repoConfig.owner, repoConfig.name, parsedKey.number);
    rawComments = await gitcode.listComments(repoConfig.owner, repoConfig.name, parsedKey.number);
  } catch (error) {
    if (error instanceof GitCodeApiError && (error.status === 403 || error.status === 404 || error.status === 401)) {
      return { request: await markBlocked(data, requestId, "target_not_accessible", "无法读取目标原帖，可能已失去访问权限或 Issue 已不存在，不能发布。") };
    }
    return { request: await finishFailed(data, requestId, env, error) };
  }
  if (!rawIssue || !isActiveState(rawIssue.state) || !isAssignedTo(rawIssue, publisher) || !isPublicIssue(rawIssue) || !isCommentableIssue(rawIssue)) {
    const reason = !isActiveState(rawIssue?.state)
      ? "Issue 已关闭或不再处于开启/进行中状态"
      : !isAssignedTo(rawIssue, publisher)
        ? "Issue 已不再指派给当前账号"
        : !isPublicIssue(rawIssue)
          ? "Issue 不是公开可见内容"
          : "Issue 当前已锁定或不允许评论";
    return { request: await markBlocked(data, requestId, "not_eligible", `${reason}，已阻止发布。`) };
  }
  const fresh = buildIssueSnapshot({ rawIssue, rawComments, repo: repoConfig, viewer: publisher, syncedAt: new Date().toISOString() });
  if (oldIssue.discussionVersion !== request.expectedDiscussionVersion || fresh.discussionVersion !== request.expectedDiscussionVersion) {
    const updated = await recordStaleDynamics({ data, requestId, env, fresh, oldIssue });
    return { request: updated, result: updated.result };
  }

  const reserveNow = new Date().toISOString();
  const reserve = await data.mutate(async (tx) => {
    const existing = await readRequest(tx, requestId);
    if (!existing) throw new AppError("发布请求回执不存在", { code: "request_not_found" });
    if (existing.status === "succeeded") return { done: true, request: existing };
    if (["sending", "unknown"].includes(existing.status)) return { reconcile: true, request: existing };
    if (isTerminalStatus(existing.status)) return { done: true, request: existing };
    const lock = await tx.readJson(publishLockPath(parsedKey.key));
    if (lock && lock.requestId !== requestId && ["sending", "unknown"].includes(lock.status)) {
      return { blockedByLock: true, lock, request: existing };
    }
    if (lock && lock.requestId === requestId && ["sending", "unknown"].includes(lock.status)) {
      return { reconcile: true, request: existing };
    }
    const currentIssue = await tx.readJson(issueDataPath(parsedKey.key));
    if (!currentIssue || currentIssue.discussionVersion !== fresh.discussionVersion) {
      return { changed: true, current: currentIssue, request: existing };
    }
    const knownCommentIds = rawComments.filter((item) => !isSystemComment(item)).map((item) => String(item.id));
    const lockDoc = {
      version: 1,
      key: parsedKey.key,
      requestId,
      status: "sending",
      bodyHash: sha256(existing.body),
      startedAt: reserveNow,
      updatedAt: reserveNow,
      knownCommentIds,
      publisherLogin: publisher.login
    };
    tx.writeJson(publishLockPath(parsedKey.key), lockDoc);
    const updated = await updateRequest(tx, requestId, {
      status: "sending",
      stage: "posting",
      publisher: { login: publisher.login, id: publisher.id },
      knownCommentIds,
      sendingStartedAt: reserveNow,
      attempt: (existing.attempt ?? 0) + 1,
      error: null,
      summary: "正在向原帖写入评论",
      result: { issueUrl: fresh.htmlUrl }
    }, reserveNow);
    return { send: true, request: updated };
  }, { message: `chore(data): reserve publish ${requestId}` });

  if (reserve.done) return { request: reserve.request, result: reserve.request.result };
  if (reserve.reconcile) {
    const reconciled = await reconcileExisting({ data, gitcode, env, request: reserve.request });
    return { request: reconciled, result: reconciled.result };
  }
  if (reserve.blockedByLock) {
    return {
      request: await markBlocked(
        data,
        requestId,
        "publish_pending_other",
        "该 Issue 有另一条发布请求正在执行或待核实，已暂停发送。请等待其完成或先核对原帖。",
        { otherRequestId: reserve.lock.requestId }
      )
    };
  }
  if (reserve.changed) {
    return {
      request: await markBlocked(data, requestId, "discussion_changed", "发布前 Issue 快照再次发生变化，已停止本次提交；请刷新查看后重试。", {
        currentVersion: reserve.current?.discussionVersion ?? null
      })
    };
  }

  let posted;
  try {
    posted = await gitcode.createComment(repoConfig.owner, repoConfig.name, parsedKey.number, request.body, {
      timeoutMs: env.GITCODE_PUBLISH_TIMEOUT_MS !== undefined ? Number(env.GITCODE_PUBLISH_TIMEOUT_MS) : 30_000
    });
  } catch (error) {
    if (error instanceof GitCodeApiError && error.ambiguous) {
      const unknown = await markUnknown({ data, requestId, env, error, issueUrl: fresh.htmlUrl });
      return { request: unknown, result: unknown.result };
    }
    return { request: await finishFailed(data, requestId, env, error) };
  }
  const normalized = normalizeRawComment(posted ?? {});
  if (!normalized.id) {
    const unknown = await markUnknown({
      data,
      requestId,
      env,
      error: new AppError("GitCode 返回成功但未提供评论 ID，无法确认写入结果", { code: "missing_comment_id" }),
      issueUrl: fresh.htmlUrl
    });
    return { request: unknown, result: unknown.result };
  }
  const succeeded = await finalizePublishSuccess({ data, request: reserve.request, env, publisher, gitcodeComment: normalized });
  return { request: succeeded, result: succeeded.result };
}
