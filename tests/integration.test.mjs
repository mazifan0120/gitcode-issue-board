import test from "node:test";
import assert from "node:assert/strict";
import { startHarness, waitFor, OWNER_GH_TOKEN, OTHER_GH_TOKEN, READONLY_GH_TOKEN, OWNER_GITHUB_ID } from "./helpers/harness.mjs";

const ANALYSIS = { maxFiles: 6, maxFileChars: 8000, maxTotalChars: 32000, recentComments: 12, includeRelatedTests: true };

async function configureInitial(harness, extraNewRepos = []) {
  const changes = {
    existing: [],
    newRepos: [{ input: "team/atlas-api", enabled: true }, { input: "team/atlas-sdk", enabled: true }, ...extraNewRepos],
    analysis: ANALYSIS
  };
  return harness.dispatchAndWait("configure.yml", { request_id: "req-config-0001", changes: JSON.stringify(changes) });
}

async function getIndex(harness) {
  return harness.readDataJson("index.json");
}

test("配置：去重 A/B、仅公开仓库、按指派过滤；C 与无关条目绝不入库或送模型", async () => {
  const h = await startHarness();
  try {
    const run = await configureInitial(h, [{ input: "team/atlas-api", enabled: true }, { input: "https://gitcode.com/team/atlas-api", enabled: true }]);
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    const config = await h.readDataJson("config/repos.json");
    assert.deepEqual(config.repos.map((repo) => repo.fullName), ["team/atlas-api", "team/atlas-sdk"]);
    assert.ok(config.repos.every((repo) => repo.enabled === true && repo.public === true));
    const index = await getIndex(h);
    assert.deepEqual(index.issues.map((issue) => issue.key).sort(), ["101-7", "101-9", "102-7", "102-8"]);
    assert.equal(index.viewer.login, "yuchen");
    assert.equal(index.overallStatus, "ok");
    assert.equal(index.repos.length, 2);
    assert.equal(h.gitcode.writeLog.length, 0);
    assert.ok(h.ai.calls.length >= 4);
    const allText = JSON.stringify(await Promise.all(h.dataPaths().filter((p) => p.endsWith(".json")).map((p) => h.readDataJson(p))));
    assert.ok(!allText.includes("C-SECRET-MARKER"));
    assert.ok(!allText.includes("未配置仓库 C"));
    assert.ok(!allText.includes("我创建但已分派"));
    assert.ok(!h.ai.calls.some((call) => JSON.stringify(call.user).includes("C-SECRET-MARKER")));
    assert.ok(!h.gitcode.requestLog.some((entry) => /unlisted-lab|other_dev|99/.test(entry.path)));
    assert.ok(h.dataPaths().every((path) => !/issues\/(?:103|.*99|.*-6)\.json|reviews\/(?:103|.*99|.*-6)\.json/.test(path)));
    const request = await h.readDataJson("requests/req-config-0001.json");
    assert.equal(request.status, "succeeded");
    assert.equal(request.result.sync.newCount, 4);
    assert.equal(request.result.analysis.analyzed, 4);
    assert.equal(request.result.analysis.failed, 0);
  } finally {
    await h.close();
  }
});

test("证据：优先匹配明确版本，引用可核对路径；配置拒绝私有仓库", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    const review = await h.readDataJson("reviews/101-7.json");
    assert.equal(review.status, "ready");
    assert.equal(review.evidenceRef.ref, "v2.4.0");
    assert.equal(review.evidenceRef.refType, "tag");
    const files = review.evidence.filter((item) => item.type === "file");
    assert.ok(files.length >= 2);
    assert.ok(files.every((item) => item.ref === "v2.4.0"));
    assert.ok(files.some((item) => item.path === "deploy/nginx.conf"));
    assert.ok(files.some((item) => item.path === "README.md"));
    assert.ok(files.every((item) => item.url.includes("gitcode.com/team/atlas-api/blob/v2.4.0")));
    assert.ok(files.every((item) => item.sha && item.excerpt));
    assert.ok(review.knownFacts.every((fact) => fact.citations.every((id) => review.evidence.some((item) => item.id === id))));
    const review9 = await h.readDataJson("reviews/101-9.json");
    assert.equal(review9.evidenceRef.refType, "default");
    assert.ok(review9.evidence.some((item) => item.type === "file" && item.path === "src/tasks.py"));
    const reviewSdk = await h.readDataJson("reviews/102-7.json");
    assert.ok(reviewSdk.evidence.some((item) => item.type === "file" && item.path === "tests/test_retry.py"));

    h.gitcode._repo("team", "private-notes", 104, "main", { "README.md": "PRIVATE" }, { private: 1, public: 0 });
    const before = await h.readDataJson("config/repos.json");
    const bad = await h.dispatchAndWait("configure.yml", {
      request_id: "req-config-0002",
      changes: JSON.stringify({ existing: [], newRepos: [{ input: "team/private-notes", enabled: true }], analysis: ANALYSIS })
    });
    assert.equal(bad.conclusion, "failure");
    const badRequest = await h.readDataJson("requests/req-config-0002.json");
    assert.equal(badRequest.status, "failed");
    assert.equal(badRequest.result.configured, false);
    assert.ok(badRequest.result.fieldErrors.some((item) => item.message.includes("仅支持公开仓库")));
    assert.deepEqual(await h.readDataJson("config/repos.json"), before);
    assert.ok(!h.dataPaths().some((path) => path.includes("104")));

    const invalid = await h.dispatchAndWait("configure.yml", {
      request_id: "req-config-0003",
      changes: JSON.stringify({ existing: [], newRepos: [{ input: "team/atlas-api", enabled: true }, { input: "not a repo", enabled: true }], analysis: ANALYSIS })
    });
    assert.equal(invalid.conclusion, "failure");
    assert.ok((await h.readDataJson("requests/req-config-0003.json")).result.fieldErrors.some((item) => item.input === "not a repo"));
    assert.deepEqual(await h.readDataJson("config/repos.json"), before);
  } finally {
    await h.close();
  }
});

