function safeGet(key) {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function safeSet(key, value) {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemove(key) {
  try { window.localStorage.removeItem(key); } catch { /* ignore */ }
}

export class LocalDraftStore {
  constructor(boardKey, accountId) {
    this.prefix = `gitcode-board:v1:${encodeURIComponent(boardKey)}:${encodeURIComponent(accountId)}`;
  }

  draftKey(issueKey) {
    return `${this.prefix}:draft:${encodeURIComponent(issueKey)}`;
  }

  readDraft(issueKey) {
    const raw = safeGet(this.draftKey(issueKey));
    if (raw === null) return null;
    try {
      const value = JSON.parse(raw);
      if (!value || typeof value.body !== "string") return null;
      return {
        body: value.body,
        updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : null,
        generatedRequestId: typeof value.generatedRequestId === "string" ? value.generatedRequestId : null,
        sentRequestId: typeof value.sentRequestId === "string" ? value.sentRequestId : null
      };
    } catch {
      return null;
    }
  }

  writeDraft(issueKey, value) {
    return safeSet(this.draftKey(issueKey), JSON.stringify({
      body: String(value.body ?? ""),
      updatedAt: value.updatedAt ?? new Date().toISOString(),
      ...(value.generatedRequestId ? { generatedRequestId: value.generatedRequestId } : {}),
      ...(value.sentRequestId ? { sentRequestId: value.sentRequestId } : {})
    }));
  }

  clearDraft(issueKey) {
    safeRemove(this.draftKey(issueKey));
  }

  trackedKey() {
    return `${this.prefix}:tracked`;
  }

  readTracked() {
    const raw = safeGet(this.trackedKey());
    if (!raw) return [];
    try {
      const value = JSON.parse(raw);
      return Array.isArray(value) ? value.filter((item) => item && typeof item.requestId === "string") : [];
    } catch {
      return [];
    }
  }

  writeTracked(items) {
    return safeSet(this.trackedKey(), JSON.stringify(items));
  }
}
