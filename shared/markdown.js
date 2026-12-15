/**
 * 极小的安全 Markdown 渲染器：不信任输入，禁用原始 HTML，仅允许 http(s)/mailto 链接。
 * 输出可直接用于 innerHTML；所有文本都已转义。
 */

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function safeHttpUrl(raw) {
  const value = String(raw ?? "").trim();
  if (!value || /[\u0000-\u001f\u007f\s]/.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!["https:", "http:", "mailto:"].includes(url.protocol)) return null;
  if ((url.protocol === "https:" || url.protocol === "http:") && !url.hostname) return null;
  return url.href;
}

function linkHtml(url, innerHtml) {
  return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer nofollow">${innerHtml}</a>`;
}

function renderInline(raw) {
  const tokens = [];
  const hold = (html) => {
    const index = tokens.push(html) - 1;
    return `\u0000T${index}\u0001`;
  };

  // 先识别行内代码，确保其中的 Markdown 符号按字面显示。
  let text = String(raw ?? "").replace(/(`+)([\s\S]*?)\1/g, (_, _ticks, code) => {
    return hold(`<code>${escapeHtml(code.replace(/^\s+|\s+$/g, ""))}</code>`);
  });

  // 自动链接与 Markdown 链接只接受安全协议。
  text = text.replace(/<((?:https?:\/\/|mailto:)[^<>\s]+)>/gi, (match, url) => {
    const safe = safeHttpUrl(url);
    return safe ? hold(linkHtml(safe, escapeHtml(url))) : match;
  });
  text = text.replace(/\[([^\]\n]{1,500})\]\(([^()\s]{1,2000})\)/g, (match, label, url) => {
    const safe = safeHttpUrl(url);
    if (!safe) return match;
    const html = renderEmphasis(escapeHtml(label));
    return hold(linkHtml(safe, html));
  });

  text = renderEmphasis(escapeHtml(text));
  // 占位符可能被转义或强调处理破坏，此处的占位符只包含 NUL、T、数字和控制字符。
  return text.replace(/\u0000T(\d+)\u0001/g, (_, index) => tokens[Number(index)] ?? "");
}

function renderEmphasis(escaped) {
  return escaped
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
    .replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/(^|[^_])_([^_\n]+)_/g, "$1<em>$2</em>");
}

function isBlockStart(line) {
  return /^\s{0,3}(```|~~~|#{1,6}\s|>|[-*+]\s|\d+[.)]\s|---+\s*$|\*\*\*\s*$)/.test(line);
}

export function renderMarkdown(markdown) {
  if (markdown === null || markdown === undefined) return "";
  const lines = String(markdown).replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s{0,3}(```+|~~~+)(.*)$/.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const width = fence[1].length;
      const code = [];
      i += 1;
      while (i < lines.length) {
        const close = new RegExp(`^\\s{0,3}${marker}{${width},}\\s*$`);
        if (close.test(lines[i])) break;
        code.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^\s{0,3}(?:---+|\*\*\*+)\s*$/.test(line)) {
      out.push("<hr>");
      i += 1;
      continue;
    }

    if (/^\s{0,3}>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s{0,3}>\s?/, ""));
        i += 1;
      }
      out.push(`<blockquote>${renderMarkdown(quote.join("\n"))}</blockquote>`);
      continue;
    }

    const unordered = /^\s{0,3}[-*+]\s+(.+)$/.exec(line);
    if (unordered) {
      const items = [];
      while (i < lines.length) {
        const item = /^\s{0,3}[-*+]\s+(.+)$/.exec(lines[i]);
        if (!item) break;
        items.push(`<li>${renderInline(item[1])}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    const ordered = /^\s{0,3}(\d+)[.)]\s+(.+)$/.exec(line);
    if (ordered) {
      const start = Number(ordered[1]);
      const items = [];
      while (i < lines.length) {
        const item = /^\s{0,3}(\d+)[.)]\s+(.+)$/.exec(lines[i]);
        if (!item) break;
        items.push(`<li>${renderInline(item[2])}</li>`);
        i += 1;
      }
      out.push(`<ol${start !== 1 ? ` start="${start}"` : ""}>${items.join("")}</ol>`);
      continue;
    }

    const paragraph = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      paragraph.push(lines[i]);
      i += 1;
    }
    out.push(`<p>${renderInline(paragraph.join("\n")).replaceAll("\n", "<br>")}</p>`);
  }

  return out.join("\n");
}