test("同步：无变化复用分析、新评论触发更新、关闭移出、恢复重新出现", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    const callsAfterInitial = h.ai.calls.length;
    let run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-0001", scope: "all" });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    let request = await h.readDataJson("requests/req-sync-0001.json");
    assert.equal(request.status, "succeeded");
    assert.equal(request.result.sync.unchangedCount, 4);
    assert.equal(request.result.sync.newCount, 0);
    assert.equal(request.result.analysis.reused, 4);
    assert.equal(request.result.analysis.analyzed, 0);
    assert.equal(h.ai.calls.length, callsAfterInitial);
    assert.equal(h.gitcode.writeLog.length, 0);

    const beforeIssue = await h.readDataJson("issues/101-7.json");
    h.gitcode.addComment("team/atlas-api", 7, { author: h.gitcode.otherUser, body: "补充：网关日志显示 upstream timed out。" });
    run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-0002", scope: JSON.stringify(["101"]) });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    request = await h.readDataJson("requests/req-sync-0002.json");
    assert.equal(request.result.sync.updatedCount, 1);
    assert.equal(request.result.sync.unchangedCount, 1);
    assert.equal(request.result.analysis.analyzed, 1);
    assert.equal(request.result.analysis.reused, 1);
    assert.equal(h.ai.calls.length, callsAfterInitial + 1);
    const updatedIssue = await h.readDataJson("issues/101-7.json");
    assert.notEqual(updatedIssue.discussionVersion, beforeIssue.discussionVersion);
    assert.ok(updatedIssue.comments.some((comment) => comment.body.includes("upstream timed out")));
    const updatedReview = await h.readDataJson("reviews/101-7.json");
    assert.equal(updatedReview.sourceVersion, updatedIssue.discussionVersion);
    assert.notEqual(updatedReview.generatedAt, (await h.readDataJson("reviews/102-8.json")).generatedAt);

    // 关闭 → 完整同步后移出；恢复指派/状态 → 重新出现并重新分析。
    const api9 = h.gitcode.issues.get("101-9");
    api9.state = "closed";
    run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-0003", scope: "all" });
    request = await h.readDataJson("requests/req-sync-0003.json");
    assert.equal(request.result.sync.removedCount, 1);
    assert.ok(!(await getIndex(h)).issues.some((issue) => issue.key === "101-9"));
    assert.equal(await h.readDataJson("issues/101-9.json"), null);
    assert.equal(await h.readDataJson("reviews/101-9.json"), null);
    api9.state = "progressing";
    run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-0004", scope: JSON.stringify(["101"]) });
    request = await h.readDataJson("requests/req-sync-0004.json");
    assert.equal(request.result.sync.newCount, 1);
    const restoredIssue = await h.readDataJson("issues/101-9.json");
    const restoredReview = await h.readDataJson("reviews/101-9.json");
    assert.ok(restoredIssue && restoredReview);
    assert.equal(restoredReview.sourceVersion, restoredIssue.discussionVersion);
  } finally {
    await h.close();
  }
});

