export const REQUEST_STATUSES = Object.freeze({
  queued: { label: "排队中", tone: "waiting", terminal: false },
  running: { label: "执行中", tone: "waiting", terminal: false },
  sending: { label: "发布中", tone: "waiting", terminal: false },
  succeeded: { label: "成功", tone: "ok", terminal: true },
  failed: { label: "失败", tone: "error", terminal: true },
  blocked: { label: "已阻止", tone: "warn", terminal: true },
  stale: { label: "有新动态", tone: "warn", terminal: true },
  unknown: { label: "待核实", tone: "warn", terminal: true }
});

export const REQUEST_ACTIONS = Object.freeze({
  configure: "保存设置",
  sync: "同步与分析",
  generate: "生成回复",
  publish: "发布回复"
});

export function isTerminalStatus(status) {
  return Boolean(REQUEST_STATUSES[status]?.terminal);
}

export function statusLabel(status) {
  return REQUEST_STATUSES[status]?.label ?? "处理中";
}

export function actionLabel(action) {
  return REQUEST_ACTIONS[action] ?? action ?? "任务";
}

export function isValidRequestId(value) {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/.test(value);
}

export function makeIssueKey(repoId, number) {
  const id = String(repoId ?? "").trim();
  const num = String(number ?? "").trim().replace(/^#/, "");
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(id) || id === "." || id === "..") throw new Error("无效的仓库 ID");
  if (!/^\d{1,20}$/.test(num)) throw new Error("无效的 Issue 编号");
  return `${id}-${num}`;
}

export function parseIssueKey(key) {
  const match = /^([A-Za-z0-9_.-]{1,80})-(\d{1,20})$/.exec(String(key ?? ""));
  if (!match) return null;
  return { repoId: match[1], number: match[2], key: `${match[1]}-${match[2]}` };
}

export function normalizeSyncScope(scope) {
  if (scope === "all" || scope?.mode === "all") return { mode: "all", repoIds: [] };
  const ids = Array.isArray(scope) ? scope : scope?.repoIds;
  if (!Array.isArray(ids)) return null;
  const clean = [...new Set(ids.map(String).map((id) => id.trim()).filter(Boolean))].sort();
  if (!clean.length) return null;
  return { mode: "selected", repoIds: clean };
}

export function sameScope(scope, enabledRepoIds) {
  if (!scope) return false;
  if (scope.mode === "all") return true;
  const ids = [...new Set(enabledRepoIds.map(String))].sort();
  const selected = [...new Set((scope.repoIds || []).map(String))].sort();
  if (ids.length !== selected.length) return false;
  return ids.every((id, index) => id === selected[index]);
}

export function scopeKey(scope, enabledRepoIds = []) {
  if (!scope) return "";
  if (scope.mode === "all") return "all:" + [...new Set(enabledRepoIds.map(String))].sort().join(",");
  return "selected:" + [...new Set((scope.repoIds || []).map(String))].sort().join(",");
}
