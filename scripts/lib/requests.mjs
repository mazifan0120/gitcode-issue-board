import { RequestConflictError, AppError } from "./errors.mjs";
import { isTerminalStatus, isValidRequestId } from "../../shared/request.js";

export const MAX_REQUEST_INDEX_ENTRIES = 200;

export function requestPath(id) {
  if (!isValidRequestId(id)) throw new AppError("请求编号格式不正确", { code: "bad_request_id" });
  return `requests/${id}.json`;
}

export function indexEntry(request) {
  return {
    id: request.id,
    action: request.action,
    status: request.status,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
    actor: request.actor ? { id: String(request.actor.id ?? ""), login: request.actor.login ?? "" } : null,
    target: request.target ?? null,
    scope: request.scope ?? null,
    runId: request.runId ?? null,
    stage: request.stage ?? null,
    summary: request.summary ?? "",
    result: request.result ?? null,
    error: request.error ?? null
  };
}

export async function readRequest(tx, id) {
  return tx.readJson(requestPath(id));
}

export async function readRequestIndex(tx) {
  const value = await tx.readJson("requests/index.json");
  return value && Array.isArray(value.requests) ? value : { version: 1, updatedAt: null, requests: [] };
}

export function writeRequestToIndex(index, request) {
  const next = {
    version: 1,
    updatedAt: request.updatedAt,
    requests: Array.isArray(index?.requests) ? [...index.requests] : []
  };
  const entry = indexEntry(request);
  const existing = next.requests.findIndex((item) => item.id === request.id);
  if (existing === -1) next.requests.push(entry);
  else next.requests[existing] = entry;
  next.requests.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  if (next.requests.length > MAX_REQUEST_INDEX_ENTRIES) {
    // 「待核实」需要用户回查，不能因后续请求较多而被索引裁剪；它没有自动副作用，保留不会触发重发。
    const protectedItems = next.requests.filter((item) => !isTerminalStatus(item.status) || item.status === "unknown");
    const ordinary = next.requests.filter((item) => isTerminalStatus(item.status) && item.status !== "unknown");
    const terminal = ordinary.slice(0, Math.max(0, MAX_REQUEST_INDEX_ENTRIES - protectedItems.length));
    next.requests = [...protectedItems, ...terminal].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }
  return next;
}

export async function createOrGetRequest(tx, request, now = new Date().toISOString()) {
  if (!isValidRequestId(request.id)) throw new AppError("请求编号格式不正确", { code: "bad_request_id" });
  const path = requestPath(request.id);
  const existing = await tx.readJson(path);
  if (existing) {
    if (existing.action !== request.action) {
      throw new RequestConflictError("请求编号已被另一类操作使用");
    }
    return { created: false, request: existing };
  }
  const full = {
    version: 1,
    ...request,
    status: request.status ?? "running",
    createdAt: request.createdAt ?? now,
    updatedAt: now
  };
  const index = writeRequestToIndex(await readRequestIndex(tx), full);
  tx.writeJson(path, full);
  tx.writeJson("requests/index.json", index);
  return { created: true, request: full };
}

export async function updateRequest(tx, id, patch, now = new Date().toISOString()) {
  const path = requestPath(id);
  const existing = await tx.readJson(path);
  if (!existing) throw new AppError("请求回执不存在", { code: "request_not_found" });
  if (existing.status === "succeeded") return existing;
  const updated = {
    ...existing,
    ...patch,
    id: existing.id,
    action: existing.action,
    createdAt: existing.createdAt,
    updatedAt: now
  };
  const index = writeRequestToIndex(await readRequestIndex(tx), updated);
  tx.writeJson(path, updated);
  tx.writeJson("requests/index.json", index);
  return updated;
}
