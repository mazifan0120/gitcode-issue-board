import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MockGitHubServer } from "./mock-github.mjs";
import { MockGitCodeServer } from "./mock-gitcode.mjs";
import { MockAIServer } from "./mock-ai.mjs";

export const projectRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const OWNER_GITHUB_ID = "9001";
export const OWNER_GH_TOKEN = "gho_owner_secret_1234567890";
export const OTHER_GH_TOKEN = "gho_other_secret_1234567890";
export const READONLY_GH_TOKEN = "gho_readonly_secret_1234567890";
export const ACTIONS_GH_TOKEN = "ghs_actions_secret_1234567890";

const SCRIPT_BY_FILE = {
  "configure.yml": "configure.mjs",
  "sync.yml": "sync.mjs",
  "generate.yml": "generate.mjs",
  "publish.yml": "publish.mjs"
};

function minimalBaseEnv() {
  const names = ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "ComSpec", "TEMP", "TMP", "HOME", "USERPROFILE", "WINDIR"];
  const env = {};
  for (const name of names) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

export function waitFor(predicate, options = {}) {
  const timeout = options.timeout ?? 10_000;
  const interval = options.interval ?? 40;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = async () => {
      try {
        const value = await predicate();
        if (value) return resolve(value);
      } catch {
        // keep polling until timeout
      }
      if (Date.now() - started > timeout) return reject(new Error(options.message || "waitFor timed out"));
      setTimeout(check, interval);
    };
    void check();
  });
}

export class TestHarness {
  constructor(options = {}) {
    this.github = new MockGitHubServer(options.github);
    this.gitcode = new MockGitCodeServer();
    this.ai = new MockAIServer();
    this.ownerId = OWNER_GITHUB_ID;
    this.ownerToken = OWNER_GH_TOKEN;
    this.actionsToken = ACTIONS_GH_TOKEN;
    this.aiConfigured = true;
    this.publishTimeoutMs = 5000;
    this.generationTimeoutMs = 10000;
    this.artifactDir = mkdtempSync(join(tmpdir(), "gitcode-board-test-"));
    this.pendingRuns = new Set();
    this.runLogs = new Map();
    this.authorizeFailure = false;
  }

  get board() {
    return {
      owner: this.github.owner,
      repo: this.github.repo,
      fullName: `${this.github.owner}/${this.github.repo}`,
      apiBase: this.github.apiBase,
      dataBranch: "data"
    };
  }

  get staticConfig() {
    return { owner: this.github.owner, repo: this.github.repo, dataBranch: "data", apiBase: this.github.apiBase };
  }

  async start() {
    await this.github.start();
    await this.gitcode.start();
    await this.ai.start();
    this.github.onDispatch = (run) => this.handleRun(run);
    return this;
  }

