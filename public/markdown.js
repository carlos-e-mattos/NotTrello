export function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function safeUrl(u) {
  return /^(https?:|mailto:|\/api\/attachments\/)/i.test(u) ? u : "#";
}

function inline(text) {
  const codes = [];
  let s = escapeHtml(text).replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  s = s.replace(/\\([\\`*_{}\[\]()#+\-.!~|>])/g, (_, c) => `&#${c.charCodeAt(0)};`);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g, (_, alt, url) => `<img alt="${alt}" src="${safeUrl(url)}">`);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_, t, url) => `<a href="${safeUrl(url)}" target="_blank" rel="noopener">${t}</a>`);
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (_, pre, url) => `${pre}<a href="${url}" target="_blank" rel="noopener">${url}</a>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>").replace(/(^|\W)_([^_\s][^_]*)_(?=\W|$)/g, "$1<em>$2</em>");
  s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function isTableSep(line) {
  return /^\s*\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

export function markdown(src) {
  if (!src) return "";
  const lines = src.replace(/\r/g, "").split("\n");
  const out = [];
  let list = null;
  let listTag = null;
  let para = [];
  let quote = [];

  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${para.map(inline).join("<br>")}</p>`);
      para = [];
    }
  };
  const closeList = () => {
    if (listTag) {
      out.push(`</${listTag}>`);
      list = null;
      listTag = null;
    }
  };
  const flushQuote = () => {
    if (quote.length) {
      out.push(`<blockquote><p>${quote.map(inline).join("<br>")}</p></blockquote>`);
      quote = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flushPara();
      flushQuote();
      closeList();
      const buf = [];
      while (++i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i]);
      out.push(`<pre><code>${escapeHtml(buf.join("\n"))}</code></pre>`);
      continue;
    }

    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      flushPara();
      flushQuote();
      closeList();
      out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`);
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushPara();
      flushQuote();
      closeList();
      out.push("<hr>");
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flushPara();
      flushQuote();
      closeList();
      const headers = splitTableRow(line);
      i += 1;
      const bodyRows = [];
      while (i + 1 < lines.length && lines[i + 1].includes("|") && lines[i + 1].trim() && !/^\s*(#{1,6}\s|```|>)/.test(lines[i + 1])) {
        bodyRows.push(splitTableRow(lines[++i]));
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${inline(h)}</th>`).join("")}</tr></thead>`;
      const tbody = bodyRows.length
        ? `<tbody>${bodyRows.map((r) => `<tr>${headers.map((_, idx) => `<td>${inline(r[idx] || "")}</td>`).join("")}</tr>`).join("")}</tbody>`
        : "";
      out.push(`<table>${thead}${tbody}</table>`);
      continue;
    }

    if ((m = line.match(/^>\s?(.*)$/))) {
      flushPara();
      closeList();
      quote.push(m[1]);
      continue;
    }
    flushQuote();

    if ((m = line.match(/^\s*[-*+]\s+\[( |x|X)\]\s+(.*)$/))) {
      flushPara();
      if (list !== "task") {
        closeList();
        out.push(`<ul class="task-list">`);
        list = "task";
        listTag = "ul";
      }
      const checked = m[1].toLowerCase() === "x";
      out.push(`<li class="task-item"><input type="checkbox" disabled${checked ? " checked" : ""}><span>${inline(m[2])}</span></li>`);
      continue;
    }

    if ((m = line.match(/^\s*[-*+]\s+(.*)$/)) || (m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      flushPara();
      const type = /^\s*\d/.test(line) ? "ol" : "ul";
      if (list !== type) {
        closeList();
        out.push(`<${type}>`);
        list = type;
        listTag = type;
      }
      out.push(`<li>${inline(m[1])}</li>`);
      continue;
    }

    if (!line.trim()) {
      flushPara();
      closeList();
      continue;
    }

    closeList();
    para.push(line);
  }

  flushPara();
  flushQuote();
  closeList();
  return out.join("");
}

export function fmtBytes(n) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}

export function parseDueDate(due) {
  if (!due) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(due)) {
    const [y, m, d] = due.split("-").map(Number);
    return new Date(y, m - 1, d, 23, 59, 59, 999);
  }
  const dt = new Date(due);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

export function fmtDate(due, includeYear = false) {
  if (!due) return "";
  const dt = parseDueDate(due);
  if (!dt) return due;
  const hasTime = due.includes("T");
  const opts = { month: "short", day: "numeric" };
  if (includeYear || dt.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  if (hasTime) {
    opts.hour = "2-digit";
    opts.minute = "2-digit";
  }
  return dt.toLocaleDateString(undefined, opts);
}

export function fmtRelative(iso) {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  const diff = (Date.now() - dt.getTime()) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
  return dt.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export function dueState(dueDate, completed) {
  if (!dueDate) return null;
  if (completed) return "complete";
  const dt = parseDueDate(dueDate);
  if (!dt) return null;
  const diff = dt.getTime() - Date.now();
  if (diff < 0) return "overdue";
  if (diff <= 24 * 3600 * 1000) return "soon";
  return "future";
}
