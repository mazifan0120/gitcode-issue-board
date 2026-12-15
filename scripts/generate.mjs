import { assertAuthorizedJob, githubFromEnv, runEntrypoint, actorFromEnv } from "./lib/runtime.mjs";
import { runGenerateOperation } from "./lib/generate-core.mjs";

await runEntrypoint("generate", async (env) => {
  assertAuthorizedJob(env);
  const data = githubFromEnv(env);
  const result = await runGenerateOperation({
    env,
    data,
    requestId: env.REQUEST_ID,
    key: env.ISSUE_KEY,
    expectedVersion: env.EXPECTED_VERSION,
    supplement: env.SUPPLEMENT || "",
    actor: actorFromEnv(env)
  });
  const request = result.request;
  process.stdout.write(`生成任务 ${request.id}：${request.status}${request.summary ? `（${request.summary}）` : ""}\n`);
  if (request.status !== "succeeded") process.exitCode = 2;
});