  async close() {
    await Promise.allSettled([...this.pendingRuns]);
    await Promise.allSettled([this.github.close(), this.gitcode.close(), this.ai.close()]);
    try { rmSync(this.artifactDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  workflowEnv(scriptFile, run) {
    const env = minimalBaseEnv();
    env.GITHUB_TOKEN = this.actionsToken;
    env.GITHUB_API_URL = this.github.apiBase;
    env.GITHUB_REPOSITORY = `${this.github.owner}/${this.github.repo}`;
    env.GITHUB_RUN_ID = String(run.id);
    env.GITHUB_RUN_ATTEMPT = String(run.run_attempt || 1);
    env.GITHUB_EVENT_NAME = run.event || "workflow_dispatch";
    env.GITHUB_ACTOR = run.actor.login;
    env.GITHUB_TRIGGERING_ACTOR = run.triggering_actor.login;
    env.OWNER_GITHUB_ID = this.ownerId;
    env.BOARD_AUTHORIZED = "true";
    env.BOARD_ALLOWED_OWNER_ID = this.ownerId;
    env.DATA_BRANCH = "data";
    env.REQUEST_ID = run.rawInputs.request_id || `sched-${run.id}`;
    env.CONFIGURE_CHANGES = run.rawInputs.changes || "";
    env.SYNC_SCOPE = run.rawInputs.scope || "all";
    env.ISSUE_KEY = run.rawInputs.issue_key || "";
    env.EXPECTED_VERSION = run.rawInputs.expected_version || "";
    env.SUPPLEMENT = run.rawInputs.supplement || "";
    env.BODY = run.rawInputs.body || "";
    env.GITCODE_API_BASE = this.gitcode.apiBase;
    env.GITCODE_MAX_RETRIES = "0";
    env.GITCODE_RETRY_BASE_MS = "1";
    env.BOARD_RETRY_DELAY_MS = "2";
    env.BOARD_DEBUG_STACK = "1";
    if (["configure.mjs", "sync.mjs", "generate.mjs"].includes(scriptFile)) {
      env.GITCODE_READ_TOKEN = this.gitcode.readToken;
      if (this.aiConfigured) {
        env.AI_API_KEY = this.ai.apiKey;
        env.AI_BASE_URL = this.ai.baseUrl;
        env.AI_MODEL = "mock-model";
        env.AI_PROTOCOL = "openai";
      }
    }
    if (scriptFile === "publish.mjs") {
      env.GITCODE_PUBLISH_TOKEN = this.gitcode.publishToken;
      env.GITCODE_PUBLISH_TIMEOUT_MS = String(this.publishTimeoutMs);
    }
    return env;
  }

  async spawnNode(args, env, logFd) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, args, {
        cwd: projectRoot,
        env,
        windowsHide: true,
        stdio: ["ignore", logFd, logFd]
      });
      child.on("error", (error) => {
        try { appendFileSync(this.runLogs.get(String(env.GITHUB_RUN_ID)) || join(this.artifactDir, "spawn-error.log"), `spawn error: ${error.message}\n`); } catch { /* ignore */ }
        resolve(1);
      });
      child.on("exit", (code) => resolve(code ?? 1));
    });
  }

  async handleRun(run) {
    const promise = this._handleRun(run);
    this.pendingRuns.add(promise);
    try { await promise; } finally { this.pendingRuns.delete(promise); }
  }

  async _handleRun(run) {
    const logPath = join(this.artifactDir, `run-${run.id}-attempt-${run.run_attempt || 1}.log`);
    const logFd = openSync(logPath, "a");
    this.runLogs.set(String(run.id), logPath);
    this.github.updateRun(run.id, { status: "in_progress" });
    let passed = false;
    let scriptFile = "";
    try {
      const authEnv = this.workflowEnv("configure.mjs", run);
      const outputFile = join(this.artifactDir, `authorize-${run.id}-${run.run_attempt || 1}.out`);
      authEnv.GITHUB_OUTPUT = outputFile;
      const authCode = await this.spawnNode(["scripts/authorize.mjs", run.rawFile], authEnv, logFd);
      if (authCode === 0 && existsSync(outputFile)) {
        const lines = readFileSync(outputFile, "utf8").split(/\r?\n/).filter(Boolean);
        const outputs = Object.fromEntries(lines.map((line) => {
          const idx = line.indexOf("=");
          return [line.slice(0, idx), line.slice(idx + 1)];
        }));
        if (outputs.authorized === "true") {
          scriptFile = SCRIPT_BY_FILE[run.rawFile];
          const env = this.workflowEnv(scriptFile, run);
          env.BOARD_AUTHORIZED = "true";
          env.BOARD_ALLOWED_OWNER_ID = outputs.owner_id;
          const code = await this.spawnNode([`scripts/${scriptFile}`], env, logFd);
          passed = code === 0;
        }
      }
    } catch (error) {
      appendFileSync(logPath, `\nHarness error: ${error.message}\n`);
    } finally {
      closeSync(logFd);
      this.github.updateRun(run.id, { status: "completed", conclusion: passed ? "success" : "failure" });
    }
  }

  logsForRun(runId) {
    const file = this.runLogs.get(String(runId));
    return file && existsSync(file) ? readFileSync(file, "utf8") : "";
  }

  async waitForIdle(timeout = 15_000) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      await Promise.allSettled([...this.pendingRuns]);
      const active = [...this.github.runs.values()].some((run) => ["queued", "in_progress"].includes(run.status));
      if (!active) return;
      await new Promise((resolve) => setTimeout(resolve, 35));
    }
    throw new Error("Timed out waiting for workflow runs");
  }

  async readDataJson(path, ref = "data") {
    const flat = this.github._flatAt(ref);
    if (!flat) return null;
    const sha = flat.get(path);
    if (!sha) return null;
    return JSON.parse(this.github.blobs.get(sha).toString("utf8"));
  }

  async readDataText(path, ref = "data") {
    const flat = this.github._flatAt(ref);
    if (!flat) return null;
    const sha = flat.get(path);
    if (!sha) return null;
    return this.github.blobs.get(sha).toString("utf8");
  }

  dataPaths(ref = "data") {
    return [...(this.github._flatAt(ref)?.keys() ?? [])].sort();
  }

  async dispatchAndWait(file, inputs, token = this.ownerToken) {
    const beforeRunIds = new Set([...this.github.runs.keys()]);
    const response = await fetch(`${this.github.apiBase}/repos/${this.github.owner}/${this.github.repo}/actions/workflows/${file}/dispatches`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "main", inputs })
    });
    if (response.status !== 204) throw new Error(`dispatch ${file} failed: ${response.status} ${await response.text()}`);
    const run = await waitFor(() => [...this.github.runs.values()].find((item) => !beforeRunIds.has(String(item.id)) && item.rawFile === file && item.rawInputs.request_id === inputs.request_id), { timeout: 5000 });
    await waitFor(() => run.status === "completed", { timeout: 30_000, interval: 30, message: `run ${run.id} did not complete` });
    return run;
  }
}

export async function startHarness(options = {}) {
  const harness = new TestHarness(options);
  await harness.start();
  return harness;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png"
};

/**
 * 为真实浏览器测试提供与 GitHub Pages 相同的静态页面，并把 site-config.js
 * 指向模拟 GitHub API。生产站点不会使用这里的服务器。
 */
export async function createStaticServer(config) {
  const root = projectRoot;
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/site-config.js") {
      res.writeHead(200, { "Content-Type": MIME[".js"], "Cache-Control": "no-store" });
      res.end(`window.__BOARD_CONFIG__ = ${JSON.stringify(config)};\n`);
      return;
    }
    let relative = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const absolute = resolve(root, normalize(relative));
    if (!absolute.startsWith(root + sep) || !existsSync(absolute)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    try {
      const data = readFileSync(absolute);
      res.writeHead(200, { "Content-Type": MIME[extname(absolute)] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(data);
    } catch {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Read error");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    })
  };
}
