const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c != null) node.append(c);
  return node;
};
const LAST_BOARD_KEY = "nottrello.lastBoard";

let boards = [];
let board = null;
let filter = "";
let openCard = null;
let drag = null;

async function api(method, url, body, headers = {}) {
  const isRaw = body instanceof Blob;
  const res = await fetch(url, {
    method,
    headers: body === undefined ? headers : { "Content-Type": isRaw ? body.type || "application/octet-stream" : "application/json", ...headers },
    body: body === undefined ? undefined : isRaw ? body : JSON.stringify(body),
  });
  if (!res.ok) {
    const msg = (await res.json().catch(() => ({}))).error || res.statusText;
    toast(`${method} failed: ${msg}`);
    throw new Error(msg);
  }
  return res.status === 204 ? null : res.json();
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 4000);
}

async function loadBoards(selectId) {
  boards = await api("GET", "/api/boards");
  if (!boards.length) {
    const b = await api("POST", "/api/boards", { name: "My board" });
    boards = [b];
  }
  const id = [selectId, localStorage.getItem(LAST_BOARD_KEY)].find((x) => x && boards.some((b) => b.id === x)) || boards[0].id;
  const sel = $("#board-select");
  sel.replaceChildren(...boards.map((b) => el("option", { value: b.id, textContent: `${b.name} (${b.ticket_count})` })));
  sel.value = id;
  await loadBoard(id);
}
async function loadBoard(id) {
  board = await api("GET", `/api/boards/${id}`);
  localStorage.setItem(LAST_BOARD_KEY, id);
  render();
}
async function refresh() {
  board = await api("GET", `/api/boards/${board.id}`);
  render();
  if (openCard && $("#card-dialog").open) {
    findCard(openCard) ? fillDialog() : $("#card-dialog").close();
  }
}
async function mutate(fn) {
  try { await fn(); } catch (e) {}
  await refresh();
}

