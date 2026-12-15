import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AppError, safeErrorMessage } from "./lib/errors.mjs";
import { readResponseBody, responseMessage } from "./lib/http.mjs";

async function githubGet(env, path) {
  const base = String(env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  const response = await fetch(`${base}${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "X-GitHub-Api-Version": "2022-11-28"
    },
    signal: AbortSignal.timeout(20_000)
  });
  const { data, text } = await readResponseBody(response);
  if (!response.ok) {
    throw new AppError(`GitHub API 校验失败（HTTP ${response.status}）：${responseMessage(data, text, "无法读取运行信息")}`, {
      code: "authorize_github_api_failed",
      status: response.status
    });
  }
  return data;
}

function writeOutputs(values) {
  if (!process.env.GITHUB_OUTPUT) return;
  const lines = Object.entries(values).map(([key, value]) => `${key}=${String(value).replace(/[\r\n]/g, " ")}\n`).join("");
  appendFileSync(process.env.GITHUB_OUTPUT, lines, "utf8");
}

export function evaluateRunAuthorization({ run, repositoryInfo, ownerGithubId, expectedWorkflow, eventName }) {
  const ownerId = String(ownerGithubId ?? "").trim();
  if (!/^[1-9]\d*$/.test(ownerId)) throw new AppError("OWNER_GITHUB_ID 变量缺失或格式不正确", { code: "missing_owner_variable" });
  if (!run || !repositoryInfo) throw new AppError("无法读取工作流运行或仓库信息", { code: "authorize_missing_context" });
  const runPath = String(run.path ?? "").replace(/^\/+/, "").replace(/@[^/]+$/, "");
  if (!runPath || !runPath.endsWith(`.github/workflows/${expectedWorkflow}`)) {
    throw new AppError("工作流路径与预期不符", { code: "authorize_wrong_workflow" });
  }
  const event = String(run.event ?? eventName ?? "");
  const defaultBranch = String(repositoryInfo.default_branch ?? "");
  if (!defaultBranch || String(run.head_branch ?? "") !== defaultBranch) {
    throw new AppError("任务必须从默认分支发起", { code: "authorize_wrong_branch" });
  }
  if (run.head_repository?.full_name && repositoryInfo.full_name && run.head_repository.full_name !== repositoryInfo.full_name) {
    throw new AppError("任务来源仓库与当前看板仓库不符", { code: "authorize_wrong_repository" });
  }
  if (event === "workflow_dispatch") {
    if (String(run.actor?.id ?? "") !== ownerId || String(run.triggering_actor?.id ?? "") !== ownerId) {
      throw new AppError("只有看板所有者可以触发手动任务", { code: "unauthorized_actor" });
    }
    return { ownerId, actorLogin: String(run.triggering_actor?.login ?? "") };
  }
  if (event === "schedule") {
    if (expectedWorkflow !== "sync.yml") throw new AppError("该工作流不允许定时运行", { code: "authorize_wrong_event" });
    return { ownerId, actorLogin: "schedule" };
  }
  throw new AppError("不支持的工作流触发方式", { code: "authorize_wrong_event" });
}

async function main() {
  const env = process.env;
  const expectedWorkflow = process.argv[2];
  if (!expectedWorkflow || !/^[a-z-]+\.yml$/.test(expectedWorkflow)) throw new AppError("缺少预期工作流名称");
  const repo = String(env.GITHUB_REPOSITORY ?? "");
  if (!/^[^/]+\/[^/]+$/.test(repo)) throw new AppError("缺少 GITHUB_REPOSITORY");
  if (!env.GITHUB_RUN_ID) throw new AppError("缺少 GITHUB_RUN_ID");
  const [run, repositoryInfo] = await Promise.all([
    githubGet(env, `/repos/${repo}/actions/runs/${env.GITHUB_RUN_ID}`),
    githubGet(env, `/repos/${repo}`),
  ]);
  const result = evaluateRunAuthorization({
    run,
    repositoryInfo,
    ownerGithubId: env.OWNER_GITHUB_ID,
    expectedWorkflow,
    eventName: env.GITHUB_EVENT_NAME
  });
  writeOutputs({ authorized: "true", owner_id: result.ownerId, actor_login: result.actorLogin });
  process.stdout.write(`操作者与默认分支校验通过（${expectedWorkflow}）\n`);
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((error) => {
    process.stderr.write(`[authorize] ${safeErrorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