test("同步失败与过期：部分评论读取失败保留旧快照；整页失败不清空旧条目", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    const oldIssue = await h.readDataJson("issues/101-7.json");
    const oldReview = await h.readDataJson("reviews/101-7.json");
    const api7 = h.gitcode.issues.get("101-7");
    api7.title = "标题已经更新，但本次评论读取会失败";
    h.gitcode.failNext.push({ kind: "comments", repoId: 101, number: 7, page: 1, status: 500 });
    let run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-fail1", scope: "all" });
    assert.equal(run.conclusion, "failure");
    let request = await h.readDataJson("requests/req-sync-fail1.json");
    assert.equal(request.result.sync.status, "partial");
    assert.equal(request.result.sync.failedCount, 1);
    assert.equal(request.status, "failed");
    let index = await getIndex(h);
    const summary7 = index.issues.find((item) => item.key === "101-7");
    assert.equal(summary7.stale, true);
    assert.equal(summary7.title, oldIssue.title);
    assert.equal(index.repos.find((repo) => repo.id === "101").status, "partial");
    const staleIssue = await h.readDataJson("issues/101-7.json");
    assert.equal(staleIssue.stale, true);
    assert.equal(staleIssue.title, oldIssue.title);
    assert.deepEqual(await h.readDataJson("reviews/101-7.json"), oldReview);

    run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-fail2", scope: "all" });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    request = await h.readDataJson("requests/req-sync-fail2.json");
    assert.equal(request.result.sync.status, "ok");
    assert.equal(request.result.sync.updatedCount, 1);
    const freshIssue = await h.readDataJson("issues/101-7.json");
    assert.equal(freshIssue.stale, false);
    assert.equal(freshIssue.title, api7.title);
    assert.equal((await h.readDataJson("reviews/101-7.json")).sourceVersion, freshIssue.discussionVersion);

    const successIndex = await getIndex(h);
    const successAt = successIndex.lastSuccessfulSyncAt;
    api7.body += "\n\n列表失败时不应覆盖旧正文。";
    h.gitcode.failNext.push({ kind: "list", state: "open", page: 1, status: 500 });
    run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-fail3", scope: "all" });
    assert.equal(run.conclusion, "failure");
    request = await h.readDataJson("requests/req-sync-fail3.json");
    assert.equal(request.result.sync.status, "failed");
    assert.equal(request.status, "failed");
    index = await getIndex(h);
    assert.equal(index.lastSuccessfulSyncAt, successAt);
    assert.equal(index.overallStatus, "failed");
    assert.equal(index.issues.length, 4);
    assert.ok(index.issues.every((item) => item.stale === true));
    assert.ok(!(await h.readDataJson("issues/101-7.json")).body.includes("列表失败时"));
    run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-fail4", scope: "all" });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    index = await getIndex(h);
    assert.equal(index.overallStatus, "ok");
    assert.equal(index.lastSuccessfulSyncAt > successAt, true);
    assert.ok(index.issues.every((item) => item.stale === false));
    assert.ok((await h.readDataJson("issues/101-7.json")).body.includes("列表失败时"));
  } finally {
    await h.close();
  }
});

test("停用与移除仓库：清出列表并阻止后续同步、生成和发布；重新启用后恢复同步", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    const sdkIssue = await h.readDataJson("issues/102-7.json");
    const disable = await h.dispatchAndWait("configure.yml", {
      request_id: "req-config-disable",
      changes: JSON.stringify({ existing: [{ id: "102", enabled: false, remove: false }], newRepos: [], analysis: ANALYSIS })
    });
    assert.equal(disable.conclusion, "success", h.logsForRun(disable.id));
    let config = await h.readDataJson("config/repos.json");
    assert.equal(config.repos.find((repo) => repo.id === "102").enabled, false);
    let index = await getIndex(h);
    assert.ok(!index.issues.some((issue) => issue.repoId === "102"));
    assert.ok(!h.dataPaths().some((path) => path.includes("/102-")));
    assert.equal(index.repos.find((repo) => repo.id === "102").status, "disabled");
    const calls = h.ai.calls.length;
    let gen = await h.dispatchAndWait("generate.yml", { request_id: "req-gen-disabled", issue_key: "102-7", expected_version: sdkIssue.discussionVersion, supplement: "" });
    assert.equal(gen.conclusion, "failure");
    let genReq = await h.readDataJson("requests/req-gen-disabled.json");
    assert.equal(genReq.status, "failed");
    assert.equal(genReq.error.code, "target_disabled");
    assert.equal(h.ai.calls.length, calls);
    let pub = await h.dispatchAndWait("publish.yml", { request_id: "req-pub-disabled", issue_key: "102-7", expected_version: sdkIssue.discussionVersion, body: "不应发送" });
    assert.equal(pub.conclusion, "failure");
    let pubReq = await h.readDataJson("requests/req-pub-disabled.json");
    assert.equal(pubReq.status, "blocked");
    assert.equal(pubReq.result.reason, "target_disabled");
    assert.equal(h.gitcode.writeLog.length, 0);
    let scoped = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-disabled", scope: JSON.stringify(["102"]) });
    assert.equal(scoped.conclusion, "failure");
    assert.equal((await h.readDataJson("requests/req-sync-disabled.json")).status, "failed");
    assert.ok(!h.dataPaths().some((path) => path.includes("/102-")));

    const enable = await h.dispatchAndWait("configure.yml", {
      request_id: "req-config-enable",
      changes: JSON.stringify({ existing: [{ id: "102", enabled: true, remove: false }], newRepos: [], analysis: ANALYSIS })
    });
    assert.equal(enable.conclusion, "success", h.logsForRun(enable.id));
    index = await getIndex(h);
    assert.equal(index.repos.find((repo) => repo.id === "102").status, "ok");
    assert.ok(index.issues.some((issue) => issue.key === "102-7"));
    assert.ok(await h.readDataJson("issues/102-7.json"));
  } finally {
    await h.close();
  }
});

