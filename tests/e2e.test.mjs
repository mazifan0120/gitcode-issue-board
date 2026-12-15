import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { startHarness, createStaticServer, waitFor, OWNER_GH_TOKEN } from "./helpers/harness.mjs";

const ANALYSIS = { maxFiles: 6, maxFileChars: 8000, maxTotalChars: 32000, recentComments: 12, includeRelatedTests: true };
const TITLE_A7 = "上传大文件时请求在 30 秒后超时";
const TITLE_B7 = "Python SDK 重试时未遵循 Retry-After 响应头";
const TITLE_B8 = "为批量导出接口增加 CSV 格式支持";
const TITLE_A9 = "并发请求下偶发重复创建任务";

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
].filter(Boolean);
const chromePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));

async function bootstrapHarness() {
  const harness = await startHarness();
  await harness.dispatchAndWait("configure.yml", {
    request_id: "req-config-boot",
    changes: JSON.stringify({
      existing: [],
      newRepos: [{ input: "team/atlas-api", enabled: true }, { input: "team/atlas-sdk", enabled: true }],
      analysis: ANALYSIS
    })
  });
  return harness;
}

async function openApp(harness, options = {}) {
  const staticServer = await createStaticServer(harness.staticConfig);
  const browser = await chromium.launch({ executablePath: chromePath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const context = await browser.newContext({ viewport: options.viewport || { width: 1440, height: 1120 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.stack || error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("status of 404")) pageErrors.push(`console: ${message.text()}`);
  });
  await page.goto(staticServer.url, { waitUntil: "networkidle" });
  return {
    page,
    pageErrors,
    async close() {
      await browser.close();
      await staticServer.close();
    }
  };
}

async function connectUi(page, token = OWNER_GH_TOKEN) {
  await page.click("#connect-open");
  await page.fill("#github-token", token);
  await page.click("#connect-submit");
  await page.waitForSelector("#auth-summary .auth-connected", { timeout: 10_000 });
}

async function openIssue(page, titleFragment) {
  const card = page.locator(".issue-card").filter({ has: page.locator(".issue-title", { hasText: titleFragment }) }).first();
  assert.ok(await card.count(), `card should exist: ${titleFragment}`);
  if (!(await card.evaluate((node) => node.classList.contains("open")))) {
    await card.locator(".issue-summary").click();
  }
  await page.waitForFunction((title) => document.querySelector(".issue-card.open .issue-title")?.textContent.includes(title), titleFragment);
  await page.waitForSelector(".issue-card.open .duo", { timeout: 10_000 });
  return page.locator(".issue-card.open");
}

async function waitPanelText(page, text, timeout = 15_000) {
  await page.waitForFunction((wanted) => document.querySelector(".issue-card.open .operation-panel")?.innerText.includes(wanted), text, { timeout });
}

async function waitEditor(page, predicate, timeout = 15_000) {
  await page.waitForFunction(({ body, nonEmpty }) => {
    const value = document.querySelector('.issue-card.open [data-role="editor"]')?.value ?? "";
    return body !== null ? value === body : nonEmpty ? value.length > 0 : value.length === 0;
  }, { body: predicate.body ?? null, nonEmpty: Boolean(predicate.nonEmpty) }, { timeout });
}

test("浏览器验收：匿名只读 → 连接 GitHub → 配置 A/B 首次同步 → 刷新失效且令牌不入存储", { skip: !chromePath, timeout: 90_000 }, async () => {
  const h = await startHarness();
  let app;
  try {
    app = await openApp(h);
    const { page, pageErrors } = app;
    assert.match(await page.locator(".state-card").innerText(), /还没有配置 GitCode 仓库/);
    assert.match(await page.locator("#auth-summary").innerText(), /匿名只读/);
    assert.equal(await page.locator("#refresh-button").isDisabled(), true);
    await page.click("#connect-open");
    assert.equal(await page.locator("#github-token").getAttribute("type"), "password");
    const tokenLink = await page.locator(".token-link").getAttribute("href");
    assert.match(tokenLink, /settings\/personal-access-tokens\/new/);
    assert.match(tokenLink, /actions=write/);
    assert.match(tokenLink, /contents=read/);
    await page.fill("#github-token", OWNER_GH_TOKEN);
    await page.click("#connect-submit");
    await page.waitForSelector("#auth-summary .auth-connected", { timeout: 10_000 });
    assert.match(await page.locator("#auth-summary").innerText(), /@board-owner/);
    assert.equal(await page.locator("#github-token").inputValue(), "");
    await page.waitForFunction(() => document.querySelector("#settings-dialog").open === true);
    await page.fill("#settings-new-repos", "team/atlas-api\nhttps://gitcode.com/team/atlas-sdk\nteam/atlas-api");
    await page.click("#settings-save");
    await page.waitForFunction(() => document.querySelector("#settings-dialog").open === false);
    await page.waitForFunction(() => document.querySelectorAll(".issue-card").length === 4, null, { timeout: 25_000 });
    await page.waitForSelector(".issue-card.open .duo");
    await waitFor(async () => (await page.locator("#global-notice").innerText()).includes("首次同步已完成"), { timeout: 10_000 });
    const titles = await page.locator(".issue-title").allInnerTexts();
    assert.equal(titles.length, 4);
    assert.ok(titles.includes(TITLE_A7) && titles.includes(TITLE_B7));
    assert.ok(!titles.some((title) => title.includes("未配置仓库") || title.includes("已分派给同事") || title.includes("已关闭")));
    const tabsText = (await page.locator("#status-tabs").innerText()).replace(/\s+/g, " ");
    assert.match(tabsText, /全部 4/);
    assert.match(tabsText, /待处理 2/);
    assert.match(tabsText, /已回复 2/);
    assert.match(await page.locator("#draft-toggle").innerText(), /0/);
    assert.equal(h.gitcode.writeLog.length, 0);
    assert.equal(h.ai.calls.length, 4);
    const config = await h.readDataJson("config/repos.json");
    assert.deepEqual(config.repos.map((repo) => repo.fullName), ["team/atlas-api", "team/atlas-sdk"]);
    assert.equal(JSON.stringify(h.github.dispatchLog).includes(OWNER_GH_TOKEN), false);
    const storedText = JSON.stringify(localStorageSnapshot(await page));
    assert.equal(storedText.includes(OWNER_GH_TOKEN), false);
    assert.equal(JSON.stringify(await h.readDataJson("requests/req-config-0001.json")).includes(OWNER_GH_TOKEN), false);

    // 刷新后必须重新连接；公开结果仍可匿名读取，但不可编辑或触发工作流。
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(".issue-card");
    assert.match(await page.locator("#auth-summary").innerText(), /匿名只读/);
    assert.equal(await page.locator("#refresh-button").isDisabled(), true);
    assert.equal(await page.locator(".issue-card.open [data-role=\"editor\"]").isDisabled(), true);
    assert.equal(await page.locator(".issue-card.open [data-action=\"generate\"]").isDisabled(), true);
    assert.equal(await page.locator(".issue-card.open [data-action=\"publish\"]").isDisabled(), true);
    assert.equal(await page.locator("#open-settings").isHidden(), true);
    const noToken = await page.evaluate((token) => {
      const all = [];
      for (let i = 0; i < localStorage.length; i += 1) all.push(localStorage.getItem(localStorage.key(i)));
      for (let i = 0; i < sessionStorage.length; i += 1) all.push(sessionStorage.getItem(sessionStorage.key(i)));
      return !all.some((value) => String(value).includes(token))
        && !location.href.includes(token)
        && !document.documentElement.innerHTML.includes(token);
    }, OWNER_GH_TOKEN);
    assert.equal(noToken, true);
    assert.deepEqual(pageErrors, []);
  } finally {
    if (app) await app.close();
    await h.close();
  }
});

function localStorageSnapshot(page) {
  return page.evaluate(() => {
    const result = {};
    for (let i = 0; i < localStorage.length; i += 1) result[localStorage.key(i)] = localStorage.getItem(localStorage.key(i));
    return result;
  });
}

test("浏览器验收：同号草稿隔离、重新打开恢复本地修改、迟到生成不覆盖新输入也不写错 Issue", { skip: !chromePath, timeout: 100_000 }, async () => {
  const h = await bootstrapHarness();
  let app;
  try {
    app = await openApp(h);
    const { page, pageErrors } = app;
    await page.waitForSelector(".issue-card");
    await connectUi(page);
    await page.waitForSelector(".issue-card.open .duo");
    await openIssue(page, TITLE_A7);
    const editor = page.locator('.issue-card.open [data-role="editor"]');
    await page.locator(".issue-card.open details.supplement summary").click();
    await page.fill('.issue-card.open [data-role="supplement"]', "请简洁一些，并提醒补充脱敏日志");
    await page.locator('.issue-card.open [data-action="generate"]').click();
    await waitEditor(page, { nonEmpty: true }, 15_000);
    assert.equal(await editor.inputValue(), h.ai.generationBody);
    await waitPanelText(page, "生成稿已填入");
    assert.equal(h.gitcode.writeLog.length, 0);
    const generationCall = h.ai.calls.filter((call) => call.kind === "generation").at(-1);
    assert.equal(generationCall.user.supplement, "请简洁一些，并提醒补充脱敏日志");
    assert.ok(generationCall.user.evidence.length > 0);

    await editor.fill("A 仓库 7 号的本地草稿");
    await page.waitForFunction(() => document.querySelector('.issue-card.open [data-role="draft-status"]')?.textContent.includes("已自动保存"));
    assert.match(await page.locator("#draft-toggle").innerText(), /1/);
    await openIssue(page, TITLE_B7);
    await waitEditor(page, { body: "" });
    await page.locator('.issue-card.open [data-role="editor"]').fill("B 仓库 7 号的本地草稿");
    await openIssue(page, TITLE_A7);
    await waitEditor(page, { body: "A 仓库 7 号的本地草稿" });
    await openIssue(page, TITLE_B7);
    await waitEditor(page, { body: "B 仓库 7 号的本地草稿" });

    // 重新打开：先匿名只读，再重新连接同账号，恢复本地修改。
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".issue-card");
    await connectUi(page);
    await page.waitForSelector(".issue-card.open .duo");
    await openIssue(page, TITLE_A7);
    await waitEditor(page, { body: "A 仓库 7 号的本地草稿" });
    await openIssue(page, TITLE_B7);
    await waitEditor(page, { body: "B 仓库 7 号的本地草稿" });

    // 生成期间继续输入：迟到结果不能覆盖新文字。
    await openIssue(page, TITLE_A9);
    await page.locator('.issue-card.open [data-role="editor"]').fill("生成前已有内容");
    h.ai.generationDelayMs = 900;
    h.ai.generationBody = "模型迟到回复：绝不覆盖用户新输入";
    await page.locator('.issue-card.open [data-action="generate"]').click();
    await page.waitForFunction(() => document.querySelector("#confirm-dialog").open === true);
    assert.match(await page.locator("#confirm-title").innerText(), /覆盖当前正文/);
    await page.click("#confirm-ok");
    await waitPanelText(page, "正在生成回复");
    await page.locator('.issue-card.open [data-role="editor"]').fill("生成前已有内容，用户新输入");
    await waitPanelText(page, "生成稿已保存，但未覆盖当前草稿", 15_000);
    assert.equal(await page.locator('.issue-card.open [data-role="editor"]').inputValue(), "生成前已有内容，用户新输入");
    assert.ok((await page.locator('.issue-card.open [data-role="editor"]').inputValue()).includes("用户新输入"));

    // 延迟生成期间切换 Issue：结果只回到原目标 B#8，不写入当前查看的 B#7。
    h.ai.generationDelayMs = 850;
    h.ai.generationBody = "正确目标 B8 的生成草稿";
    await openIssue(page, TITLE_B8);
    await waitEditor(page, { body: "" });
    await page.locator('.issue-card.open [data-action="generate"]').click();
    await waitPanelText(page, "正在生成回复");
    await openIssue(page, TITLE_B7);
    await page.locator('.issue-card.open [data-role="editor"]').fill("B7 新编辑保持，不被 B8 的结果污染");
    await page.waitForTimeout(1200);
    assert.equal(await page.locator('.issue-card.open [data-role="editor"]').inputValue(), "B7 新编辑保持，不被 B8 的结果污染");
    await openIssue(page, TITLE_B8);
    await waitEditor(page, { body: "正确目标 B8 的生成草稿" });
    await waitPanelText(page, "生成稿已填入");
    await openIssue(page, TITLE_B7);
    await waitEditor(page, { body: "B7 新编辑保持，不被 B8 的结果污染" });
    assert.equal(h.gitcode.writeLog.length, 0, "生成与编辑期间不得自动发布");
    assert.equal(h.github.dispatchLog.filter((entry) => entry.file === "publish.yml").length, 0);
    assert.deepEqual(pageErrors, []);
  } finally {
    if (app) await app.close();
    await h.close();
  }
});

test("浏览器验收：连点发布只写一条、回显新评论、发布中继续编辑保留新稿、新动态复核后重发", { skip: !chromePath, timeout: 100_000 }, async () => {
  const h = await bootstrapHarness();
  let app;
  try {
    app = await openApp(h);
    const { page, pageErrors } = app;
    await page.waitForSelector(".issue-card");
    await connectUi(page);
    await page.waitForSelector(".issue-card.open .duo");
    const card = await openIssue(page, TITLE_A7);
    const editor = card.locator('[data-role="editor"]');
    const firstBody = "第一次发布的最终正文。\n\n第二段：仅发送编辑框中的内容。";
    await editor.fill(firstBody);
    await page.evaluate(() => {
      const button = document.querySelector('.issue-card.open [data-action="publish"]');
      button.click();
      button.click();
    });
    await waitPanelText(page, "回复已发布到 GitCode", 15_000);
    assert.equal(h.gitcode.writeLog.length, 1);
    assert.equal(h.gitcode.writeLog[0].body, firstBody);
    assert.equal(h.github.dispatchLog.filter((entry) => entry.file === "publish.yml").length, 1);
    await waitEditor(page, { body: "" });
    assert.equal(await editor.inputValue(), "");
    assert.match(await card.locator(".badge").innerText(), /已回复/);
    assert.equal(await card.locator(".feedback-success a", { hasText: "查看新评论" }).count(), 1);
    assert.equal(await card.locator('.feedback-success a[href^="https://gitcode.com/team/atlas-api/issues/7#issuecomment-"]').count() >= 1, true);
    assert.equal(JSON.parse(await page.evaluate(() => {
      const key = Object.keys(localStorage).find((item) => item.includes(":draft:101-7"));
      return key ? localStorage.getItem(key) : "{}";
    })).body, "");

    // 发布正在进行时继续编辑：发送的是点击时快照，新编辑不得被清空。
    const snapshotBody = "点击发布时的正文快照。";
    const newerEdit = "发布期间的新编辑，必须保留。";
    h.gitcode.nextCommentBehavior = { mode: "delay_before_create", delayMs: 900 };
    await editor.fill(snapshotBody);
    await card.locator('[data-action="publish"]').click();
    await waitPanelText(page, "正在发布最终回复");
    await editor.fill(newerEdit);
    await waitPanelText(page, "回复已发布到 GitCode", 15_000);
    assert.equal(h.gitcode.writeLog.length, 2);
    assert.equal(h.gitcode.writeLog[1].body, snapshotBody);
    assert.equal(await editor.inputValue(), newerEdit);
    assert.match(await card.locator(".feedback-success").innerText(), /新输入|新草稿|保留/);
    const localDraft = JSON.parse(await page.evaluate(() => {
      const key = Object.keys(localStorage).find((item) => item.includes(":draft:101-7"));
      return key ? localStorage.getItem(key) : "{}";
    }));
    assert.equal(localDraft.body, newerEdit);

    // 编辑期间出现新评论：保留草稿、显示新增内容并中止本次提交；再次点击才发送。
    h.gitcode.addComment("team/atlas-api", 7, { author: h.gitcode.otherUser, body: "外部新评论：上传网关日志里显示 upstream timed out。" });
    const publishCountBeforeStale = h.gitcode.writeLog.length;
    await card.locator('[data-action="publish"]').click();
    await waitPanelText(page, "发布前发现新动态", 15_000);
    assert.equal(h.gitcode.writeLog.length, publishCountBeforeStale, "stale request must not write");
    assert.equal(await editor.inputValue(), newerEdit);
    await waitPanelText(page, "外部新评论：上传网关日志里显示 upstream timed out。");
    await page.waitForSelector(".issue-card.open .comments-list:has-text('外部新评论')");
    assert.match(await card.locator(".operation-panel").innerText(), /新增 1 条评论/);

    await card.locator('[data-action="publish"]').click();
    await waitPanelText(page, "回复已发布到 GitCode", 15_000);
    assert.equal(h.gitcode.writeLog.length, publishCountBeforeStale + 1);
    assert.equal(h.gitcode.writeLog.at(-1).body, newerEdit);
    await waitEditor(page, { body: "" });

    // 转派：显示阻止原因并保留草稿，GitCode 不新增评论。
    const blockedDraft = "转派之后不应该发出的回复。";
    await editor.fill(blockedDraft);
    h.gitcode.issues.get("101-7").assignees = [{ id: "gc-9", login: "other_dev", name: "Other Dev" }];
    const writesBeforeBlocked = h.gitcode.writeLog.length;
    await card.locator('[data-action="publish"]').click();
    await waitPanelText(page, "发布已阻止", 15_000);
    assert.match(await card.locator(".feedback-error").innerText(), /转派|指派/);
    assert.equal(await editor.inputValue(), blockedDraft);
    assert.equal(h.gitcode.writeLog.length, writesBeforeBlocked);
    assert.deepEqual(pageErrors, []);
  } finally {
    if (app) await app.close();
    await h.close();
  }
});

test("浏览器验收：发布超时显示待核实、保留草稿并禁用发布；重新核对成功且不重复评论", { skip: !chromePath, timeout: 90_000 }, async () => {
  const h = await bootstrapHarness();
  let app;
  try {
    app = await openApp(h);
    const { page, pageErrors } = app;
    await page.waitForSelector(".issue-card");
    await connectUi(page);
    await page.waitForSelector(".issue-card.open .duo");
    const card = await openIssue(page, TITLE_B7);
    const editor = card.locator('[data-role="editor"]');
    const body = "发布超时测试正文：即使结果未知，也绝不能重复发送。";
    await editor.fill(body);
    h.publishTimeoutMs = 300;
    h.gitcode.nextCommentBehavior = { mode: "create_then_delay", delayMs: 1200 };
    await card.locator('[data-action="publish"]').click();
    await waitPanelText(page, "评论状态待核实", 15_000);
    assert.equal(await editor.inputValue(), body);
    assert.equal(h.gitcode.writeLog.length, 1);
    const request = await h.readDataJson("requests/index.json");
    assert.equal(request.requests[0].status, "unknown");
    assert.equal(await card.locator('[data-action="publish"]').isDisabled(), true);
    assert.equal(await card.locator('[data-action="recheck"]').count(), 1);
    assert.match(await card.locator(".feedback-warning").innerText(), /不会自动重发|不会重发|不会重复/);

    h.publishTimeoutMs = 5000;
    await card.locator('[data-action="recheck"]').click();
    await waitPanelText(page, "回复已发布到 GitCode", 20_000);
    await waitEditor(page, { body: "" });
    assert.equal(h.gitcode.writeLog.length, 1, "reconcile must not create a second comment");
    const all = (await h.readDataJson("requests/index.json")).requests;
    const resolved = all.find((item) => item.id.startsWith("req-") && item.action === "publish" && item.status === "succeeded");
    assert.ok(resolved);
    assert.equal(resolved.result.reconciled, true);
    assert.equal(resolved.result.commentId, String(h.gitcode.writeLog[0].commentId));
    assert.equal(await card.locator(".badge").innerText(), "已回复");
    assert.deepEqual(pageErrors, []);
  } finally {
    if (app) await app.close();
    await h.close();
  }
});

test("浏览器验收：生成期间关闭并重新打开页面，重新连接后恢复查询并填入正确草稿", { skip: !chromePath, timeout: 90_000 }, async () => {
  const h = await bootstrapHarness();
  let app;
  try {
    app = await openApp(h);
    let page = app.page;
    await page.waitForSelector(".issue-card");
    await connectUi(page);
    await page.waitForSelector(".issue-card.open .duo");
    await openIssue(page, TITLE_A9);
    await waitEditor(page, { body: "" });
    h.ai.generationDelayMs = 1700;
    h.ai.generationBody = "关闭页面期间完成的生成稿， reconnect 后正确填入。";
    await page.locator('.issue-card.open [data-action="generate"]').click();
    await waitPanelText(page, "正在生成回复");
    await page.waitForTimeout(120);
    const savedTracked = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.endsWith(":tracked")).map(([, value]) => value).join(""));
    assert.ok(savedTracked.includes("baselineBody"));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForSelector(".issue-card");
    await connectUi(page);
    await page.waitForSelector(".issue-card.open .duo");
    await page.waitForFunction((expected) => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key && key.includes(":draft:101-9")) {
          try { if (JSON.parse(localStorage.getItem(key)).body === expected) return true; } catch { /* ignore */ }
        }
      }
      return false;
    }, h.ai.generationBody, { timeout: 15_000 });
    await openIssue(page, TITLE_A9);
    await waitEditor(page, { body: h.ai.generationBody });
    await waitPanelText(page, "生成稿已填入");
    assert.equal(h.gitcode.writeLog.length, 0);
    assert.deepEqual(app.pageErrors, []);
  } finally {
    if (app) await app.close();
    await h.close();
  }
});

