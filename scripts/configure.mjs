import { assertAuthorizedJob, githubFromEnv, runtimeInfo, runEntrypoint, actorFromEnv } from "./lib/runtime.mjs";
import { runConfigureOperation } from "./lib/configure-core.mjs";

await runEntrypoint("configure", async (env) => {
  assertAuthorizedJob(env);
  const data = githubFromEnv(env);
  const actor = actorFromEnv(env);
  const result = await runConfigureOperation({
    env,
    data,
    requestId: env.REQUEST_ID,
    changes: env.CONFIGURE_CHANGES,
    actor
  });
  const request = result.request;
  process.stdout.write(`设置任务 ${request.id}：${request.status}${request.summary ? `（${request.summary}）` : ""}\n`);
  if (request.status === "failed" || request.status === "blocked") process.exitCode = 2;
});
