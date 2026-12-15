import { AppError } from "./errors.mjs";

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseRetryAfter(value) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return 0;
}

export function isRetryableStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export function isAbortError(error) {
  return error?.name === "TimeoutError" || error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

export async function readResponseBody(response) {
  const text = await response.text();
  if (!text) return { data: null, text: "" };
  try {
    return { data: JSON.parse(text), text };
  } catch {
    return { data: null, text };
  }
}

export function responseMessage(data, text, fallback) {
  if (data && typeof data === "object") {
    const candidate = data.message ?? data.error_message ?? data.error_description ?? data.error;
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  const plain = String(text ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return plain ? plain.slice(0, 400) : fallback;
}

export function joinUrl(base, path) {
  if (/^https?:\/\//i.test(path)) return path;
  return `${String(base).replace(/\/+$/, "")}/${String(path).replace(/^\/+/, "")}`;
}

export function encodePath(path) {
  return String(path)
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function decodeBase64Utf8(content) {
  const compact = String(content ?? "").replace(/\s+/g, "");
  return Buffer.from(compact, "base64").toString("utf8");
}

export function extractJsonLoose(text) {
  const raw = String(text ?? "").trim();
  if (!raw) throw new AppError("模型返回了空内容", { code: "empty_model_response" });
  const unfenced = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf("{");
    const end = unfenced.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(unfenced.slice(start, end + 1));
      } catch {
        // Fall through to the shared error below.
      }
    }
  }
  throw new AppError("模型返回的内容不是有效 JSON", { code: "invalid_model_json" });
}
