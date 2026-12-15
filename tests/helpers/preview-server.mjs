import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRepositoryInput } from "../../shared/repo.js";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const args = process.argv.slice(2);
function argValue(name, fallback = "") {
  const idx = args.indexOf(name);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}
const port = Number(argValue("--port", process.env.PORT || "4173"));
const boardInput = argValue("--board", process.env.BOARD_REPO || "");
const parsed = boardInput ? parseRepositoryInput(boardInput) : null;
const config = parsed?.ok
  ? { owner: parsed.owner, repo: parsed.name, dataBranch: "data", apiBase: process.env.BOARD_API_BASE || "https://api.github.com" }
  : { owner: "", repo: "", dataBranch: "data", apiBase: "" };

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8"
};

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/site-config.js") {
    res.writeHead(200, { "Content-Type": MIME[".js"], "Cache-Control": "no-store" });
    res.end(`window.__BOARD_CONFIG__ = ${JSON.stringify(config)};\n`);
    return;
  }
  const relative = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
  const absolute = resolve(root, normalize(relative));
  if (!absolute.startsWith(root + sep) || !existsSync(absolute) || !statSync(absolute).isFile()) {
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

server.listen(port, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${port}/`;
  console.log(`本地预览：${url}`);
  if (parsed?.ok) console.log(`看板仓库：${parsed.fullName}`);
  else console.log("未指定 --board。可直接打开 " + url + "?board=<owner>/<repo> 只读查看公开看板；生产 GitHub Pages 不使用该参数。");
});