test("浏览器验收：连续刷新合并同一范围、筛选与搜索、失败范围保留旧条目", { skip: !chromePath, timeout: 80_000 }, async () => {
  const h = await bootstrapHarness();
  let app;
  try {
    app = await openApp(h);
    const { page, pageErrors } = app;
    await page.waitForSelector(".issue-card");
    await connectUi(page);
    await page.waitForSelector(".issue-card.open .duo");
    const beforeDispatches = h.github.dispatchLog.filter((entry) => entry.file === "sync.yml").length;
    await page.evaluate(() => {
      const button = document.querySelector("#refresh-button");
      button.click();
      button.click();
      button.click();
    });
    await page.waitForFunction(() => document.querySelector("#global-notice")?.innerText.includes("同步完成"));
    const syncDispatches = h.github.dispatchLog.filter((entry) => entry.file === "sync.yml");
    assert.equal(syncDispatches.length - beforeDispatches, 1);
    const syncInputs = syncDispatches.at(-1).inputs;
    assert.equal(syncInputs.scope, "all");
    assert.equal(h.gitcode.writeLog.length, 0);

    // 搜索与状态、草稿筛选可组合；不改变底层 Issue 与草稿。
    await page.fill("#search-input", "Retry-After");
    await page.waitForFunction(() => document.querySelectorAll(".issue-card").length === 1);
    assert.match(await page.locator(".issue-title").innerText(), /Retry-After/);
    await page.fill("#search-input", "");
    await page.locator('#status-tabs [data-status="pending"]').click();
    await page.waitForFunction(() => document.querySelectorAll(".issue-card").length === 2);
    await page.locator("#draft-toggle").click();
    await page.waitForFunction(() => document.querySelectorAll(".issue-card").length === 0);
    assert.match(await page.locator("#content").innerText(), /没有符合筛选条件的 Issue/);
    await page.locator('[data-action="clear-filters"]').click();
    await page.waitForFunction(() => document.querySelectorAll(".issue-card").length === 4);

    // 选中仓库后只刷新该仓；旧快照仍保留，并显示失败范围。
    await openIssue(page, TITLE_A9);
    await page.locator('.issue-card.open [data-role="editor"]').fill("刷新失败时草稿仍在");
    await page.locator('#repo-nav [data-repo-id="101"]').click();
    await page.waitForFunction(() => document.querySelectorAll(".issue-card").length === 2);
    assert.equal(await page.locator("#refresh-scope").inputValue(), "101");
    h.gitcode.issues.get("101-9").title = "刷新失败时的远端新标题";
    h.gitcode.failNext.push({ kind: "list", state: "open", page: 1, status: 500 });
    await page.click("#refresh-button");
    await page.waitForFunction(() => document.querySelector("#global-notice")?.innerText.includes("同步失败"));
    await page.waitForFunction(() => document.querySelectorAll(".issue-card").length === 2);
    assert.ok((await page.locator("#content").innerText()).includes("并发请求下偶发重复创建任务"));
    assert.equal(await page.locator("#refresh-scope").inputValue(), "101");
    await openIssue(page, TITLE_A9);
    assert.equal(await page.locator('.issue-card.open [data-role="editor"]').inputValue(), "刷新失败时草稿仍在");
    assert.match(await page.locator(".issue-card.open .flag-stale").innerText(), /快照过期/);
    assert.equal(await page.locator('.issue-card.open [data-action="publish"]').isDisabled(), true);
    assert.match(await page.locator('.issue-card.open [data-action="publish"]').getAttribute("title"), /过期|刷新/);
    assert.equal(h.gitcode.writeLog.length, 0);
    const calls = h.ai.calls.length;
    // 完整刷新后恢复。
    await page.click("#refresh-button");
    await page.waitForFunction(() => document.querySelector("#global-notice")?.innerText.includes("同步完成"));
    await page.waitForFunction((title) => document.querySelector(".issue-card.open .issue-title")?.textContent.includes(title), "刷新失败时的远端新标题", { timeout: 15_000 });
    assert.equal(await page.locator('.issue-card.open [data-role="editor"]').inputValue(), "刷新失败时草稿仍在");
    assert.ok(h.ai.calls.length > calls);
    assert.deepEqual(pageErrors, []);
  } finally {
    if (app) await app.close();
    await h.close();
  }
});