test("生成：只写候选草稿不写 GitCode；请求幂等；过期版本与模型未配置不产生草稿", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    const issue = await h.readDataJson("issues/101-7.json");
    const callsBefore = h.ai.calls.length;
    let run = await h.dispatchAndWait("generate.yml", { request_id: "req-gen-0001", issue_key: "101-7", expected_version: issue.discussionVersion, supplement: "请更简洁，提醒补充脱敏日志" });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    assert.equal(h.ai.calls.length, callsBefore + 1);
    assert.equal(h.ai.calls.at(-1).kind, "generation");
    assert.equal(h.ai.calls.at(-1).user.supplement, "请更简洁，提醒补充脱敏日志");
    assert.ok(h.ai.calls.at(-1).user.evidence.length > 0);
    assert.ok(h.ai.calls.at(-1).system.includes("不要虚构") || h.ai.calls.at(-1).system.includes("不要承诺"));
    assert.equal(h.gitcode.writeLog.length, 0);
    assert.equal(await h.readDataJson("publish-locks/101-7.json"), null);
    const draft = await h.readDataJson("drafts/101-7/req-gen-0001.json");
    assert.equal(draft.body, h.ai.generationBody);
    assert.equal(draft.sourceVersion, issue.discussionVersion);
    assert.equal(Object.hasOwn(draft, "supplement"), false);
    const request = await h.readDataJson("requests/req-gen-0001.json");
    assert.equal(request.status, "succeeded");
    assert.equal(request.result.draftPath, "drafts/101-7/req-gen-0001.json");

    run = await h.dispatchAndWait("generate.yml", { request_id: "req-gen-0001", issue_key: "101-7", expected_version: issue.discussionVersion, supplement: "changed" });
    assert.equal(h.ai.calls.length, callsBefore + 1, "re-run of succeeded request must not call model again");
    assert.equal((await h.readDataJson("drafts/101-7/req-gen-0001.json")).body, draft.body);

    run = await h.dispatchAndWait("generate.yml", { request_id: "req-gen-stale1", issue_key: "101-7", expected_version: "old-version", supplement: "" });
    assert.equal(run.conclusion, "failure");
    assert.equal((await h.readDataJson("requests/req-gen-stale1.json")).status, "stale");
    assert.equal(await h.readDataJson("drafts/101-7/req-gen-stale1.json"), null);
    assert.equal(h.ai.calls.length, callsBefore + 1);

    h.aiConfigured = false;
    run = await h.dispatchAndWait("generate.yml", { request_id: "req-gen-no-ai", issue_key: "101-7", expected_version: issue.discussionVersion, supplement: "" });
    assert.equal(run.conclusion, "failure");
    const noAi = await h.readDataJson("requests/req-gen-no-ai.json");
    assert.equal(noAi.status, "failed");
    assert.match(noAi.error.message, /未配置 AI 服务/);
    assert.equal(await h.readDataJson("drafts/101-7/req-gen-no-ai.json"), null);
    assert.equal(h.gitcode.writeLog.length, 0);
    assert.equal((await h.readDataJson("drafts/101-7/req-gen-0001.json")).body, draft.body);
  } finally {
    await h.close();
  }
});

