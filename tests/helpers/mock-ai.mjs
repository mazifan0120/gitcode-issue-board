import http from "node:http";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sendJson(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return {}; }
}

/**
 * 确定性的本地模型模拟器（OpenAI Chat Completions 协议）。
 */
export class MockAIServer {
  constructor() {
    this.apiKey = "ai_test_secret_key_123456";
    this.mode = "ok";
    this.delayMs = 0;
    this.nextDelayMs = null;
    this.generationDelayMs = null;
    this.generationBody = "感谢反馈。根据当前讨论，建议先核对所引用配置与版本，并补充脱敏后的错误日志；在确认原因前不宜承诺具体修复时间。";
    this.calls = [];
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  async start() {
    this.server = http.createServer((req, res) => {
      this._handle(req, res).catch((error) => sendJson(res, 500, { error: { message: `Mock AI error: ${error.message}` } }));
    });
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.port = this.server.address().port;
    return this;
  }

  async close() {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(resolve));
  }

  _analysisPayload(user) {
    const files = (user.evidence || []).filter((item) => item.type === "file");
    const comments = (user.evidence || []).filter((item) => item.type === "comment");
    const first = files[0];
    const citations = first ? [first.id] : comments[0] ? [comments[0].id] : [];
    return {
      summary: `${user.issue.title}：已有仓库材料提示需要核对相关实现，仍需结合实际环境确认。`,
      evidenceSufficient: Boolean(first),
      evidenceNote: first ? `已读取 ${files.length} 个仓库文件；以下事实来自所选版本。` : "没有可用的仓库文件证据。",
      knownFacts: first ? [{ text: `仓库文件 ${first.path}（${first.ref}）已被读取，可作为核对依据。`, citations: [first.id] }] : [],
      possibleCauses: [{ text: "相关配置或实现可能与描述的行为有关，这是基于现有材料的推测。", citations }],
      missingInfo: ["实际部署使用的配置版本", "脱敏后的错误日志或最小复现"],
      nextSteps: [{ text: "先核对引用的文件与版本，再请提问者补充缺失信息。", citations }]
    };
  }

  async _handle(req, res) {
    if (req.method !== "POST" || !req.url.startsWith("/v1/chat/completions")) {
      sendJson(res, 404, { error: { message: "Not Found" } });
      return;
    }
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${this.apiKey}`) {
      sendJson(res, 401, { error: { message: "Invalid API key" } });
      return;
    }
    const body = await readJson(req);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const system = String(messages.find((item) => item.role === "system")?.content ?? "");
    const userRaw = String(messages.find((item) => item.role === "user")?.content ?? "");
    let user = {};
    try { user = JSON.parse(userRaw); } catch { user = {}; }
    const kind = system.includes("Issue 分析助手") ? "analysis" : "generation";
    this.calls.push({ kind, user, system, model: body.model, at: new Date().toISOString() });
    const delay = kind === "generation" && this.generationDelayMs !== null ? this.generationDelayMs : (this.nextDelayMs !== null ? this.nextDelayMs : this.delayMs);
    if (this.nextDelayMs !== null) this.nextDelayMs = null;
    if (delay > 0) await sleep(delay);
    if (this.mode === "error") {
      sendJson(res, 503, { error: { message: "Injected model outage" } });
      return;
    }
    if (this.mode === "invalid-json") {
      sendJson(res, 200, { choices: [{ message: { content: "this is not json" } }] });
      return;
    }
    const output = kind === "analysis"
      ? JSON.stringify(this._analysisPayload(user))
      : JSON.stringify({ body: this.generationBody });
    sendJson(res, 200, {
      id: "mock-completion",
      choices: [{ index: 0, message: { role: "assistant", content: output }, finish_reason: "stop" }]
    });
  }
}
