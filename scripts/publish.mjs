import { assertAuthorizedJob, githubFromEnv, runEntrypoint, actorFromEnv } from "./lib/runtime.mjs";
import { runPublishOperation } from "./lib/publish-core.mjs";

await runEntrypoint("publish", async (env) => {
  assertAuthorizedJob(env);
  const data = githubFromEnv(env);
  const result = await runPublishOperation({
    env,
    data,
    requestId: env.REQUEST_ID,
    key: env.ISSUE_KEY,
    expectedVersion: env.EXPECTED_VERSION,
    body: env.BODY ?? "",
    actor: actorFromEnv(env)
  });
  const request = result.request;
  process.stdout.write(`发布任务 ${request.id}：${request.status}${request.summary ? `（${request.summary}）` : ""}\n`);
  if (request.status !== "succeeded") process.exitCode = 2;
});