test("发布：仅发送正文快照；新动态中止并展示；幂等重跑不重复评论；转派后阻止", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    let issue = await h.readDataJson("issues/101-7.json");
    const body = "指定发布文本\n\n第二段：请提供脱敏日志。";
    let run = await h.dispatchAndWait("publish.yml", { request_id: "req-pub-0001", issue_key: "101-7", expected_version: issue.discussionVersion, body });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    assert.equal(h.gitcode.writeLog.length, 1);
    assert.equal(h.gitcode.writeLog[0].body, body);
    assert.equal(h.gitcode.writeLog[0].result, "created");
    assert.equal(h.gitcode.writeLog[0].contentType, "application/json");
    const request = await h.readDataJson("requests/req-pub-0001.json");
    assert.equal(request.status, "succeeded");
    assert.equal(request.result.commentId, String(h.gitcode.writeLog[0].commentId));
    assert.match(request.result.commentUrl, /#issuecomment-\d+$/);
    const posted = h.gitcode.issues.get("101-7").comments.at(-1);
    assert.equal(posted.body, body);
    assert.deepEqual(Object.keys(posted).filter((key) => ["body", "id", "user", "created_at"].includes(key)).sort(), ["body", "created_at", "id", "user"]);
    const lock = await h.readDataJson("publish-locks/101-7.json");
    assert.equal(lock.status, "succeeded");
    assert.equal(lock.commentId, String(posted.id));
    const afterPublish = await h.readDataJson("issues/101-7.json");
    assert.equal(afterPublish.replyState, "replied");
    assert.equal(afterPublish.lastCommentAuthor, "yuchen");
    let index = await getIndex(h);
    assert.equal(index.issues.find((item) => item.key === "101-7").replyState, "replied");

    // 重跑同一请求：只返回原评论 ID。
    const rerunResponse = await fetch(`${h.github.apiBase}/repos/${h.github.owner}/${h.github.repo}/actions/runs/${run.id}/rerun`, {
      method: "POST", headers: { Authorization: `Bearer ${OWNER_GH_TOKEN}`, "Content-Type": "application/json" }, body: "{}"
    });
    assert.ok([201, 202].includes(rerunResponse.status));
    await waitFor(() => run.run_attempt === 2 && run.status === "completed", { timeout: 10000, message: "rerun did not finish" });
    assert.equal(h.gitcode.writeLog.length, 1);
    assert.equal((await h.readDataJson("requests/req-pub-0001.json")).commentId, String(posted.id));
    run = await h.dispatchAndWait("publish.yml", { request_id: "req-pub-0001", issue_key: "101-7", expected_version: issue.discussionVersion, body });
    assert.equal(run.conclusion, "success");
    assert.equal(h.gitcode.writeLog.length, 1);

    // 编辑期间出现新评论：中止，不写 GitCode，旧正文快照不变但新快照写入用于展示新增内容。
    issue = await h.readDataJson("issues/101-7.json");
    h.gitcode.addComment("team/atlas-api", 7, { author: h.gitcode.otherUser, body: "新动态：补充了一条外部评论。" });
    run = await h.dispatchAndWait("publish.yml", { request_id: "req-pub-stale1", issue_key: "101-7", expected_version: issue.discussionVersion, body: "发现新动态后不应直接发出的回复" });
    assert.equal(run.conclusion, "failure");
    const stale = await h.readDataJson("requests/req-pub-stale1.json");
    assert.equal(stale.status, "stale");
    assert.equal(stale.result.reason, "discussion_changed");
    assert.ok(stale.result.changes.newComments.some((comment) => comment.body.includes("新动态")));
    assert.equal(h.gitcode.writeLog.length, 1);
    const refreshed = await h.readDataJson("issues/101-7.json");
    assert.ok(refreshed.comments.some((comment) => comment.body.includes("新动态")));
    assert.equal((await getIndex(h)).issues.find((item) => item.key === "101-7").replyState, "pending");
    const newVersion = refreshed.discussionVersion;
    run = await h.dispatchAndWait("publish.yml", { request_id: "req-pub-0002", issue_key: "101-7", expected_version: newVersion, body: "看过新动态后再发布" });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    assert.equal(h.gitcode.writeLog.length, 2);
    assert.equal(h.gitcode.writeLog[1].body, "看过新动态后再发布");

    // 转派：工作流使用评论令牌核对当前指派并阻止。
    const api7 = h.gitcode.issues.get("101-7");
    api7.assignees = [{ id: "gc-9", login: "other_dev", name: "Other Dev" }];
    issue = await h.readDataJson("issues/101-7.json");
    run = await h.dispatchAndWait("publish.yml", { request_id: "req-pub-blocked", issue_key: "101-7", expected_version: issue.discussionVersion, body: "转派后不应发送" });
    assert.equal(run.conclusion, "failure");
    const blocked = await h.readDataJson("requests/req-pub-blocked.json");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.result.reason, "not_eligible");
    assert.match(blocked.error.message, /转派|指派/);
    assert.equal(h.gitcode.writeLog.length, 2);
  } finally {
    await h.close();
  }
});

test("发布：超时后标记待核实并保留锁定；重跑只回查，找到评论后幂等成功", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    const issue = await h.readDataJson("issues/102-7.json");
    h.publishTimeoutMs = 300;
    h.gitcode.nextCommentBehavior = { mode: "create_then_delay", delayMs: 1200 };
    const inputs = { request_id: "req-pub-timeout1", issue_key: "102-7", expected_version: issue.discussionVersion, body: "超时测试：这条评论只应存在一次" };
    let run = await h.dispatchAndWait("publish.yml", inputs);
    assert.equal(run.conclusion, "failure");
    let request = await h.readDataJson("requests/req-pub-timeout1.json");
    assert.equal(request.status, "unknown");
    assert.equal(request.result.reason, "delivery_unconfirmed");
    assert.ok(request.error.message.includes("不会自动重发"));
    assert.equal(h.gitcode.writeLog.length, 1);
    assert.equal(h.gitcode.writeLog[0].body, inputs.body);
    let lock = await h.readDataJson("publish-locks/102-7.json");
    assert.equal(lock.status, "unknown");
    assert.equal(lock.requestId, inputs.request_id);

    h.publishTimeoutMs = 5000;
    // 新的请求编号也必须被未决锁定阻止，不能发送第二条。
    const issue2 = await h.readDataJson("issues/102-7.json");
    run = await h.dispatchAndWait("publish.yml", { request_id: "req-pub-blocked-lock", issue_key: "102-7", expected_version: issue2.discussionVersion, body: "另一个请求不应该发出" });
    assert.equal(run.conclusion, "failure");
    const blocked = await h.readDataJson("requests/req-pub-blocked-lock.json");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.result.reason, "publish_pending_other");
    assert.equal(h.gitcode.writeLog.length, 1);

    run = await h.dispatchAndWait("publish.yml", inputs);
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    request = await h.readDataJson("requests/req-pub-timeout1.json");
    assert.equal(request.status, "succeeded");
    assert.equal(request.result.reconciled, true);
    assert.equal(request.result.commentId, String(h.gitcode.writeLog[0].commentId));
    assert.equal(h.gitcode.writeLog.length, 1);
    lock = await h.readDataJson("publish-locks/102-7.json");
    assert.equal(lock.status, "succeeded");
    assert.equal(lock.commentId, request.result.commentId);
  } finally {
    await h.close();
  }
});

