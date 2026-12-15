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
  let text;
  try {
    text = await client.complete(
      "你是 API 配置健康检查助手。只输出一个 JSON 对象，不要输出 Markdown 代码围栏。",
      '请原样输出这个 JSON：{"status":"ok","message":"中文短句"}'
    );
  } catch (error) {
    if (error?.status === 404 || /model_not_found|does not exist/i.test(String(error?.message))) {
      // 不输出密钥或请求头；只通过同一配置的 /models 接口列出当前密钥可用的模型 ID，便于修正 AI_MODEL。
      try {
        const response = await fetch(`${config.baseUrl}/models`, {
          headers: { Accept: "application/json", Authorization: `Bearer ${config.apiKey}` },
          signal: AbortSignal.timeout(30_000)
        });
        const data = await response.json().catch(() => null);
        const items = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
        const ids = items.map((item) => typeof item === "string" ? item : item?.id ?? item?.name).filter(Boolean);
        process.stderr.write(`当前 AI_MODEL=${config.model} 不可用（HTTP ${response.status}）。该密钥可用模型（${ids.length}）：${ids.slice(0, 120).join(", ") || "未返回模型 ID"}\n`);
      } catch {
        process.stderr.write("模型不存在，且无法读取 /models 列表；请核对 AI_MODEL 与 AI_BASE_URL。\n");
      }
    }
    throw error;
  }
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
