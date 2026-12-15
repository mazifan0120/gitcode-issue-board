import { AppError, redactSecrets, safeErrorMessage, serializableError, secretValuesFromEnv } from "./errors.mjs";
import { GitHubDataClient } from "./github-data.mjs";
import { GitCodeClient } from "./gitcode.mjs";

export function assertAuthorizedJob(env = process.env) {
  const owner = String(env.OWNER_GITHUB_ID ?? "").trim();
  const allowed = String(env.BOARD_ALLOWED_OWNER_ID ?? "").trim();
  if (env.BOARD_AUTHORIZED !== "true" || !/^[1-9]\d*$/.test(owner) || allowed !== owner) {
    throw new AppError("工作流未通过操作者授权校验，已停止执行", { code: "unauthorized_actor" });
  }
  return owner;
}

export function parseGitHubRepository(env = process.env) {
  const [owner, repo, ...rest] = String(env.GITHUB_REPOSITORY ?? "").split("/");
  if (!owner || !repo || rest.length) throw new AppError("缺少 GITHUB_REPOSITORY", { code: "missing_github_repository" });
  return { owner, repo };
}

export function githubFromEnv(env = process.env) {
  const { owner, repo } = parseGitHubRepository(env);
  return new GitHubDataClient({
    token: env.GITHUB_TOKEN,
    owner,
    repo,
    branch: env.DATA_BRANCH || "data",
    apiUrl: env.GITHUB_API_URL || "https://api.github.com",
    retryDelayMs: env.BOARD_RETRY_DELAY_MS !== undefined ? Number(env.BOARD_RETRY_DELAY_MS) : 80
  });
}

export function gitcodeReadFromEnv(env = process.env) {
  if (!env.GITCODE_READ_TOKEN) throw new AppError("未配置 GITCODE_READ_TOKEN", { code: "missing_gitcode_read_token" });
  return new GitCodeClient({
    token: env.GITCODE_READ_TOKEN,
    baseUrl: env.GITCODE_API_BASE || undefined,
    maxRetries: env.GITCODE_MAX_RETRIES !== undefined ? Number(env.GITCODE_MAX_RETRIES) : 3,
    retryBaseMs: env.GITCODE_RETRY_BASE_MS !== undefined ? Number(env.GITCODE_RETRY_BASE_MS) : 700
  });
}

export function gitcodePublishFromEnv(env = process.env) {
  if (!env.GITCODE_PUBLISH_TOKEN) throw new AppError("未配置 GITCODE_PUBLISH_TOKEN", { code: "missing_gitcode_publish_token" });
  return new GitCodeClient({
    token: env.GITCODE_PUBLISH_TOKEN,
    baseUrl: env.GITCODE_API_BASE || undefined,
    maxRetries: env.GITCODE_MAX_RETRIES !== undefined ? Number(env.GITCODE_MAX_RETRIES) : 3,
    retryBaseMs: env.GITCODE_RETRY_BASE_MS !== undefined ? Number(env.GITCODE_RETRY_BASE_MS) : 700,
    timeoutMs: env.GITCODE_PUBLISH_TIMEOUT_MS !== undefined ? Number(env.GITCODE_PUBLISH_TIMEOUT_MS) : 30_000
  });
}

export function runtimeInfo(env = process.env) {
  return {
    runId: String(env.GITHUB_RUN_ID ?? ""),
    actorId: String(env.BOARD_ALLOWED_OWNER_ID ?? env.OWNER_GITHUB_ID ?? ""),
    actorLogin: String(env.GITHUB_ACTOR ?? ""),
    event: String(env.GITHUB_EVENT_NAME ?? "")
  };
}

export function actorFromEnv(env = process.env) {
  return {
    id: String(env.BOARD_ALLOWED_OWNER_ID ?? env.OWNER_GITHUB_ID ?? ""),
    login: String(env.GITHUB_TRIGGERING_ACTOR ?? env.GITHUB_ACTOR ?? "")
  };
}

export async function markWorkflowRun(client, requestId, env = process.env) {
  if (!env.GITHUB_RUN_ID) return;
  await client.mutate(async (tx) => {
    const existing = await tx.readJson(`requests/${requestId}.json`);
    if (!existing || existing.runId === String(env.GITHUB_RUN_ID)) return;
    existing.runId = String(env.GITHUB_RUN_ID);
    existing.updatedAt = new Date().toISOString();
    tx.writeJson(`requests/${requestId}.json`, existing);
    const idx = await tx.readJson("requests/index.json");
    if (idx?.requests) {
      const entry = idx.requests.find((item) => item.id === requestId);
      if (entry) entry.runId = existing.runId;
      idx.updatedAt = existing.updatedAt;
      tx.writeJson("requests/index.json", idx);
    }
  }, { message: `chore(data): link workflow run for ${requestId}` });
}

export async function runEntrypoint(action, main, env = process.env) {
  const secrets = secretValuesFromEnv(env);
  try {
    await main(env);
  } catch (error) {
    const message = safeErrorMessage(error, secrets);
    process.stderr.write(`[${action}] ${message}\n`);
    if (env.BOARD_DEBUG_STACK === "1" && error?.stack) {
      process.stderr.write(`${redactSecrets(error.stack, secrets)}\n`);
    }
    process.exitCode = 1;
  }
}

export function errorForRecord(error, env = process.env) {
  return serializableError(error, secretValuesFromEnv(env));
}