test("发布：无法回查确认时持续待核实，不自动重发；无匹配时不解除锁定", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    const issue = await h.readDataJson("issues/102-8.json");
    h.publishTimeoutMs = 300;
    h.gitcode.nextCommentBehavior = { mode: "create_then_error", status: 500 };
    const inputs = { request_id: "req-pub-unclear1", issue_key: "102-8", expected_version: issue.discussionVersion, body: "评论是否发出未知：唯一正文标记 A1" };
    let run = await h.dispatchAndWait("publish.yml", inputs);
    assert.equal(run.conclusion, "failure");
    let request = await h.readDataJson("requests/req-pub-unclear1.json");
    assert.equal(request.status, "unknown");
    assert.equal(h.gitcode.writeLog.length, 1);
    // 模拟评论已落库但正文与请求不完全一致，无法唯一确认。
    const comments = h.gitcode.issues.get("102-8").comments;
    comments[comments.length - 1].body = "评论正文已经被人工修改，无法与请求匹配";
    h.publishTimeoutMs = 5000;
    run = await h.dispatchAndWait("publish.yml", inputs);
    assert.equal(run.conclusion, "failure");
    request = await h.readDataJson("requests/req-pub-unclear1.json");
    assert.equal(request.status, "unknown");
    assert.equal(request.result.reconciled, true);
    assert.equal(h.gitcode.writeLog.length, 1);
    assert.equal((await h.readDataJson("publish-locks/102-8.json")).status, "unknown");
  } finally {
    await h.close();
  }
});

test("证据文件版本变化会触发重新分析；模型不可用时保留旧分析并明确标为过期", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    const issueBefore = await h.readDataJson("issues/102-7.json");
    const reviewBefore = await h.readDataJson("reviews/102-7.json");
    const calls = h.ai.calls.length;
    h.gitcode.repo("team/atlas-sdk").files.main["sdk/retry.py"] = "DEFAULT_RETRY_INTERVAL = 1.0\n\ndef delay_for(response, attempt):\n    # v2: honor Retry-After header using seconds.\n    return float(response.headers.get('Retry-After', 1))\n";
    let run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-evidence1", scope: "all" });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    let request = await h.readDataJson("requests/req-sync-evidence1.json");
    assert.equal(request.result.sync.updatedCount, 0);
    assert.equal(request.result.analysis.analyzed, 1);
    assert.equal(request.result.analysis.reused, 3);
    assert.equal(h.ai.calls.length, calls + 1);
    const reviewAfter = await h.readDataJson("reviews/102-7.json");
    assert.equal(reviewAfter.status, "ready");
    assert.equal(reviewAfter.sourceVersion, issueBefore.discussionVersion);
    assert.notEqual(reviewAfter.evidenceVersion, reviewBefore.evidenceVersion);
    assert.match(reviewAfter.evidence.find((item) => item.path === "sdk/retry.py").excerpt, /honor Retry-After/);

    h.aiConfigured = false;
    h.gitcode.repo("team/atlas-sdk").files.main["sdk/retry.py"] += "\n# third revision\n";
    run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-evidence2", scope: "all" });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    request = await h.readDataJson("requests/req-sync-evidence2.json");
    assert.equal(request.status, "succeeded");
    assert.equal(request.result.analysis.status, "partial");
    assert.equal(request.result.analysis.unavailable, 1);
    assert.equal(request.result.analysis.reused, 3);
    const staleReview = await h.readDataJson("reviews/102-7.json");
    assert.equal(staleReview.status, "stale");
    assert.equal(staleReview.stale, true);
    assert.equal(staleReview.summary, reviewAfter.summary, "old analysis content should be preserved");
    assert.notEqual(staleReview.latestEvidenceVersion, staleReview.evidenceVersion);
    assert.equal(staleReview.error.code, "ai_not_configured");
    assert.ok(staleReview.staleReason.includes("evidence_changed"));

    h.aiConfigured = true;
    run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-evidence3", scope: "all" });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    request = await h.readDataJson("requests/req-sync-evidence3.json");
    assert.equal(request.result.analysis.analyzed, 1);
    const recoveredReview = await h.readDataJson("reviews/102-7.json");
    assert.equal(recoveredReview.status, "ready");
    assert.equal(recoveredReview.stale, false);
    assert.notEqual(recoveredReview.evidenceVersion, reviewAfter.evidenceVersion);
  } finally {
    await h.close();
  }
});

