export class AppError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = this.constructor.name;
    this.code = options.code ?? "APP_ERROR";
    this.status = options.status ?? 0;
    this.details = options.details;
    this.ambiguous = Boolean(options.ambiguous);
    this.retryAfterMs = options.retryAfterMs ?? 0;
  }
}

export class GitHubApiError extends AppError {
  constructor(message, options = {}) {
    super(message, { code: "github_api_error", ...options });
  }
}

export class GitCodeApiError extends AppError {
  constructor(message, options = {}) {
    super(message, { code: "gitcode_api_error", ...options });
  }
}

export class RequestConflictError extends AppError {
  constructor(message, options = {}) {
    super(message, { code: "request_conflict", ...options });
  }
}

export function redactSecrets(input, secrets = []) {
  let text = String(input ?? "");
  const values = secrets
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .map((value) => String(value ?? ""))
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of values) {
    text = text.split(secret).join("[REDACTED]");
  }
  text = text.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED]");
  text = text.replace(/([?&](?:access_token|token|api_key|key)=)[^&\s]+/gi, "$1[REDACTED]");
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, "$1[REDACTED]");
  return text;
}

export function safeErrorMessage(error, secrets = []) {
  const raw = error?.message || String(error || "未知错误");
  return redactSecrets(raw, secrets).slice(0, 1000);
}

export function serializableError(error, secrets = []) {
  return {
    code: typeof error?.code === "string" ? error.code : "ERROR",
    message: safeErrorMessage(error, secrets),
    ...(error?.status ? { status: Number(error.status) } : {})
  };
}

export function secretValuesFromEnv(env = process.env) {
  return [
    env.GITCODE_READ_TOKEN,
    env.GITCODE_PUBLISH_TOKEN,
    env.AI_API_KEY,
    env.GITHUB_TOKEN
  ].filter(Boolean);
}