function findCard(id) {
  for (const list of board.lists) {
    const i = list.tickets.findIndex((c) => c.id === id);
    if (i >= 0) return { list, card: list.tickets[i], index: i };
  }
  return null;
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function safeUrl(u) {
  return /^(https?:|mailto:)/i.test(u) ? u : "#";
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
function markdown(src) {
  const lines = src.replace(/\r/g, "").split("\n");
  const out = [];
  let list = null;
  let para = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${para.map(inline).join("<br>")}</p>`); para = []; } };
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flushPara(); closeList();
      const buf = [];
      while (++i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i]);
      out.push(`<pre><code>${escapeHtml(buf.join("\n"))}</code></pre>`);
      continue;
    }
    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) { flushPara(); closeList(); out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flushPara(); closeList(); out.push("<hr>"); continue; }
    if ((m = line.match(/^\s*[-*+]\s+(.*)$/)) || (m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      flushPara();
      const type = /^\s*\d/.test(line) ? "ol" : "ul";
      if (list !== type) { closeList(); out.push(`<${type}>`); list = type; }
      out.push(`<li>${inline(m[1])}</li>`);
      continue;
    }
    if ((m = line.match(/^>\s?(.*)$/))) { flushPara(); closeList(); out.push(`<blockquote>${inline(m[1])}</blockquote>`); continue; }
    if (!line.trim()) { flushPara(); closeList(); continue; }
    closeList();
    para.push(line);
  }
  flushPara(); closeList();
  return out.join("");
}


function checklistStats(card) {
  let total = 0, done = 0;
  for (const cl of card.checklists) for (const it of cl.items) { total++; if (it.done) done++; }
  return { total, done };
}
function matches(card) {
  if (!filter) return true;
  const q = filter.toLowerCase();
  return card.title.toLowerCase().includes(q) || card.description.toLowerCase().includes(q) ||
    card.attachments.some((a) => a.filename.toLowerCase().includes(q));
}
const fileUrl = (a, download) => `/api/attachments/${a.id}/file${download ? "?download" : ""}`;
const isImage = (a) => a.mime_type.startsWith("image/");
const fmtBytes = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`;

function render() {
  $("#board-name").textContent = board.name;
  document.title = `${board.name} | NotTrello`;
  $("#board").replaceChildren(...board.lists.map(renderList), renderAddList());
}

function renderList(list) {
  const visible = list.tickets.filter(matches);
  const title = el("input", { className: "list-title", value: list.name });
  title.addEventListener("change", () => {
    const name = title.value.trim();
    name ? mutate(() => api("PATCH", `/api/lists/${list.id}`, { name })) : (title.value = list.name);
  });
  title.addEventListener("keydown", (e) => { if (e.key === "Enter") title.blur(); });
  const del = el("button", { textContent: "⋯", title: "Delete list" });
  del.addEventListener("click", () => {
    if (confirm(`Delete list "${list.name}" and its ${list.tickets.length} tickets?`)) mutate(() => api("DELETE", `/api/lists/${list.id}`));
  });
  const head = el("div", { className: "list-head", draggable: true }, title,
    el("span", { className: "count", textContent: filter ? `${visible.length}/${list.tickets.length}` : list.tickets.length }), del);
  const cards = el("div", { className: "cards" }, ...visible.map(renderCard));
  const node = el("section", { className: "list" }, head, cards, renderAddCard(list));
  node.dataset.id = list.id;

  head.addEventListener("dragstart", (e) => {
    if (e.target !== head) return;
    drag = { type: "list", id: list.id };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", list.id);
    requestAnimationFrame(() => node.classList.add("dragging"));
  });
  head.addEventListener("dragend", () => { if (drag) { drag = null; render(); } });
  node.addEventListener("dragover", (e) => onListDragOver(e, list, node, cards));
  node.addEventListener("drop", (e) => onDrop(e, list));
  return node;
}

function renderCard(card) {
  const { total, done } = checklistStats(card);
  const badges = el("div", { className: "badges" });
  if (card.description) badges.append(el("span", { title: "Has description", textContent: "≡" }));
  if (card.attachments.length) badges.append(el("span", { title: "Attachments", textContent: `📎 ${card.attachments.length}` }));
  if (total) badges.append(el("span", { className: "badge" + (done === total ? " done" : ""), textContent: `☑ ${done}/${total}` }));
  const node = el("article", { className: "card", draggable: true }, el("div", { textContent: card.title }), badges.childElementCount ? badges : null);
  node.dataset.id = card.id;
  node.addEventListener("click", () => openCardDialog(card.id));
  node.addEventListener("dragstart", (e) => {
    e.stopPropagation();
    drag = { type: "card", id: card.id };
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", card.id);
    requestAnimationFrame(() => node.classList.add("dragging"));
  });
  node.addEventListener("dragend", () => { if (drag) { drag = null; render(); } });
  return node;
}

function clearMarkers() {
  document.querySelectorAll(".drop-marker").forEach((m) => m.remove());
}
function onListDragOver(e, list, node, cardsEl) {
  if (!drag) return;
  e.preventDefault();
  if (drag.type === "card") {
    clearMarkers();
    const before = [...cardsEl.querySelectorAll(".card:not(.dragging)")].find((c) => {
      const r = c.getBoundingClientRect();
      return e.clientY < r.top + r.height / 2;
    });
    const marker = el("div", { className: "drop-marker" });
    before ? cardsEl.insertBefore(marker, before) : cardsEl.append(marker);
    drag.beforeId = before ? before.dataset.id : null;
    drag.toList = list.id;
  } else {
    const r = node.getBoundingClientRect();
    drag.toList = list.id;
    drag.after = e.clientX > r.left + r.width / 2;
  }
}
function onDrop(e, list) {
  if (!drag) return;
  e.preventDefault();
  const d = drag;
  drag = null;
  clearMarkers();
  if (d.type === "card") {
    const target = board.lists.find((l) => l.id === (d.toList || list.id));
    const rest = target.tickets.filter((t) => t.id !== d.id);
    const idx = d.beforeId ? rest.findIndex((t) => t.id === d.beforeId) : -1;
    mutate(() => api("PATCH", `/api/tickets/${d.id}`, { list_id: target.id, position: idx >= 0 ? idx : rest.length }));
  } else if (d.id !== list.id) {
    const rest = board.lists.filter((l) => l.id !== d.id);
    let to = rest.findIndex((l) => l.id === list.id);
    if (d.after) to++;
    mutate(() => api("PATCH", `/api/lists/${d.id}`, { position: to }));
  } else {
    render();
  }
}

function composer({ placeholder, multiline, label, onSubmit, onCancel }) {
  const field = el(multiline ? "textarea" : "input", { placeholder, rows: 3 });
  const submit = () => {
    const v = field.value.trim();
    v ? onSubmit(v) : onCancel();
  };
  field.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
    if (e.key === "Escape") onCancel();
  });
  const ok = el("button", { className: "primary", textContent: label });
  ok.addEventListener("click", submit);
  const cancel = el("button", { className: "ghost", textContent: "Cancel" });
  cancel.addEventListener("click", onCancel);
  const node = el("div", { className: "composer" }, field, el("div", { className: "row" }, ok, cancel));
  setTimeout(() => field.focus());
  return node;
}

function renderAddCard(list) {
  const btn = el("button", { className: "add-card", textContent: "+ Add a ticket" });
  btn.addEventListener("click", () => {
    btn.replaceWith(composer({
      placeholder: "Enter a title for this ticket",
      multiline: true,
      label: "Add ticket",
      onSubmit: async (title) => {
        await mutate(() => api("POST", `/api/lists/${list.id}/tickets`, { title }));
        document.querySelector(`.list[data-id="${list.id}"] .add-card`)?.click();
      },
      onCancel: render,
    }));
  });
  return btn;
}
function renderAddList() {
  const wrap = el("div", { className: "add-list-wrap" });
  const btn = el("button", { className: "add-list", textContent: "+ Add another list" });
  btn.addEventListener("click", () => {
    wrap.replaceChildren(composer({
      placeholder: "Enter list title",
      label: "Add list",
      onSubmit: (name) => mutate(() => api("POST", `/api/boards/${board.id}/lists`, { name })),
      onCancel: render,
    }));
  });
  wrap.append(btn);
  return wrap;
}

const dialog = $("#card-dialog");
function openCardDialog(id) {
  openCard = id;
  if (!findCard(id)) return;
  $("#desc-edit").hidden = true;
  fillDialog();
  if (!dialog.open) dialog.showModal();
  autosize($("#card-title"));
}
function fillDialog() {
  const { card, list } = findCard(openCard);
  const title = $("#card-title");
  if (document.activeElement !== title) title.value = card.title;
  autosize(title);
  $("#card-list-name").textContent = list.name;
  if ($("#desc-edit").hidden) showDesc(card);
  renderAttachments(card);
  renderChecklists(card);
}
function autosize(t) {
  t.style.height = "auto";
  t.style.height = t.scrollHeight + "px";
}
const current = () => openCard && findCard(openCard);
function showDesc(card) {
  $("#desc-view").innerHTML = markdown(card.description);
  $("#desc-view").hidden = false;
  $("#desc-edit").hidden = true;
  $("#desc-toggle").textContent = "Edit";
}
$("#card-title").addEventListener("input", (e) => autosize(e.target));
$("#card-title").addEventListener("change", (e) => {
  const f = current();
  const title = e.target.value.trim();
  if (f && title && title !== f.card.title) mutate(() => api("PATCH", `/api/tickets/${f.card.id}`, { title }));
});
$("#card-title").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } });
async function saveDesc() {
  const f = current();
  const edit = $("#desc-edit");
  if (!f || edit.hidden) return;
  const description = edit.value;
  edit.hidden = true;
  if (description !== f.card.description) await mutate(() => api("PATCH", `/api/tickets/${f.card.id}`, { description }));
  else showDesc(f.card);
}
$("#desc-toggle").addEventListener("click", () => {
  const f = current();
  if (!f) return;
  const edit = $("#desc-edit");
  if (edit.hidden) {
    edit.value = f.card.description;
    edit.hidden = false;
    $("#desc-view").hidden = true;
    $("#desc-toggle").textContent = "Save";
    edit.focus();
  } else {
    saveDesc();
  }
});
$("#delete-card").addEventListener("click", () => {
  const f = current();
  if (f && confirm(`Delete ticket "${f.card.title}" and its ${f.card.attachments.length} attachments?`)) {
    dialog.close();
    mutate(() => api("DELETE", `/api/tickets/${f.card.id}`));
  }
});
dialog.addEventListener("close", async () => {
  await saveDesc();
  openCard = null;
});
dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
$("#add-checklist").addEventListener("click", () => {
  const f = current();
  if (f) mutate(() => api("POST", `/api/tickets/${f.card.id}/checklists`, { name: "Checklist" }));
});

