import { icon } from "./icons.js";
import { markdown } from "./markdown.js";

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c != null) node.append(c);
  return node;
}

function replaceRange(ta, start, end, text, selStart, selEnd) {
  ta.focus();
  ta.setSelectionRange(start, end);
  ta.setRangeText(text, start, end, "end");
  if (selStart != null) ta.setSelectionRange(selStart, selEnd ?? selStart);
  ta.dispatchEvent(new Event("input", { bubbles: true }));
}

function toggleWrap(ta, before, after, fallback) {
  const s = ta.selectionStart;
  const e = ta.selectionEnd;
  const sel = ta.value.slice(s, e);
  if (sel.startsWith(before) && sel.endsWith(after) && sel.length >= before.length + after.length) {
    const inner = sel.slice(before.length, sel.length - after.length);
    replaceRange(ta, s, e, inner, s, s + inner.length);
    return;
  }
  const bLen = before.length;
  const aLen = after.length;
  if (s >= bLen && ta.value.slice(s - bLen, s) === before && ta.value.slice(e, e + aLen) === after) {
    replaceRange(ta, s - bLen, e + aLen, sel, s - bLen, e - bLen);
    return;
  }
  const inner = sel || fallback;
  replaceRange(ta, s, e, `${before}${inner}${after}`, s + bLen, s + bLen + inner.length);
}

function toggleLinePrefix(ta, prefix, ordered = false) {
  const v = ta.value;
  const s = ta.selectionStart;
  const e = ta.selectionEnd;
  const lineStart = v.lastIndexOf("\n", Math.max(0, s - 1)) + 1;
  const rawEnd = v.indexOf("\n", e);
  const lineEnd = rawEnd === -1 ? v.length : rawEnd;
  const block = v.slice(lineStart, lineEnd);
  const lines = block.split("\n");

  let next;
  if (ordered) {
    const allNum = lines.every((l) => /^\s*\d+\.\s/.test(l));
    next = lines.map((l, idx) => (allNum ? l.replace(/^\s*\d+\.\s/, "") : `${idx + 1}. ${l}`)).join("\n");
  } else {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^\\s*${escaped}`);
    const allHave = lines.every((l) => re.test(l));
    next = lines.map((l) => (allHave ? l.replace(re, "") : `${prefix}${l}`)).join("\n");
  }
  replaceRange(ta, lineStart, lineEnd, next, lineStart, lineStart + next.length);
}

function insertCodeBlock(ta) {
  const s = ta.selectionStart;
  const e = ta.selectionEnd;
  const sel = ta.value.slice(s, e) || "code";
  const prefix = s > 0 && ta.value[s - 1] !== "\n" ? "\n" : "";
  const suffix = e < ta.value.length && ta.value[e] !== "\n" ? "\n" : "";
  const insert = `${prefix}\`\`\`\n${sel}\n\`\`\`${suffix}`;
  const codeStart = s + prefix.length + 4;
  replaceRange(ta, s, e, insert, codeStart, codeStart + sel.length);
}

function insertLink(ta) {
  const s = ta.selectionStart;
  const e = ta.selectionEnd;
  const sel = ta.value.slice(s, e);
  if (/^https?:\/\/\S+$/i.test(sel.trim())) {
    const url = sel.trim();
    const out = `[link text](${url})`;
    replaceRange(ta, s, e, out, s + 1, s + 10);
    return;
  }
  const label = sel || "link text";
  const out = `[${label}](https://)`;
  const urlStart = s + label.length + 3;
  replaceRange(ta, s, e, out, urlStart, urlStart + 8);
}

function insertDivider(ta) {
  const s = ta.selectionStart;
  const e = ta.selectionEnd;
  const prefix = s > 0 && ta.value[s - 1] !== "\n" ? "\n\n" : (s > 1 && ta.value[s - 2] !== "\n" ? "\n" : "");
  const text = `${prefix}---\n`;
  replaceRange(ta, s, e, text, s + text.length, s + text.length);
}

function handleEnterList(ta, e) {
  if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return false;
  if (ta.selectionStart !== ta.selectionEnd) return false;
  const pos = ta.selectionStart;
  const lineStart = ta.value.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
  const lineToCursor = ta.value.slice(lineStart, pos);

  let m;
  if ((m = lineToCursor.match(/^(\s*[-*+]\s+\[[ xX]\]\s+)(.*)$/))) {
    e.preventDefault();
    if (!m[2] && pos === ta.value.length || (!m[2] && (ta.value[pos] === "\n" || pos === ta.value.length))) {
      replaceRange(ta, lineStart, pos, "", lineStart, lineStart);
    } else {
      const nextPrefix = m[1].replace(/\[[xX]\]/, "[ ]");
      replaceRange(ta, pos, pos, `\n${nextPrefix}`, pos + 1 + nextPrefix.length, pos + 1 + nextPrefix.length);
    }
    return true;
  }
  if ((m = lineToCursor.match(/^(\s*[-*+]\s+)(.*)$/))) {
    e.preventDefault();
    if (!m[2] && (ta.value[pos] === "\n" || pos === ta.value.length)) {
      replaceRange(ta, lineStart, pos, "", lineStart, lineStart);
    } else {
      replaceRange(ta, pos, pos, `\n${m[1]}`, pos + 1 + m[1].length, pos + 1 + m[1].length);
    }
    return true;
  }
  if ((m = lineToCursor.match(/^(\s*)(\d+)([.)]\s+)(.*)$/))) {
    e.preventDefault();
    if (!m[4] && (ta.value[pos] === "\n" || pos === ta.value.length)) {
      replaceRange(ta, lineStart, pos, "", lineStart, lineStart);
    } else {
      const next = `${m[1]}${Number(m[2]) + 1}${m[3]}`;
      replaceRange(ta, pos, pos, `\n${next}`, pos + 1 + next.length, pos + 1 + next.length);
    }
    return true;
  }
  return false;
}