test("失去仓库权限：移除该仓快照与分析、禁止生成发布；恢复权限后重新同步", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    const oldIssue = await h.readDataJson("issues/101-7.json");
    h.gitcode.failNext.push({ kind: "comments", repoId: 101, number: 7, page: 1, status: 403 });
    let run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-forbidden", scope: "all" });
    assert.equal(run.conclusion, "failure");
    const request = await h.readDataJson("requests/req-sync-forbidden.json");
    assert.equal(request.result.sync.status, "partial");
    let index = await getIndex(h);
    assert.equal(index.repos.find((repo) => repo.id === "101").status, "forbidden");
    assert.equal(index.repos.find((repo) => repo.id === "101").accessRevoked, true);
    assert.ok(!index.issues.some((issue) => issue.repoId === "101"));
    assert.ok(index.issues.some((issue) => issue.repoId === "102"));
    assert.ok(!h.dataPaths().some((path) => /^(issues|reviews)\/101-/.test(path)));
    const calls = h.ai.calls.length;
    run = await h.dispatchAndWait("generate.yml", { request_id: "req-gen-forbidden", issue_key: "101-7", expected_version: oldIssue.discussionVersion, supplement: "" });
    const gen = await h.readDataJson("requests/req-gen-forbidden.json");
    assert.equal(gen.status, "failed");
    assert.equal(gen.error.code, "target_forbidden");
    assert.equal(h.ai.calls.length, calls);
    run = await h.dispatchAndWait("publish.yml", { request_id: "req-pub-forbidden", issue_key: "101-7", expected_version: oldIssue.discussionVersion, body: "失去权限后不应写入" });
    const pub = await h.readDataJson("requests/req-pub-forbidden.json");
    assert.equal(pub.status, "blocked");
    assert.equal(pub.result.reason, "target_forbidden");
    assert.equal(h.gitcode.writeLog.length, 0);

    run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-recovered", scope: "all" });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    index = await getIndex(h);
    assert.equal(index.repos.find((repo) => repo.id === "101").status, "ok");
    assert.equal(index.repos.find((repo) => repo.id === "101").accessRevoked, false);
    assert.ok(index.issues.some((issue) => issue.key === "101-7"));
    assert.ok(await h.readDataJson("issues/101-7.json"));
    assert.ok(await h.readDataJson("reviews/101-7.json"));
  } finally {
    await h.close();
  }
});

test("仓库后来变为私有：同步先复核公开性，清出当前公开数据且不读取/分析其 Issue", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    const oldSdk = await h.readDataJson("issues/102-7.json");
    const repo = h.gitcode.repo("team/atlas-sdk");
    repo.private = 1;
    repo.public = 0;
    h.gitcode.issues.get("102-7").body += "\n\nPRIVATE-REPO-NEW-SECRET-MARKER";
    h.gitcode.addIssue({
      repoFullName: "team/atlas-sdk", number: 77, title: "私有仓库新增条目 PRIVATE-REPO-TITLE",
      body: "PRIVATE-REPO-BODY-MARKER", author: h.gitcode.otherUser
    });
    const callsBefore = h.ai.calls.length;
    const logStart = h.gitcode.requestLog.length;
    let run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-private", scope: "all" });
    assert.equal(run.conclusion, "failure");
    const request = await h.readDataJson("requests/req-sync-private.json");
    assert.equal(request.result.sync.status, "partial");
    assert.equal(request.result.sync.removedCount, 2);
    const index = await getIndex(h);
    assert.equal(index.repos.find((item) => item.id === "102").status, "forbidden");
    assert.equal(index.repos.find((item) => item.id === "102").accessRevoked, true);
    assert.ok(!index.issues.some((item) => item.repoId === "102"));
    assert.ok(index.issues.some((item) => item.repoId === "101"));
    assert.ok(!h.dataPaths().some((path) => /^(issues|reviews)\/102-/.test(path)));
    assert.equal(h.ai.calls.length, callsBefore, "no model call should be made when the repository is no longer public");
    assert.ok(!h.ai.calls.some((call) => JSON.stringify(call.user).includes("PRIVATE-REPO")));
    const dataText = JSON.stringify(await Promise.all(h.dataPaths().filter((p) => p.endsWith(".json")).map((p) => h.readDataJson(p))));
    assert.ok(!dataText.includes("PRIVATE-REPO"));
    assert.ok(!h.gitcode.requestLog.slice(logStart).some((entry) => entry.path.includes("/repos/team/atlas-sdk/issues/")));
    run = await h.dispatchAndWait("publish.yml", {
      request_id: "req-pub-private-now", issue_key: "102-7", expected_version: oldSdk.discussionVersion, body: "私有化之后不应发送"
    });
    const blocked = await h.readDataJson("requests/req-pub-private-now.json");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.result.reason, "target_forbidden");
    assert.equal(h.gitcode.writeLog.length, 0);

    repo.private = 0;
    repo.public = 1;
    run = await h.dispatchAndWait("sync.yml", { request_id: "req-sync-public-again", scope: "all" });
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    const restored = await getIndex(h);
    assert.equal(restored.repos.find((item) => item.id === "102").status, "ok");
    assert.ok(restored.issues.some((item) => item.key === "102-7"));
    assert.ok(restored.issues.some((item) => item.key === "102-77"));
  } finally {
    await h.close();
  }
});