function renderAttachments(card) {
  $("#att-count").textContent = card.attachments.length ? `(${card.attachments.length})` : "";
  $("#attachments").replaceChildren(...card.attachments.map((a) => {
    const thumb = el("a", { className: "thumb", href: fileUrl(a), target: "_blank", rel: "noopener", title: a.filename });
    if (isImage(a)) {
      thumb.style.backgroundImage = `url("${fileUrl(a)}")`;
      thumb.addEventListener("click", (e) => { e.preventDefault(); openViewer(a); });
    } else {
      thumb.textContent = (a.filename.split(".").pop() || "file").toUpperCase();
    }
    const del = el("button", { type: "button", textContent: "Delete" });
    del.addEventListener("click", () => {
      if (confirm(`Delete attachment "${a.filename}"?`)) mutate(() => api("DELETE", `/api/attachments/${a.id}`));
    });
    return el("div", { className: "att" }, thumb,
      el("div", { className: "meta" },
        el("div", { className: "name", title: a.filename, textContent: a.filename }),
        el("div", { className: "row" },
          el("span", { textContent: `${fmtBytes(a.bytes)} · ${new Date(a.created_at).toLocaleDateString()}` }),
          el("span", {}, el("a", { href: fileUrl(a, true), textContent: "Download" }), " ", del))));
  }));
}
function openViewer(a) {
  $("#viewer-img").src = fileUrl(a);
  $("#viewer-name").textContent = a.filename;
  $("#viewer").showModal();
}
$("#viewer").addEventListener("click", (e) => { if (e.target.id === "viewer" || e.target.id === "viewer-img") $("#viewer").close(); });