function handleTabIndent(ta, e) {
  e.preventDefault();
  const v = ta.value;
  const s = ta.selectionStart;
  const end = ta.selectionEnd;
  if (s === end && !e.shiftKey) {
    replaceRange(ta, s, end, "  ", s + 2, s + 2);
    return;
  }
  const lineStart = v.lastIndexOf("\n", Math.max(0, s - 1)) + 1;
  const rawEnd = v.indexOf("\n", end);
  const lineEnd = rawEnd === -1 ? v.length : rawEnd;
  const lines = v.slice(lineStart, lineEnd).split("\n");
  const next = lines
    .map((l) => (e.shiftKey ? l.replace(/^ {1,2}/, "") : `  ${l}`))
    .join("\n");
  replaceRange(ta, lineStart, lineEnd, next, lineStart, lineStart + next.length);
}

export function createRichEditor({
  value = "",
  placeholder = "",
  minHeight = 140,
  compact = false,
  saveLabel = "Save",
  showCancel = true,
  autoFocus = false,
  onSave,
  onCancel,
  onUploadFiles,
} = {}) {
  let mode = "write";
  const ta = el("textarea", {
    className: "editor-textarea",
    value,
    placeholder,
    style: `min-height:${minHeight}px`,
  });
  const preview = el("div", { className: "editor-preview desc-view", hidden: true });

  const formatDefs = [
    { id: "heading", title: "Heading", ic: "heading", fn: () => toggleLinePrefix(ta, "## ") },
    { id: "bold", title: "Bold (Cmd+B)", ic: "bold", fn: () => toggleWrap(ta, "**", "**", "bold text") },
    { id: "italic", title: "Italic (Cmd+I)", ic: "italic", fn: () => toggleWrap(ta, "*", "*", "italic text") },
    { id: "strike", title: "Strikethrough (Cmd+Shift+X)", ic: "strike", fn: () => toggleWrap(ta, "~~", "~~", "strikethrough") },
    { sep: true },
    { id: "code", title: "Inline code (Cmd+E)", ic: "code", fn: () => toggleWrap(ta, "`", "`", "code") },
    { id: "codeBlock", title: "Code block", ic: "codeBlock", fn: () => insertCodeBlock(ta) },
    { sep: true },
    { id: "listUl", title: "Bullet list", ic: "listUl", fn: () => toggleLinePrefix(ta, "- ") },
    { id: "listOl", title: "Numbered list", ic: "listOl", fn: () => toggleLinePrefix(ta, "1. ", true) },
    { id: "listCheck", title: "Task list", ic: "listCheck", fn: () => toggleLinePrefix(ta, "- [ ] ") },
    { sep: true },
    { id: "quote", title: "Quote", ic: "quote", fn: () => toggleLinePrefix(ta, "> ") },
    { id: "link", title: "Link (Cmd+K)", ic: "link", fn: () => insertLink(ta) },
    { id: "divider", title: "Divider", ic: "minus", fn: () => insertDivider(ta) },
  ];

  const formatButtons = [];
  const toolbar = el("div", { className: "editor-toolbar" });
  for (const def of formatDefs) {
    if (def.sep) {
      if (!compact) toolbar.append(el("span", { className: "editor-tb-sep" }));
      continue;
    }
    const btn = el("button", { type: "button", className: "editor-tb-btn", title: def.title, ariaLabel: def.title }, icon(def.ic, 14));
    btn.dataset.action = def.id;
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", () => {
      if (mode !== "write") setMode("write");
      def.fn();
    });
    formatButtons.push(btn);
    toolbar.append(btn);
  }

  const modeBtn = el("button", { type: "button", className: "editor-mode-btn", title: "Toggle Markdown preview" },
    icon("eye", 14), el("span", { textContent: "Preview" }));
  modeBtn.addEventListener("click", () => setMode(mode === "write" ? "preview" : "write"));
  toolbar.append(modeBtn);

  function setMode(next) {
    mode = next;
    const isPreview = mode === "preview";
    ta.hidden = isPreview;
    preview.hidden = !isPreview;
    for (const b of formatButtons) b.disabled = isPreview;
    if (isPreview) {
      preview.innerHTML = ta.value.trim() ? markdown(ta.value) : `<span class="empty-preview">Nothing to preview</span>`;
      modeBtn.replaceChildren(icon("pencil", 14), el("span", { textContent: "Write" }));
      modeBtn.classList.add("active");
    } else {
      modeBtn.replaceChildren(icon("eye", 14), el("span", { textContent: "Preview" }));
      modeBtn.classList.remove("active");
      ta.focus();
    }
  }

  ta.addEventListener("keydown", (e) => {
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    if (mod && k === "enter") {
      e.preventDefault();
      e.stopPropagation();
      if (onSave) onSave(ta.value);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (onCancel) onCancel();
      return;
    }
    if (mod && !e.shiftKey && k === "b") { e.preventDefault(); toggleWrap(ta, "**", "**", "bold text"); return; }
    if (mod && !e.shiftKey && k === "i") { e.preventDefault(); toggleWrap(ta, "*", "*", "italic text"); return; }
    if (mod && !e.shiftKey && k === "e") { e.preventDefault(); toggleWrap(ta, "`", "`", "code"); return; }
    if (mod && !e.shiftKey && k === "k") { e.preventDefault(); e.stopPropagation(); insertLink(ta); return; }
    if (mod && e.shiftKey && k === "x") { e.preventDefault(); toggleWrap(ta, "~~", "~~", "strikethrough"); return; }
    if (e.key === "Tab") { handleTabIndent(ta, e); return; }
    if (e.key === "Enter") { handleEnterList(ta, e); }
  });

  ta.addEventListener("paste", async (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length && onUploadFiles) {
      e.preventDefault();
      e.stopPropagation();
      const s = ta.selectionStart;
      const end = ta.selectionEnd;
      const uploaded = await onUploadFiles(files);
      if (uploaded?.length) {
        const md = uploaded
          .map((a) => (a.mime_type.startsWith("image/") ? `![${a.filename}](/api/attachments/${a.id}/file)` : `[${a.filename}](/api/attachments/${a.id}/file)`))
          .join("\n");
        replaceRange(ta, s, end, md, s + md.length, s + md.length);
      }
      return;
    }
    const text = e.clipboardData?.getData("text/plain")?.trim();
    if (text && /^https?:\/\/\S+$/i.test(text) && ta.selectionStart !== ta.selectionEnd) {
      const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
      if (!/^https?:\/\//i.test(sel.trim())) {
        e.preventDefault();
        const out = `[${sel}](${text})`;
        replaceRange(ta, ta.selectionStart, ta.selectionEnd, out, ta.selectionStart + out.length, ta.selectionStart + out.length);
      }
    }
  });

  const saveBtn = el("button", { type: "button", className: "btn-primary", textContent: saveLabel });
  saveBtn.addEventListener("click", () => { if (onSave) onSave(ta.value); });
  const footer = el("div", { className: "editor-footer" }, saveBtn);
  if (showCancel && onCancel) {
    const cancelBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Cancel" });
    cancelBtn.addEventListener("click", onCancel);
    footer.append(cancelBtn);
  }
  footer.append(el("span", { className: "editor-hint", textContent: compact ? "Cmd+Enter to save" : "Markdown supported · Cmd+Enter to save" }));

  const root = el("div", { className: "rich-editor" + (compact ? " compact" : "") }, toolbar, ta, preview, footer);
  root.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (onCancel) onCancel();
    }
  });
  if (autoFocus) setTimeout(() => ta.focus());

  return {
    root,
    textarea: ta,
    getValue: () => ta.value,
    setValue: (v) => { ta.value = v; },
    focus: () => ta.focus(),
    setMode,
  };
}
