import { AIClient, getAIConfig } from "./lib/ai.mjs";
import { AppError } from "./lib/errors.mjs";
import { assertAuthorizedJob, runEntrypoint } from "./lib/runtime.mjs";

await runEntrypoint("ai-health-check", async (env) => {
  assertAuthorizedJob(env);
  const config = getAIConfig(env);
  if (!config) {
    throw new AppError("AI 配置不完整：需要 AI_PROTOCOL、AI_BASE_URL、AI_MODEL 与 Secret AI_API_KEY。", { code: "ai_not_configured" });
  }
  const client = new AIClient(config, { timeoutMs: 45_000, maxOutputTokens: 160 });
  const startedAt = Date.now();
  const text = await client.complete(
    "你是 API 配置健康检查助手。只输出一个 JSON 对象，不要输出 Markdown 代码围栏。",
    '请原样输出这个 JSON：{"status":"ok","message":"中文短句"}'
  );
  let parsed = null;
  try {
    const raw = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.status !== "ok" || typeof parsed.message !== "string" || !parsed.message.trim()) {
    throw new AppError("模型有返回文本，但不是约定的 JSON；该地址可能与当前 openai 协议适配器不兼容。", {
      code: "ai_unexpected_health_response"
    });
  }
  process.stdout.write(`AI 配置有效：协议=${config.protocol}，模型=${config.model}，耗时=${Date.now() - startedAt}ms，返回格式正确\n`);
});