async function upload(files) {
  const f = current();
  if (!f || !files.length) return;
  await mutate(async () => {
    for (const file of files) {
      const name = file.name || `pasted-${Date.now()}.${(file.type.split("/")[1] || "bin")}`;
      await api("POST", `/api/tickets/${f.card.id}/attachments?filename=${encodeURIComponent(name)}`, file);
    }
  });
}
$("#att-input").addEventListener("change", async (e) => {
  await upload([...e.target.files]);
  e.target.value = "";
});
dialog.addEventListener("dragover", (e) => {
  if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); dialog.classList.add("dropping"); }
});
dialog.addEventListener("dragleave", (e) => { if (e.target === dialog) dialog.classList.remove("dropping"); });
dialog.addEventListener("drop", (e) => {
  if (!e.dataTransfer.files.length) return;
  e.preventDefault();
  dialog.classList.remove("dropping");
  upload([...e.dataTransfer.files]);
});
dialog.addEventListener("paste", (e) => {
  const files = [...e.clipboardData.files];
  if (files.length && !(e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement)) {
    e.preventDefault();
    upload(files);
  }
});

function renderChecklists(card) {
  $("#checklists").replaceChildren(...card.checklists.map((cl) => {
    const done = cl.items.filter((i) => i.done).length;
    const name = el("input", { value: cl.name });
    name.addEventListener("change", () => name.value.trim() && mutate(() => api("PATCH", `/api/checklists/${cl.id}`, { name: name.value.trim() })));
    const del = el("button", { type: "button", textContent: "Delete" });
    del.addEventListener("click", () => mutate(() => api("DELETE", `/api/checklists/${cl.id}`)));
    const bar = el("div", { className: "progress" }, el("div"));
    bar.firstChild.style.width = cl.items.length ? `${(100 * done) / cl.items.length}%` : "0";
    const items = cl.items.map((it) => {
      const box = el("input", { type: "checkbox", checked: it.done });
      box.addEventListener("change", () => mutate(() => api("PATCH", `/api/items/${it.id}`, { done: box.checked })));
      const text = el("input", { type: "text", value: it.text });
      text.addEventListener("change", () => text.value.trim() && mutate(() => api("PATCH", `/api/items/${it.id}`, { text: text.value.trim() })));
      const rm = el("button", { type: "button", textContent: "×" });
      rm.addEventListener("click", () => mutate(() => api("DELETE", `/api/items/${it.id}`)));
      return el("div", { className: "item" + (it.done ? " done" : "") }, box, text, rm);
    });
    const add = el("input", { type: "text", placeholder: "Add an item and press Enter" });
    add.dataset.checklist = cl.id;
    add.addEventListener("keydown", async (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const text = add.value.trim();
      if (!text) return;
      await mutate(() => api("POST", `/api/checklists/${cl.id}/items`, { text }));
      document.querySelector(`#checklists input[data-checklist="${cl.id}"]`)?.focus();
    });
    return el("div", { className: "checklist" },
      el("div", { className: "checklist-head" }, name, el("span", { className: "count", textContent: `${done}/${cl.items.length}` }), del),
      bar, ...items, el("div", { className: "item" }, add));
  }));
}

$("#board-name").addEventListener("blur", async (e) => {
  const name = e.target.textContent.trim();
  if (!name || name === board.name) { e.target.textContent = board.name; return; }
  await mutate(() => api("PATCH", `/api/boards/${board.id}`, { name }));
  await loadBoards(board.id);
});
$("#board-name").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } });
$("#board-select").addEventListener("change", (e) => loadBoard(e.target.value));
$("#new-board").addEventListener("click", async () => {
  const name = prompt("Board name")?.trim();
  if (!name) return;
  const b = await api("POST", "/api/boards", { name });
  await loadBoards(b.id);
});
$("#delete-board").addEventListener("click", async () => {
  const count = board.lists.reduce((n, l) => n + l.tickets.length, 0);
  if (!confirm(`Delete board "${board.name}" with ${board.lists.length} lists, ${count} tickets and all their attachments? This cannot be undone.`)) return;
  await api("DELETE", `/api/boards/${board.id}`);
  localStorage.removeItem(LAST_BOARD_KEY);
  await loadBoards();
});
$("#search").addEventListener("input", (e) => { filter = e.target.value.trim(); render(); });
$("#export-btn").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(board, null, 2)], { type: "application/json" });
  const a = el("a", { href: URL.createObjectURL(blob), download: `${board.name}.json` });
  a.click();
  URL.revokeObjectURL(a.href);
});

loadBoards();