test("GitCode 线上兼容：progressing 查询被 400 拒绝时完整回退 state=all 并本地过滤", async () => {
  const h = await startHarness();
  try {
    h.gitcode.rejectProgressingState = true;
    const run = await configureInitial(h);
    assert.equal(run.conclusion, "success", h.logsForRun(run.id));
    const index = await getIndex(h);
    assert.deepEqual(index.issues.map((item) => item.key).sort(), ["101-7", "101-9", "102-7", "102-8"]);
    assert.ok(index.issues.some((item) => item.key === "101-9" && item.state === "progressing"));
    assert.ok(!index.issues.some((item) => item.key === "101-6"), "closed issue must be filtered out locally");
    assert.ok(h.gitcode.requestLog.some((entry) => entry.path.includes("/user/issues") && entry.path.includes("state=all")));
    const request = await h.readDataJson("requests/req-config-0001.json");
    assert.equal(request.status, "succeeded");
    assert.equal(request.result.sync.newCount, 4);
  } finally {
    await h.close();
  }
});

test("权限：非所有者触发工作流被拒绝且不读凭证、不写入；只读 GitHub 令牌无法派发", async () => {
  const h = await startHarness();
  try {
    await configureInitial(h);
    const issue = await h.readDataJson("issues/101-7.json");
    const calls = h.ai.calls.length;
    const run = await h.dispatchAndWait("publish.yml", {
      request_id: "req-pub-other-actor", issue_key: "101-7", expected_version: issue.discussionVersion, body: "非所有者不应发送"
    }, OTHER_GH_TOKEN);
    assert.equal(run.conclusion, "failure");
    assert.equal(await h.readDataJson("requests/req-pub-other-actor.json"), null);
    assert.equal(h.gitcode.writeLog.length, 0);
    assert.equal(h.ai.calls.length, calls);
    assert.match(h.logsForRun(run.id), /只有看板所有者/);

    const response = await fetch(`${h.github.apiBase}/repos/${h.github.owner}/${h.github.repo}/actions/workflows/generate.yml/dispatches`, {
      method: "POST",
      headers: { Authorization: `Bearer ${READONLY_GH_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "main", inputs: { request_id: "req-readonly", issue_key: "101-7", expected_version: issue.discussionVersion, supplement: "" } })
    });
    assert.equal(response.status, 403);
    assert.equal(h.gitcode.writeLog.length, 0);
    assert.equal(h.ai.calls.length, calls);
  } finally {
    await h.close();
  }
});

test("并发提交：基于最新数据树重放，不覆盖其他任务的写入", async () => {
  const h = await startHarness();
  try {
    const { GitHubDataClient } = await import("../scripts/lib/github-data.mjs");
    const data = new GitHubDataClient({
      token: OWNER_GH_TOKEN, owner: h.github.owner, repo: h.github.repo, branch: "data",
      apiUrl: h.github.apiBase, retryDelayMs: 0, maxAttempts: 10
    });
    await data.mutate(async (tx) => { tx.writeJson("config/repos.json", { version: 1, repos: [] }); return null; }, { message: "init" });
    await Promise.all([
      data.mutate(async (tx) => {
        const current = (await tx.readJson("concurrent-log.json")) || { entries: [] };
        current.entries.push("first");
        tx.writeJson("concurrent-log.json", current);
        return null;
      }, { message: "first concurrent write" }),
      data.mutate(async (tx) => {
        const current = (await tx.readJson("concurrent-log.json")) || { entries: [] };
        current.entries.push("second");
        tx.writeJson("concurrent-log.json", current);
        return null;
      }, { message: "second concurrent write" })
    ]);
    const log = await h.readDataJson("concurrent-log.json");
    assert.deepEqual(log.entries.sort(), ["first", "second"]);
  } finally {
    await h.close();
  }
});
