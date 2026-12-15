import { assertAuthorizedJob, githubFromEnv, gitcodeReadFromEnv, runEntrypoint, actorFromEnv } from "./lib/runtime.mjs";
import { runSyncOperation } from "./lib/sync-core.mjs";

await runEntrypoint("sync", async (env) => {
  assertAuthorizedJob(env);
  const data = githubFromEnv(env);
  const gitcode = gitcodeReadFromEnv(env);
  const result = await runSyncOperation({
    env,
    data,
    gitcode,
    requestId: env.REQUEST_ID,
    scopeInput: env.SYNC_SCOPE || "all",
    actor: actorFromEnv(env),
    requestAction: "sync",
    createRequest: true,
    finalizeRequest: true
  });
  const request = result.request;
  process.stdout.write(`同步任务 ${request.id}：${request.status}；${request.summary || ""}\n`);
  if (request.status === "failed" || request.status === "blocked") process.exitCode = 2;
});
