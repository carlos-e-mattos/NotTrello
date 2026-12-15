import { icon } from "./icons.js";
import { markdown, fmtBytes, fmtDate, fmtRelative, dueState, parseDueDate } from "./markdown.js";
import { openPopover, closePopover, confirmPopover, isPopoverOpen } from "./popover.js";

const LAST_BOARD_KEY = "nottrello.lastBoard";
const LABELS_EXPANDED_KEY = "nottrello.labelsExpanded";

const BOARD_THEMES = [
  { id: "purple", name: "Plum", gradient: "linear-gradient(135deg, #2b1d42 0%, #5e2c64 52%, #763a5c 100%)" },
  { id: "ocean", name: "Ocean", gradient: "linear-gradient(135deg, #0b243e 0%, #154c79 55%, #1d6f8a 100%)" },
  { id: "emerald", name: "Forest", gradient: "linear-gradient(135deg, #0c2e26 0%, #155748 55%, #236e56 100%)" },
  { id: "sunset", name: "Sunset", gradient: "linear-gradient(135deg, #3c1b29 0%, #7d3332 55%, #a1522b 100%)" },
  { id: "slate", name: "Slate", gradient: "linear-gradient(135deg, #1b222c 0%, #2b394a 55%, #3b4b5e 100%)" },
  { id: "charcoal", name: "Charcoal", gradient: "linear-gradient(135deg, #16181b 0%, #22262b 55%, #2b3036 100%)" },
];

const LABEL_COLORS = [
  "#216e4e", "#7f5f01", "#a54800", "#ae2e24", "#5e4db2",
  "#0055cc", "#206a83", "#4c6b1f", "#943d73", "#596773",
];

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c != null) node.append(c);
  return node;
};

let boards = [];
let board = null;
let openCardId = null;
let drag = null;
let labelsExpanded = localStorage.getItem(LABELS_EXPANDED_KEY) === "1";
let archiveOpen = false;
let archiveTab = "cards";
let editingDesc = false;
let editingCommentId = null;
let viewerState = null;

const hiddenCheckedChecklists = new Set();
const expandedAttachments = new Set();

const filterState = {
  query: "",
  labelIds: new Set(),
  due: null,
  hasComments: false,
  hasAttachments: false,
};

async function api(method, url, body, headers = {}) {
  const isRaw = body instanceof Blob;
  const res = await fetch(url, {
    method,
    headers: body === undefined ? headers : { "Content-Type": isRaw ? body.type || "application/octet-stream" : "application/json", ...headers },
    body: body === undefined ? undefined : isRaw ? body : JSON.stringify(body),
  });
  if (!res.ok) {
    const msg = (await res.json().catch(() => ({}))).error || res.statusText;
    toast(`${method} failed: ${msg}`, { error: true });
    throw new Error(msg);
  }
  return res.status === 204 ? null : res.json();
}

function toast(msg, opts = {}) {
  const t = $("#toast");
  t.className = "toast" + (opts.error ? " error" : "");
  t.replaceChildren(el("span", { textContent: msg }));
  if (opts.undo) {
    const btn = el("button", { type: "button", className: "toast-undo", textContent: "Undo" });
    btn.addEventListener("click", async () => {
      t.hidden = true;
      await opts.undo();
    });
    t.append(btn);
  }
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), opts.undo ? 6500 : 4000);
}

function parseRoute() {
  const p = location.pathname;
  let m = p.match(/^\/b\/([^/]+)\/c\/([^/]+)\/?$/);
  if (m) return { boardId: decodeURIComponent(m[1]), cardId: decodeURIComponent(m[2]) };
  m = p.match(/^\/b\/([^/]+)\/?$/);
  if (m) return { boardId: decodeURIComponent(m[1]), cardId: null };
  m = p.match(/^\/c\/([^/]+)\/?$/);
  if (m) return { boardId: null, cardId: decodeURIComponent(m[1]) };
  return { boardId: null, cardId: null };
}

function setRoute(boardId, cardId = null, replace = false) {
  const target = cardId ? `/c/${encodeURIComponent(cardId)}` : boardId ? `/b/${encodeURIComponent(boardId)}` : "/";
  if (location.pathname !== target) {
    history[replace ? "replaceState" : "pushState"](null, "", target);
  }
}

function findCardAny(id) {
  if (!board || !id) return null;
  for (const list of board.lists) {
    const idx = list.tickets.findIndex((c) => c.id === id);
    if (idx >= 0) return { list, card: list.tickets[idx], index: idx, archived: false };
  }
  const arch = board.archived_tickets.find((c) => c.id === id);
  if (arch) return { list: { id: arch.list_id, name: arch.list_name }, card: arch, index: -1, archived: true };
  return null;
}

function labelById(id) {
  return board?.labels.find((l) => l.id === id) || null;
}

function activeFilterCount() {
  let n = filterState.labelIds.size;
  if (filterState.due) n++;
  if (filterState.hasComments) n++;
  if (filterState.hasAttachments) n++;
  return n;
}

function hasAnyFilter() {
  return Boolean(filterState.query) || activeFilterCount() > 0;
}

function matchesFilter(card) {
  if (filterState.query) {
    const q = filterState.query.toLowerCase();
    const hit =
      card.title.toLowerCase().includes(q) ||
      card.description.toLowerCase().includes(q) ||
      card.attachments.some((a) => a.filename.toLowerCase().includes(q)) ||
      card.comments.some((c) => c.body.toLowerCase().includes(q));
    if (!hit) return false;
  }
  if (filterState.labelIds.size) {
    const hasMatch = card.label_ids.some((id) => filterState.labelIds.has(id));
    if (!hasMatch) return false;
  }
  if (filterState.due) {
    const state = dueState(card.due_date, card.completed);
    if (filterState.due === "none" && card.due_date) return false;
    if (filterState.due === "overdue" && state !== "overdue") return false;
    if (filterState.due === "soon" && state !== "soon") return false;
    if (filterState.due === "complete" && !card.completed) return false;
  }
  if (filterState.hasComments && !card.comments.length) return false;
  if (filterState.hasAttachments && !card.attachments.length) return false;
  return true;
}

const fileUrl = (a, download) => `/api/attachments/${a.id}/file${download ? "?download" : ""}`;
const isImage = (a) => a.mime_type.startsWith("image/");

function checklistStats(card) {
  let total = 0, done = 0;
  for (const cl of card.checklists) for (const it of cl.items) { total++; if (it.done) done++; }
  return { total, done };
}

function applyTheme(theme) {
  document.body.dataset.theme = BOARD_THEMES.some((t) => t.id === theme) ? theme : "purple";
}

async function loadBoards(selectId, opts = {}) {
  boards = await api("GET", "/api/boards");
  if (!boards.length) {
    const b = await api("POST", "/api/boards", { name: "My board", theme: "purple" });
    boards = [b];
  }
  const id = [selectId, localStorage.getItem(LAST_BOARD_KEY)].find((x) => x && boards.some((b) => b.id === x)) || boards[0].id;
  await loadBoard(id, opts);
}

async function loadBoard(id, opts = {}) {
  board = await api("GET", `/api/boards/${id}`);
  localStorage.setItem(LAST_BOARD_KEY, id);
  applyTheme(board.theme);
  if (!opts.skipRoute && !openCardId) setRoute(board.id, null, !!opts.replaceRoute);
  render();
  if (archiveOpen) renderArchiveDrawer();
}

async function refresh() {
  if (!board) return;
  const [freshBoard, freshBoards] = await Promise.all([
    api("GET", `/api/boards/${board.id}`),
    api("GET", "/api/boards"),
  ]);
  board = freshBoard;
  boards = freshBoards;
  applyTheme(board.theme);
  render();
  if (archiveOpen) renderArchiveDrawer();
  if (openCardId) {
    if (findCardAny(openCardId)) renderCardModal();
    else closeCardModal({ skipRoute: true });
  }
}

async function mutate(fn) {
  try {
    await fn();
  } catch (e) {}
  await refresh();
}

function renderChrome() {
  const bLabel = $("#boards-btn-label");
  if (bLabel && board) bLabel.textContent = board.name;
  const boardNameEl = $("#board-name");
  if (boardNameEl && document.activeElement !== boardNameEl && board) {
    boardNameEl.textContent = board.name;
  }
  if (board) document.title = openCardId && findCardAny(openCardId) ? `${findCardAny(openCardId).card.title} | ${board.name}` : `${board.name} | NotTrello`;

  const fCount = activeFilterCount();
  const fBadge = $("#filter-badge");
  fBadge.textContent = String(fCount);
  fBadge.hidden = fCount === 0;

  $("#search-clear").hidden = !filterState.query;

  const archCount = (board?.archived_tickets.length || 0) + (board?.archived_lists.length || 0);
  const archBadge = $("#archive-badge");
  archBadge.textContent = String(archCount);
  archBadge.hidden = archCount === 0;

  renderActiveFilterChips();
}

function renderActiveFilterChips() {
  const wrap = $("#active-filters");
  wrap.replaceChildren();
  const chips = [];
  for (const lid of filterState.labelIds) {
    const l = labelById(lid);
    if (!l) continue;
    const btn = el("button", { type: "button", ariaLabel: "Remove label filter" }, icon("close", 12));
    btn.addEventListener("click", () => { filterState.labelIds.delete(lid); render(); });
    chips.push(el("span", { className: "filter-chip" }, el("span", { style: `width:8px;height:8px;border-radius:99px;background:${l.color}` }), el("span", { textContent: l.name || "Label" }), btn));
  }
  if (filterState.due) {
    const names = { overdue: "Overdue", soon: "Due soon", none: "No due date", complete: "Completed" };
    const btn = el("button", { type: "button", ariaLabel: "Remove due filter" }, icon("close", 12));
    btn.addEventListener("click", () => { filterState.due = null; render(); });
    chips.push(el("span", { className: "filter-chip" }, el("span", { textContent: names[filterState.due] }), btn));
  }
  if (filterState.hasComments) {
    const btn = el("button", { type: "button", ariaLabel: "Remove comments filter" }, icon("close", 12));
    btn.addEventListener("click", () => { filterState.hasComments = false; render(); });
    chips.push(el("span", { className: "filter-chip" }, el("span", { textContent: "Has comments" }), btn));
  }
  if (filterState.hasAttachments) {
    const btn = el("button", { type: "button", ariaLabel: "Remove attachments filter" }, icon("close", 12));
    btn.addEventListener("click", () => { filterState.hasAttachments = false; render(); });
    chips.push(el("span", { className: "filter-chip" }, el("span", { textContent: "Has attachments" }), btn));
  }
  wrap.hidden = chips.length === 0;
  wrap.append(...chips);
}

function render() {
  if (!board) return;
  renderChrome();
  $("#board").replaceChildren(...board.lists.map(renderList), renderAddList());
}

function renderList(list) {
  const visible = list.tickets.filter(matchesFilter);
  if (list.collapsed) {
    const expandBtn = el("button", { type: "button", className: "icon-btn", title: "Expand list", ariaLabel: "Expand list" }, icon("expand", 16));
    const node = el("section", { className: "list collapsed", title: `Expand "${list.name}"` },
      el("div", { className: "list-collapsed-inner" },
        expandBtn,
        el("span", { className: "list-collapsed-count", textContent: String(visible.length) }),
        el("span", { className: "list-collapsed-title", textContent: list.name })));
    node.dataset.id = list.id;
    node.addEventListener("click", () => mutate(() => api("PATCH", `/api/lists/${list.id}`, { collapsed: false })));
    return node;
  }

  const title = el("input", { className: "list-title", value: list.name, spellcheck: false });
  title.addEventListener("change", () => {
    const name = title.value.trim();
    name ? mutate(() => api("PATCH", `/api/lists/${list.id}`, { name })) : (title.value = list.name);
  });
  title.addEventListener("keydown", (e) => { if (e.key === "Enter") title.blur(); });

  const collapseBtn = el("button", { type: "button", className: "icon-btn", title: "Collapse list", ariaLabel: "Collapse list" }, icon("collapse", 15));
  collapseBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    mutate(() => api("PATCH", `/api/lists/${list.id}`, { collapsed: true }));
  });

  const menuBtn = el("button", { type: "button", className: "icon-btn", title: "List actions", ariaLabel: "List actions" }, icon("more", 16));
  menuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openListMenuPopover(menuBtn, list);
  });

  const countText = hasAnyFilter() ? `${visible.length}/${list.tickets.length}` : String(list.tickets.length);
  const head = el("div", { className: "list-head", draggable: true },
    title,
    el("span", { className: "count", textContent: countText }),
    collapseBtn,
    menuBtn);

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
  const coverAtt = card.cover_attachment_id && card.attachments.find((a) => a.id === card.cover_attachment_id);
  let coverNode = null;
  if (coverAtt && isImage(coverAtt)) {
    coverNode = el("div", { className: "card-cover-img", style: `background-image:url("${fileUrl(coverAtt)}")` });
  } else if (card.cover_color) {
    coverNode = el("div", { className: "card-cover-color", style: `background:${card.cover_color}` });
  }

  let labelsNode = null;
  const cardLabels = card.label_ids.map(labelById).filter(Boolean);
  if (cardLabels.length) {
    labelsNode = el("div", { className: "card-labels" }, ...cardLabels.map((lbl) => {
      const pill = el("span", {
        className: `card-label-pill ${labelsExpanded ? "expanded" : "compact"}`,
        style: `background:${lbl.color}`,
        title: lbl.name || "Toggle label names",
        textContent: labelsExpanded ? lbl.name : "",
      });
      pill.addEventListener("click", (e) => {
        e.stopPropagation();
        labelsExpanded = !labelsExpanded;
        localStorage.setItem(LABELS_EXPANDED_KEY, labelsExpanded ? "1" : "0");
        render();
      });
      return pill;
    }));
  }

  const completeBtn = el("button", {
    type: "button",
    className: "card-complete-btn",
    title: card.completed ? "Mark incomplete" : "Mark complete",
    ariaLabel: card.completed ? "Mark incomplete" : "Mark complete",
  }, icon(card.completed ? "checkCircle" : "circle", 16));
  completeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    mutate(() => api("PATCH", `/api/tickets/${card.id}`, { completed: !card.completed }));
  });

  const titleRow = el("div", { className: "card-title-row" }, completeBtn, el("div", { className: "card-title-text", textContent: card.title }));

  const badges = el("div", { className: "badges" });
  if (card.due_date) {
    const st = dueState(card.due_date, card.completed);
    badges.append(el("span", { className: `badge due-${st}`, title: `Due ${fmtDate(card.due_date, true)}` },
      icon("calendar", 12), el("span", { textContent: fmtDate(card.due_date) })));
  }
  if (card.description) {
    badges.append(el("span", { className: "badge plain", title: "This card has a description" }, icon("description", 13)));
  }
  if (card.comments.length) {
    badges.append(el("span", { className: "badge plain", title: "Comments" }, icon("comment", 13), el("span", { textContent: String(card.comments.length) })));
  }
  if (card.attachments.length) {
    badges.append(el("span", { className: "badge plain", title: "Attachments" }, icon("attachment", 13), el("span", { textContent: String(card.attachments.length) })));
  }
  const { total, done } = checklistStats(card);
  if (total) {
    badges.append(el("span", { className: "badge" + (done === total ? " done" : " plain"), title: "Checklist items" },
      icon("checklist", 13), el("span", { textContent: `${done}/${total}` })));
  }

  const body = el("div", { className: "card-body" }, labelsNode, titleRow, badges.childElementCount ? badges : null);
  const node = el("article", { className: "card" + (card.completed ? " completed" : ""), draggable: true }, coverNode, body);
  node.dataset.id = card.id;
  node.addEventListener("click", () => openCardModal(card.id));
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
  const ok = el("button", { type: "button", className: "btn-primary", textContent: label });
  ok.addEventListener("click", submit);
  const cancel = el("button", { type: "button", className: "btn-ghost" }, icon("close", 16));
  cancel.addEventListener("click", onCancel);
  const node = el("div", { className: "composer" }, field, el("div", { className: "row" }, ok, cancel));
  setTimeout(() => field.focus());
  return node;
}

function renderAddCard(list) {
  const btn = el("button", { type: "button", className: "add-card" }, icon("plus", 15), el("span", { textContent: "Add a card" }));
  btn.addEventListener("click", () => {
    btn.replaceWith(composer({
      placeholder: "Enter a title for this card...",
      multiline: true,
      label: "Add card",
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
  const btn = el("button", { type: "button", className: "add-list" }, icon("plus", 15), el("span", { textContent: "Add another list" }));
  btn.addEventListener("click", () => {
    wrap.replaceChildren(composer({
      placeholder: "Enter list name...",
      label: "Add list",
      onSubmit: (name) => mutate(() => api("POST", `/api/boards/${board.id}/lists`, { name })),
      onCancel: render,
    }));
  });
  wrap.append(btn);
  return wrap;
}

function openBoardsPopover(anchor) {
  openPopover({
    anchor,
    title: "Boards",
    width: 320,
    content: (body) => {
      const listWrap = el("div", { className: "menu-list" });
      for (const b of boards) {
        const themeObj = BOARD_THEMES.find((t) => t.id === b.theme) || BOARD_THEMES[0];
        const dot = el("span", { style: `width:16px;height:12px;border-radius:3px;flex-shrink:0;background:${themeObj.gradient}` });
        const checkEl = b.id === board?.id ? icon("check", 14) : null;
        const item = el("button", { type: "button", className: "menu-item" },
          dot,
          el("span", { textContent: b.name, style: "overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }),
          el("span", { className: "menu-item-meta", textContent: String(b.ticket_count) }),
          checkEl);
        item.addEventListener("click", async () => {
          closePopover();
          if (openCardId) closeCardModal({ skipRoute: true });
          await loadBoard(b.id);
        });
        listWrap.append(item);
      }

      const divider = el("div", { className: "menu-divider" });
      const newLabel = el("div", { className: "popover-label", textContent: "Create new board" });
      const nameInput = el("input", { type: "text", className: "popover-input", placeholder: "Board title..." });
      let pickedTheme = "purple";
      const swatches = el("div", { className: "theme-grid" });
      for (const t of BOARD_THEMES) {
        const sw = el("button", {
          type: "button",
          className: "theme-swatch" + (t.id === pickedTheme ? " active" : ""),
          style: `background:${t.gradient}`,
          textContent: t.name,
        });
        sw.addEventListener("click", () => {
          pickedTheme = t.id;
          swatches.querySelectorAll(".theme-swatch").forEach((x) => x.classList.remove("active"));
          sw.classList.add("active");
        });
        swatches.append(sw);
      }
      const createBtn = el("button", { type: "button", className: "btn-primary", textContent: "Create board" });
      const submit = async () => {
        const name = nameInput.value.trim();
        if (!name) { nameInput.focus(); return; }
        closePopover();
        const created = await api("POST", "/api/boards", { name, theme: pickedTheme });
        if (openCardId) closeCardModal({ skipRoute: true });
        await loadBoards(created.id);
      };
      createBtn.addEventListener("click", submit);
      nameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });

      body.append(listWrap, divider, newLabel, nameInput, swatches, createBtn);
    },
  });
}

function openCreatePopover(anchor) {
  if (!board) return;
  openPopover({
    anchor,
    title: "Create",
    width: 310,
    content: (body) => {
      const tabs = el("div", { className: "preset-row" });
      let mode = board.lists.length ? "card" : "board";
      const tabCard = el("button", { type: "button", className: "preset-btn btn-subtle" + (mode === "card" ? " active" : ""), textContent: "New card" });
      const tabBoard = el("button", { type: "button", className: "preset-btn btn-subtle" + (mode === "board" ? " active" : ""), textContent: "New board" });
      const pane = el("div", { style: "display:flex;flex-direction:column;gap:8px" });

      const renderPane = () => {
        pane.replaceChildren();
        tabCard.className = "preset-btn btn-subtle" + (mode === "card" ? " active" : "");
        tabBoard.className = "preset-btn btn-subtle" + (mode === "board" ? " active" : "");
        if (mode === "card") {
          if (!board.lists.length) {
            pane.append(el("p", { className: "popover-msg", textContent: "Create a list on this board first." }));
            return;
          }
          let listId = board.lists[0].id;
          const titleInput = el("input", { type: "text", className: "popover-input", placeholder: "Card title..." });
          const listWrap = el("div", { className: "menu-list" });
          for (const l of board.lists) {
            const b = el("button", { type: "button", className: "menu-item" },
              el("span", { textContent: l.name }),
              l.id === listId ? icon("check", 14) : null);
            b.addEventListener("click", () => {
              listId = l.id;
              listWrap.querySelectorAll(".menu-item").forEach((row, i) => {
                const svg = row.querySelector("svg");
                if (svg) svg.remove();
                if (board.lists[i].id === listId) row.append(icon("check", 14));
              });
            });
            listWrap.append(b);
          }
          const addBtn = el("button", { type: "button", className: "btn-primary", textContent: "Create card" });
          const submit = async () => {
            const title = titleInput.value.trim();
            if (!title) { titleInput.focus(); return; }
            closePopover();
            await mutate(() => api("POST", `/api/lists/${listId}/tickets`, { title }));
          };
          addBtn.addEventListener("click", submit);
          titleInput.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
          pane.append(el("div", { className: "popover-label", textContent: "Card title" }), titleInput,
            el("div", { className: "popover-label", textContent: "List" }), listWrap, addBtn);
          setTimeout(() => titleInput.focus());
        } else {
          const nameInput = el("input", { type: "text", className: "popover-input", placeholder: "Board title..." });
          let pickedTheme = "purple";
          const swatches = el("div", { className: "theme-grid" });
          for (const t of BOARD_THEMES) {
            const sw = el("button", {
              type: "button",
              className: "theme-swatch" + (t.id === pickedTheme ? " active" : ""),
              style: `background:${t.gradient}`,
              textContent: t.name,
            });
            sw.addEventListener("click", () => {
              pickedTheme = t.id;
              swatches.querySelectorAll(".theme-swatch").forEach((x) => x.classList.remove("active"));
              sw.classList.add("active");
            });
            swatches.append(sw);
          }
          const addBtn = el("button", { type: "button", className: "btn-primary", textContent: "Create board" });
          const submit = async () => {
            const name = nameInput.value.trim();
            if (!name) { nameInput.focus(); return; }
            closePopover();
            const created = await api("POST", "/api/boards", { name, theme: pickedTheme });
            if (openCardId) closeCardModal({ skipRoute: true });
            await loadBoards(created.id);
          };
          addBtn.addEventListener("click", submit);
          nameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
          pane.append(el("div", { className: "popover-label", textContent: "Board name" }), nameInput,
            el("div", { className: "popover-label", textContent: "Background" }), swatches, addBtn);
          setTimeout(() => nameInput.focus());
        }
      };

      tabCard.addEventListener("click", () => { mode = "card"; renderPane(); });
      tabBoard.addEventListener("click", () => { mode = "board"; renderPane(); });
      tabs.append(tabCard, tabBoard);
      body.append(tabs, pane);
      renderPane();
    },
  });
}

function openFilterPopover(anchor) {
  if (!board) return;
  openPopover({
    anchor,
    title: "Filter cards",
    width: 316,
    content: (body) => {
      const renderBody = () => {
        body.replaceChildren();
        body.append(el("div", { className: "popover-label", textContent: "Labels" }));
        const lblWrap = el("div", { className: "menu-list" });
        for (const l of board.labels) {
          const checked = filterState.labelIds.has(l.id);
          const box = el("input", { type: "checkbox", className: "label-pick-check", checked });
          const pill = el("button", { type: "button", className: "label-pick-color", style: `background:${l.color}`, textContent: l.name || " " });
          const toggle = () => {
            if (filterState.labelIds.has(l.id)) filterState.labelIds.delete(l.id);
            else filterState.labelIds.add(l.id);
            render();
            renderBody();
          };
          box.addEventListener("change", toggle);
          pill.addEventListener("click", toggle);
          lblWrap.append(el("div", { className: "label-pick-row" }, box, pill));
        }
        body.append(lblWrap);

        body.append(el("div", { className: "popover-label", textContent: "Due date" }));
        const dueOpts = [
          ["overdue", "Overdue"],
          ["soon", "Due soon (24h)"],
          ["none", "No due date"],
          ["complete", "Marked complete"],
        ];
        const dueWrap = el("div", { className: "preset-row" });
        for (const [val, text] of dueOpts) {
          const btn = el("button", {
            type: "button",
            className: "preset-btn btn-subtle" + (filterState.due === val ? " active" : ""),
            textContent: text,
          });
          btn.addEventListener("click", () => {
            filterState.due = filterState.due === val ? null : val;
            render();
            renderBody();
          });
          dueWrap.append(btn);
        }
        body.append(dueWrap);

        body.append(el("div", { className: "popover-label", textContent: "Card content" }));
        const actWrap = el("div", { className: "preset-row" });
        const cBtn = el("button", {
          type: "button",
          className: "preset-btn btn-subtle" + (filterState.hasComments ? " active" : ""),
          textContent: "Has comments",
        });
        cBtn.addEventListener("click", () => { filterState.hasComments = !filterState.hasComments; render(); renderBody(); });
        const aBtn = el("button", {
          type: "button",
          className: "preset-btn btn-subtle" + (filterState.hasAttachments ? " active" : ""),
          textContent: "Has attachments",
        });
        aBtn.addEventListener("click", () => { filterState.hasAttachments = !filterState.hasAttachments; render(); renderBody(); });
        actWrap.append(cBtn, aBtn);
        body.append(actWrap);

        if (activeFilterCount() > 0) {
          const resetBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Clear all filters" });
          resetBtn.addEventListener("click", () => {
            filterState.labelIds.clear();
            filterState.due = null;
            filterState.hasComments = false;
            filterState.hasAttachments = false;
            render();
            renderBody();
          });
          body.append(resetBtn);
        }
      };
      renderBody();
    },
  });
}

function openThemePopover(anchor) {
  if (!board) return;
  openPopover({
    anchor,
    title: "Board background",
    width: 300,
    content: (body) => {
      const grid = el("div", { className: "theme-grid" });
      for (const t of BOARD_THEMES) {
        const sw = el("button", {
          type: "button",
          className: "theme-swatch" + (board.theme === t.id ? " active" : ""),
          style: `background:${t.gradient}`,
          textContent: t.name,
        });
        sw.addEventListener("click", async () => {
          applyTheme(t.id);
          await mutate(() => api("PATCH", `/api/boards/${board.id}`, { theme: t.id }));
          grid.querySelectorAll(".theme-swatch").forEach((x) => x.classList.remove("active"));
          sw.classList.add("active");
        });
        grid.append(sw);
      }
      body.append(grid);
    },
  });
}

function openBoardMenuPopover(anchor) {
  if (!board) return;
  openPopover({
    anchor,
    title: "Board menu",
    width: 260,
    content: (body) => {
      const list = el("div", { className: "menu-list" });
      const expBtn = el("button", { type: "button", className: "menu-item" }, icon("download", 15), el("span", { textContent: "Export board JSON" }));
      expBtn.addEventListener("click", () => {
        closePopover();
        const blob = new Blob([JSON.stringify(board, null, 2)], { type: "application/json" });
        const a = el("a", { href: URL.createObjectURL(blob), download: `${board.name}.json` });
        a.click();
        URL.revokeObjectURL(a.href);
      });
      const archBtn = el("button", { type: "button", className: "menu-item" }, icon("archive", 15), el("span", { textContent: "Archived items" }));
      archBtn.addEventListener("click", () => {
        closePopover();
        archiveOpen = true;
        renderArchiveDrawer();
      });
      const delBtn = el("button", { type: "button", className: "menu-item danger" }, icon("trash", 15), el("span", { textContent: "Delete board" }));
      delBtn.addEventListener("click", () => {
        const count = board.lists.reduce((n, l) => n + l.tickets.length, 0) + board.archived_tickets.length;
        confirmPopover({
          anchor,
          title: "Delete board?",
          message: `Permanently delete "${board.name}" with ${board.lists.length} lists, ${count} cards, and all attachments?`,
          confirmLabel: "Delete board",
          onConfirm: async () => {
            const deletingId = board.id;
            await api("DELETE", `/api/boards/${deletingId}`);
            localStorage.removeItem(LAST_BOARD_KEY);
            if (openCardId) closeCardModal({ skipRoute: true });
            await loadBoards();
          },
        });
      });
      list.append(expBtn, archBtn, el("div", { className: "menu-divider" }), delBtn);
      body.append(list);
    },
  });
}

function openListMenuPopover(anchor, list) {
  openPopover({
    anchor,
    title: "List actions",
    width: 264,
    content: (body) => {
      const renderMain = () => {
        body.replaceChildren();
        const menu = el("div", { className: "menu-list" });
        const addBtn = el("button", { type: "button", className: "menu-item" }, icon("plus", 15), el("span", { textContent: "Add card" }));
        addBtn.addEventListener("click", () => {
          closePopover();
          document.querySelector(`.list[data-id="${list.id}"] .add-card`)?.click();
        });
        const colBtn = el("button", { type: "button", className: "menu-item" }, icon("collapse", 15), el("span", { textContent: "Collapse list" }));
        colBtn.addEventListener("click", () => {
          closePopover();
          mutate(() => api("PATCH", `/api/lists/${list.id}`, { collapsed: true }));
        });
        const moveBtn = el("button", { type: "button", className: "menu-item" }, icon("arrowRight", 15), el("span", { textContent: "Move list..." }));
        moveBtn.addEventListener("click", renderMove);

        const archBtn = el("button", { type: "button", className: "menu-item" }, icon("archive", 15), el("span", { textContent: "Archive list" }));
        archBtn.addEventListener("click", async () => {
          closePopover();
          await mutate(() => api("PATCH", `/api/lists/${list.id}`, { archived: true }));
          toast(`Archived "${list.name}"`, {
            undo: () => mutate(() => api("PATCH", `/api/lists/${list.id}`, { archived: false })),
          });
        });

        const delBtn = el("button", { type: "button", className: "menu-item danger" }, icon("trash", 15), el("span", { textContent: "Delete list permanently" }));
        delBtn.addEventListener("click", () => {
          confirmPopover({
            anchor,
            title: "Delete list?",
            message: `Permanently delete "${list.name}" and its ${list.tickets.length} cards?`,
            confirmLabel: "Delete list",
            onConfirm: () => mutate(() => api("DELETE", `/api/lists/${list.id}`)),
          });
        });
        menu.append(addBtn, colBtn, moveBtn, el("div", { className: "menu-divider" }), archBtn, delBtn);
        body.append(menu);
      };

      const renderMove = () => {
        body.replaceChildren();
        const backBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Back" });
        backBtn.addEventListener("click", renderMain);
        const posWrap = el("div", { className: "menu-list" });
        board.lists.forEach((l, idx) => {
          const btn = el("button", { type: "button", className: "menu-item" },
            el("span", { textContent: `Position ${idx + 1}` + (l.id === list.id ? " (current)" : "") }),
            l.id === list.id ? icon("check", 14) : null);
          btn.addEventListener("click", () => {
            closePopover();
            mutate(() => api("PATCH", `/api/lists/${list.id}`, { position: idx }));
          });
          posWrap.append(btn);
        });
        body.append(el("div", { className: "popover-label", textContent: "Move list to position" }), posWrap, backBtn);
      };

      renderMain();
    },
  });
}

function renderArchiveDrawer() {
  const drawer = $("#archive-drawer");
  drawer.hidden = !archiveOpen;
  if (!archiveOpen || !board) return;

  const closeBtn = el("button", { type: "button", className: "icon-btn", ariaLabel: "Close archive" }, icon("close", 16));
  closeBtn.addEventListener("click", () => { archiveOpen = false; drawer.hidden = true; });
  const head = el("div", { className: "drawer-head" }, el("h2", { textContent: "Archive" }), closeBtn);

  const tabCards = el("button", {
    type: "button",
    className: "drawer-tab" + (archiveTab === "cards" ? " active" : ""),
    textContent: `Cards (${board.archived_tickets.length})`,
  });
  tabCards.addEventListener("click", () => { archiveTab = "cards"; renderArchiveDrawer(); });
  const tabLists = el("button", {
    type: "button",
    className: "drawer-tab" + (archiveTab === "lists" ? " active" : ""),
    textContent: `Lists (${board.archived_lists.length})`,
  });
  tabLists.addEventListener("click", () => { archiveTab = "lists"; renderArchiveDrawer(); });
  const tabs = el("div", { className: "drawer-tabs" }, tabCards, tabLists);

  const body = el("div", { className: "drawer-body" });
  if (archiveTab === "cards") {
    if (!board.archived_tickets.length) {
      body.append(el("div", { className: "drawer-empty", textContent: "No archived cards" }));
    } else {
      for (const c of board.archived_tickets) {
        const viewBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Open" });
        viewBtn.addEventListener("click", () => openCardModal(c.id));
        const restoreBtn = el("button", { type: "button", className: "btn-subtle" }, icon("restore", 14), el("span", { textContent: "Restore" }));
        restoreBtn.addEventListener("click", () => mutate(() => api("PATCH", `/api/tickets/${c.id}`, { archived: false })));
        const delBtn = el("button", { type: "button", className: "btn-danger" }, icon("trash", 14), el("span", { textContent: "Delete" }));
        delBtn.addEventListener("click", () => {
          confirmPopover({
            anchor: delBtn,
            title: "Delete card?",
            message: `Permanently delete "${c.title}" and its ${c.attachments.length} attachments?`,
            confirmLabel: "Delete",
            onConfirm: () => mutate(() => api("DELETE", `/api/tickets/${c.id}`)),
          });
        });
        body.append(el("div", { className: "archive-item" },
          el("div", { className: "archive-item-title", textContent: c.title }),
          el("div", { className: "archive-item-sub", textContent: `From ${c.list_name}` }),
          el("div", { className: "archive-item-actions" }, viewBtn, restoreBtn, delBtn)));
      }
    }
  } else {
    if (!board.archived_lists.length) {
      body.append(el("div", { className: "drawer-empty", textContent: "No archived lists" }));
    } else {
      for (const l of board.archived_lists) {
        const restoreBtn = el("button", { type: "button", className: "btn-subtle" }, icon("restore", 14), el("span", { textContent: "Send to board" }));
        restoreBtn.addEventListener("click", () => mutate(() => api("PATCH", `/api/lists/${l.id}`, { archived: false })));
        const delBtn = el("button", { type: "button", className: "btn-danger" }, icon("trash", 14), el("span", { textContent: "Delete" }));
        delBtn.addEventListener("click", () => {
          confirmPopover({
            anchor: delBtn,
            title: "Delete list?",
            message: `Permanently delete archived list "${l.name}" and its ${l.ticket_count} cards?`,
            confirmLabel: "Delete",
            onConfirm: () => mutate(() => api("DELETE", `/api/lists/${l.id}`)),
          });
        });
        body.append(el("div", { className: "archive-item" },
          el("div", { className: "archive-item-title", textContent: l.name }),
          el("div", { className: "archive-item-sub", textContent: `${l.ticket_count} cards` }),
          el("div", { className: "archive-item-actions" }, restoreBtn, delBtn)));
      }
    }
  }

  drawer.replaceChildren(head, tabs, body);
}

function openCardModal(id, opts = {}) {
  const found = findCardAny(id);
  if (!found) return false;
  openCardId = id;
  editingDesc = false;
  editingCommentId = null;
  if (!opts.skipRoute) setRoute(board.id, id);
  renderChrome();
  renderCardModal();
  $("#card-modal-backdrop").hidden = false;
  return true;
}

function closeCardModal(opts = {}) {
  if (!openCardId) return;
  closePopover();
  openCardId = null;
  editingDesc = false;
  editingCommentId = null;
  const backdrop = $("#card-modal-backdrop");
  backdrop.hidden = true;
  backdrop.replaceChildren();
  if (!opts.skipRoute && board) setRoute(board.id, null);
  renderChrome();
}

function autosize(t) {
  t.style.height = "auto";
  t.style.height = t.scrollHeight + "px";
}

function renderCardModal() {
  const found = findCardAny(openCardId);
  if (!found) { closeCardModal({ skipRoute: true }); return; }
  const { card, list, archived } = found;
  const backdrop = $("#card-modal-backdrop");

  const moveBtn = el("button", { type: "button", className: "list-pill-btn", id: "modal-move-btn" },
    el("span", { textContent: list.name }),
    icon("chevronDown", 14));
  moveBtn.addEventListener("click", () => openMoveCardPopover(moveBtn, card));

  const coverBtn = el("button", { type: "button", className: "icon-btn", title: "Cover", ariaLabel: "Cover" }, icon("cover", 16));
  coverBtn.addEventListener("click", () => openCoverPopover(coverBtn, card));

  const linkBtn = el("button", { type: "button", className: "icon-btn", title: "Copy card link", ariaLabel: "Copy card link" }, icon("link", 16));
  linkBtn.addEventListener("click", async () => {
    const url = `${location.origin}/c/${encodeURIComponent(card.id)}`;
    try { await navigator.clipboard.writeText(url); } catch {}
    toast("Card link copied");
  });

  const moreBtn = el("button", { type: "button", className: "icon-btn", title: "Card actions", ariaLabel: "Card actions" }, icon("more", 16));
  moreBtn.addEventListener("click", () => openCardMenuPopover(moreBtn, card, archived));

  const closeBtn = el("button", { type: "button", className: "icon-btn", title: "Close (Esc)", ariaLabel: "Close" }, icon("close", 18));
  closeBtn.addEventListener("click", () => closeCardModal());

  const topBar = el("div", { className: "modal-top-bar" },
    moveBtn,
    el("div", { className: "modal-top-actions" }, coverBtn, linkBtn, moreBtn, closeBtn));

  const coverAtt = card.cover_attachment_id && card.attachments.find((a) => a.id === card.cover_attachment_id);
  let headerEl = topBar;
  if (coverAtt && isImage(coverAtt)) {
    headerEl = el("div", { className: "modal-cover", style: `background-image:url("${fileUrl(coverAtt)}")` }, topBar);
  } else if (card.cover_color) {
    headerEl = el("div", { className: "modal-cover color-cover", style: `background:${card.cover_color}` }, topBar);
  }

  let archivedBanner = null;
  if (archived) {
    const restoreBtn = el("button", { type: "button", className: "btn-primary", textContent: "Restore to board" });
    restoreBtn.addEventListener("click", () => mutate(() => api("PATCH", `/api/tickets/${card.id}`, { archived: false })));
    archivedBanner = el("div", { className: "archived-banner" },
      el("span", { textContent: "This card is archived." }),
      restoreBtn);
  }

  const completeBtn = el("button", {
    type: "button",
    className: "modal-complete-btn" + (card.completed ? " completed" : ""),
    title: card.completed ? "Mark incomplete" : "Mark complete",
    ariaLabel: card.completed ? "Mark incomplete" : "Mark complete",
  }, icon(card.completed ? "checkCircle" : "circle", 20));
  completeBtn.addEventListener("click", () => mutate(() => api("PATCH", `/api/tickets/${card.id}`, { completed: !card.completed })));

  const titleInput = el("textarea", { id: "card-title", rows: 1, spellcheck: false, value: card.title });
  titleInput.addEventListener("input", () => autosize(titleInput));
  titleInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); titleInput.blur(); }
  });
  titleInput.addEventListener("change", () => {
    const t = titleInput.value.trim();
    if (t && t !== card.title) mutate(() => api("PATCH", `/api/tickets/${card.id}`, { title: t }));
    else titleInput.value = card.title;
  });
  const titleRow = el("div", { className: "modal-title-row" }, completeBtn, titleInput);

  const chipLabels = el("button", { type: "button", className: "chip-btn" }, icon("label", 14), el("span", { textContent: "Labels" }));
  chipLabels.addEventListener("click", () => openLabelsPopover(chipLabels, card));

  const chipDates = el("button", { type: "button", className: "chip-btn" }, icon("calendar", 14), el("span", { textContent: "Dates" }));
  chipDates.addEventListener("click", () => openDatesPopover(chipDates, card));

  const chipChecklist = el("button", { type: "button", className: "chip-btn" }, icon("checklist", 14), el("span", { textContent: "Checklist" }));
  chipChecklist.addEventListener("click", () => openChecklistPopover(chipChecklist, card));

  const fileInput = el("input", { type: "file", multiple: true, hidden: true });
  fileInput.addEventListener("change", async () => {
    await uploadFiles(card.id, [...fileInput.files]);
    fileInput.value = "";
  });
  const chipAttach = el("button", { type: "button", className: "chip-btn" }, icon("attachment", 14), el("span", { textContent: "Attachment" }), fileInput);
  chipAttach.addEventListener("click", (e) => { if (e.target !== fileInput) fileInput.click(); });

  const chipCover = el("button", { type: "button", className: "chip-btn" }, icon("cover", 14), el("span", { textContent: "Cover" }));
  chipCover.addEventListener("click", () => openCoverPopover(chipCover, card));

  const actionChips = el("div", { className: "action-chips" }, chipLabels, chipDates, chipChecklist, chipAttach, chipCover);

  let metaStrip = null;
  const cardLabels = card.label_ids.map(labelById).filter(Boolean);
  if (cardLabels.length || card.due_date) {
    metaStrip = el("div", { className: "meta-strip" });
    if (cardLabels.length) {
      const lblWrap = el("div", { className: "modal-labels" });
      for (const l of cardLabels) {
        const chip = el("button", {
          type: "button",
          className: "modal-label-chip",
          style: `background:${l.color}`,
          textContent: l.name || " ",
        });
        chip.addEventListener("click", () => openLabelsPopover(chip, card));
        lblWrap.append(chip);
      }
      const plusLbl = el("button", { type: "button", className: "btn-subtle", style: "height:28px;padding:0 8px", ariaLabel: "Add label" }, icon("plus", 14));
      plusLbl.addEventListener("click", () => openLabelsPopover(plusLbl, card));
      lblWrap.append(plusLbl);
      metaStrip.append(el("div", {}, el("div", { className: "meta-block-label", textContent: "Labels" }), lblWrap));
    }
    if (card.due_date) {
      const st = dueState(card.due_date, card.completed);
      const box = el("input", { type: "checkbox", checked: card.completed, style: "width:15px;height:15px;accent-color:#579dff;cursor:pointer" });
      box.addEventListener("change", () => mutate(() => api("PATCH", `/api/tickets/${card.id}`, { completed: box.checked })));
      const tagMap = { complete: "Complete", overdue: "Overdue", soon: "Due soon" };
      const tag = tagMap[st] ? el("span", { className: `due-tag ${st}`, textContent: tagMap[st] }) : null;
      const dateBtn = el("button", { type: "button", className: "btn-ghost", style: "padding:0;color:inherit", textContent: fmtDate(card.due_date, true) });
      dateBtn.addEventListener("click", () => openDatesPopover(dateBtn, card));
      metaStrip.append(el("div", {},
        el("div", { className: "meta-block-label", textContent: "Due date" }),
        el("div", { className: "due-chip" }, box, dateBtn, tag)));
    }
  }

  const descSection = renderDescriptionSection(card);
  const attSection = renderAttachmentsSection(card);
  const clSection = renderChecklistsSection(card);

  const mainCol = el("div", { className: "modal-main" }, titleRow, actionChips, metaStrip, descSection, attSection, clSection);
  const sideCol = renderCommentsColumn(card);

  const modal = el("div", { className: "card-modal" }, headerEl, archivedBanner, el("div", { className: "modal-columns" }, mainCol, sideCol));

  modal.addEventListener("dragover", (e) => {
    if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); modal.classList.add("dropping"); }
  });
  modal.addEventListener("dragleave", (e) => {
    if (!modal.contains(e.relatedTarget)) modal.classList.remove("dropping");
  });
  modal.addEventListener("drop", (e) => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    modal.classList.remove("dropping");
    uploadFiles(card.id, [...e.dataTransfer.files]);
  });
  modal.addEventListener("paste", (e) => {
    const files = [...e.clipboardData.files];
    if (files.length && !(e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement)) {
      e.preventDefault();
      uploadFiles(card.id, files);
    }
  });

  backdrop.replaceChildren(modal);
  autosize(titleInput);
}

function renderDescriptionSection(card) {
  const sec = el("section");
  const headBtn = el("button", { type: "button", className: "btn-subtle", textContent: editingDesc ? "Cancel" : (card.description ? "Edit" : "Add") });
  const head = el("div", { className: "section-head" },
    el("h3", { className: "section-title" }, icon("description", 16), el("span", { textContent: "Description" })),
    headBtn);

  if (!editingDesc) {
    const view = el("div", { className: "desc-view" + (card.description ? "" : " empty") });
    if (card.description) view.innerHTML = markdown(card.description);
    else view.textContent = "Add a more detailed description...";
    const enterEdit = () => { editingDesc = true; renderCardModal(); };
    headBtn.addEventListener("click", enterEdit);
    view.addEventListener("click", (e) => {
      if (e.target.closest("a")) return;
      enterEdit();
    });
    sec.append(head, view);
  } else {
    const ta = el("textarea", { className: "desc-edit", value: card.description, placeholder: "Write markdown description..." });
    const save = async () => {
      const val = ta.value;
      editingDesc = false;
      if (val !== card.description) await mutate(() => api("PATCH", `/api/tickets/${card.id}`, { description: val }));
      else renderCardModal();
    };
    const saveBtn = el("button", { type: "button", className: "btn-primary", textContent: "Save" });
    saveBtn.addEventListener("click", save);
    const cancelBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Cancel" });
    cancelBtn.addEventListener("click", () => { editingDesc = false; renderCardModal(); });
    headBtn.addEventListener("click", () => { editingDesc = false; renderCardModal(); });
    ta.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); save(); }
    });
    sec.append(head, ta, el("div", { className: "edit-actions" }, saveBtn, cancelBtn));
    setTimeout(() => ta.focus());
  }
  return sec;
}

function renderAttachmentsSection(card) {
  const sec = el("section");
  const fileInput = el("input", { type: "file", multiple: true, hidden: true });
  fileInput.addEventListener("change", async () => {
    await uploadFiles(card.id, [...fileInput.files]);
    fileInput.value = "";
  });
  const addBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Add" }, fileInput);
  addBtn.addEventListener("click", (e) => { if (e.target !== fileInput) fileInput.click(); });

  const countText = card.attachments.length ? ` (${card.attachments.length})` : "";
  const head = el("div", { className: "section-head" },
    el("h3", { className: "section-title" }, icon("attachment", 16), el("span", { textContent: `Attachments${countText}` })),
    addBtn);
  sec.append(head);

  if (card.attachments.length) {
    const showAll = expandedAttachments.has(card.id);
    const ordered = [...card.attachments].reverse();
    const visible = showAll ? ordered : ordered.slice(0, 4);
    const list = el("div", { className: "att-list" });
    for (const a of visible) {
      const thumb = el("a", { className: "att-thumb", href: fileUrl(a), target: "_blank", rel: "noopener", title: a.filename });
      if (isImage(a)) {
        thumb.style.backgroundImage = `url("${fileUrl(a)}")`;
        thumb.addEventListener("click", (e) => { e.preventDefault(); openViewer(card, a.id); });
      } else {
        thumb.textContent = (a.filename.split(".").pop() || "FILE").toUpperCase();
      }
      const isCover = card.cover_attachment_id === a.id;
      const meta = el("div", { className: "att-meta" },
        el("span", { textContent: `${fmtBytes(a.bytes)} · ${fmtDate(a.created_at, true)}` }),
        isCover ? el("span", { className: "att-cover-pill", textContent: "Cover" }) : null);

      const actions = el("div", { className: "att-actions" });
      if (isImage(a)) {
        const covBtn = el("button", {
          type: "button",
          className: "btn-subtle",
          style: "font-size:12px;padding:4px 8px",
          textContent: isCover ? "Remove cover" : "Make cover",
        });
        covBtn.addEventListener("click", () => {
          mutate(() => api("PATCH", `/api/tickets/${card.id}`, { cover_attachment_id: isCover ? null : a.id }));
        });
        actions.append(covBtn);
      }
      const dlLink = el("a", { className: "icon-btn", href: fileUrl(a, true), title: "Download", ariaLabel: "Download" }, icon("download", 15));
      const delBtn = el("button", { type: "button", className: "icon-btn", title: "Delete attachment", ariaLabel: "Delete attachment" }, icon("trash", 15));
      delBtn.addEventListener("click", () => {
        confirmPopover({
          anchor: delBtn,
          title: "Delete attachment?",
          message: `Remove "${a.filename}" permanently?`,
          confirmLabel: "Delete",
          onConfirm: () => mutate(() => api("DELETE", `/api/attachments/${a.id}`)),
        });
      });
      actions.append(dlLink, delBtn);

      list.append(el("div", { className: "att-row" }, thumb, el("div", { className: "att-info" }, el("div", { className: "att-name", textContent: a.filename }), meta), actions));
    }
    sec.append(list);

    if (ordered.length > 4) {
      const hiddenCount = ordered.length - 4;
      const toggleBtn = el("button", {
        type: "button",
        className: "btn-subtle",
        style: "margin-top:8px;font-size:12px",
        textContent: showAll ? "Show fewer attachments" : `View all attachments (${hiddenCount} hidden)`,
      });
      toggleBtn.addEventListener("click", () => {
        if (showAll) expandedAttachments.delete(card.id);
        else expandedAttachments.add(card.id);
        renderCardModal();
      });
      sec.append(toggleBtn);
    }
  } else {
    sec.append(el("p", { className: "hint-text", textContent: "Drop files here or paste an image from your clipboard." }));
  }
  return sec;
}

function renderChecklistsSection(card) {
  const sec = el("section");
  if (!card.checklists.length) return sec;
  for (const cl of card.checklists) {
    const done = cl.items.filter((i) => i.done).length;
    const total = cl.items.length;
    const pct = total ? Math.round((100 * done) / total) : 0;
    const hideDone = hiddenCheckedChecklists.has(cl.id);

    const nameInput = el("input", { type: "text", value: cl.name, spellcheck: false });
    nameInput.addEventListener("change", () => {
      const name = nameInput.value.trim();
      name ? mutate(() => api("PATCH", `/api/checklists/${cl.id}`, { name })) : (nameInput.value = cl.name);
    });
    nameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") nameInput.blur(); });

    const headBtns = [];
    if (done > 0) {
      const toggleHide = el("button", {
        type: "button",
        className: "btn-subtle",
        style: "font-size:12px;padding:4px 8px",
        textContent: hideDone ? `Show checked (${done})` : "Hide checked items",
      });
      toggleHide.addEventListener("click", () => {
        if (hideDone) hiddenCheckedChecklists.delete(cl.id);
        else hiddenCheckedChecklists.add(cl.id);
        renderCardModal();
      });
      headBtns.push(toggleHide);
    }
    const delBtn = el("button", { type: "button", className: "btn-subtle", style: "font-size:12px;padding:4px 8px", textContent: "Delete" });
    delBtn.addEventListener("click", () => {
      confirmPopover({
        anchor: delBtn,
        title: "Delete checklist?",
        message: `Remove "${cl.name}" and all its items?`,
        confirmLabel: "Delete",
        onConfirm: () => mutate(() => api("DELETE", `/api/checklists/${cl.id}`)),
      });
    });
    headBtns.push(delBtn);

    const bar = el("div", { className: "progress" + (pct === 100 && total > 0 ? " complete" : "") }, el("div", { style: `width:${pct}%` }));
    const progressRow = el("div", { className: "progress-row" }, el("span", { className: "progress-pct", textContent: `${pct}%` }), bar);

    const visibleItems = hideDone ? cl.items.filter((it) => !it.done) : cl.items;
    const itemNodes = visibleItems.map((it) => {
      const box = el("input", { type: "checkbox", checked: it.done });
      box.addEventListener("change", () => mutate(() => api("PATCH", `/api/items/${it.id}`, { done: box.checked })));
      const text = el("input", { type: "text", value: it.text });
      text.addEventListener("change", () => {
        const val = text.value.trim();
        val ? mutate(() => api("PATCH", `/api/items/${it.id}`, { text: val })) : (text.value = it.text);
      });
      text.addEventListener("keydown", (e) => { if (e.key === "Enter") text.blur(); });
      const rm = el("button", { type: "button", className: "icon-btn", ariaLabel: "Remove item" }, icon("close", 14));
      rm.addEventListener("click", () => mutate(() => api("DELETE", `/api/items/${it.id}`)));
      return el("div", { className: "cl-item" + (it.done ? " done" : "") }, box, text, rm);
    });

    const addInput = el("input", { type: "text", className: "cl-add-input", placeholder: "Add an item..." });
    addInput.dataset.checklist = cl.id;
    const submitItem = async () => {
      const text = addInput.value.trim();
      if (!text) return;
      await mutate(() => api("POST", `/api/checklists/${cl.id}/items`, { text }));
      document.querySelector(`.cl-add-input[data-checklist="${cl.id}"]`)?.focus();
    };
    addInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); submitItem(); }
    });
    const addBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Add" });
    addBtn.addEventListener("click", submitItem);

    sec.append(el("div", { className: "checklist" },
      el("div", { className: "checklist-head" }, icon("checklist", 16), nameInput, ...headBtns),
      progressRow,
      ...itemNodes,
      el("div", { className: "cl-add-row" }, addInput, addBtn)));
  }
  return sec;
}

function renderCommentsColumn(card) {
  const side = el("div", { className: "modal-side" });
  const head = el("h3", { className: "section-title" },
    icon("comment", 16),
    el("span", { textContent: card.comments.length ? `Comments (${card.comments.length})` : "Comments" }));

  const input = el("textarea", { className: "comment-input", placeholder: "Write a comment... (Markdown supported)" });
  const postBtn = el("button", { type: "button", className: "btn-primary", textContent: "Save", style: "align-self:flex-start" });
  const submit = async () => {
    const body = input.value.trim();
    if (!body) { input.focus(); return; }
    input.value = "";
    await mutate(() => api("POST", `/api/tickets/${card.id}/comments`, { body }));
  };
  postBtn.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); submit(); }
  });
  const composerEl = el("div", { className: "comment-composer" }, input, postBtn);

  const list = el("div", { className: "comment-list" });
  if (!card.comments.length) {
    list.append(el("p", { className: "hint-text", textContent: "No comments yet." }));
  } else {
    for (const c of card.comments) {
      const isEditing = editingCommentId === c.id;
      const editedLabel = c.updated_at && c.updated_at !== c.created_at ? " (edited)" : "";
      const timeSpan = el("span", { textContent: `${fmtRelative(c.created_at)}${editedLabel}`, title: new Date(c.created_at).toLocaleString() });

      const actions = el("div", { className: "comment-actions" });
      if (!isEditing) {
        const editBtn = el("button", { type: "button", className: "btn-ghost", textContent: "Edit" });
        editBtn.addEventListener("click", () => { editingCommentId = c.id; renderCardModal(); });
        const delBtn = el("button", { type: "button", className: "btn-ghost", textContent: "Delete" });
        delBtn.addEventListener("click", () => {
          confirmPopover({
            anchor: delBtn,
            title: "Delete comment?",
            message: "This comment will be permanently removed.",
            confirmLabel: "Delete",
            onConfirm: () => mutate(() => api("DELETE", `/api/comments/${c.id}`)),
          });
        });
        actions.append(editBtn, delBtn);
      }

      const cardEl = el("div", { className: "comment-card" }, el("div", { className: "comment-meta" }, timeSpan, actions));
      if (isEditing) {
        const ta = el("textarea", { className: "comment-input", value: c.body });
        const saveEdit = async () => {
          const val = ta.value.trim();
          if (!val) return;
          editingCommentId = null;
          await mutate(() => api("PATCH", `/api/comments/${c.id}`, { body: val }));
        };
        const saveBtn = el("button", { type: "button", className: "btn-primary", textContent: "Save" });
        saveBtn.addEventListener("click", saveEdit);
        const cancelBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Cancel" });
        cancelBtn.addEventListener("click", () => { editingCommentId = null; renderCardModal(); });
        ta.addEventListener("keydown", (e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); saveEdit(); }
        });
        cardEl.append(ta, el("div", { className: "edit-actions" }, saveBtn, cancelBtn));
        setTimeout(() => ta.focus());
      } else {
        const bodyDiv = el("div", { className: "comment-body" });
        bodyDiv.innerHTML = markdown(c.body);
        cardEl.append(bodyDiv);
      }
      list.append(cardEl);
    }
  }

  side.append(head, composerEl, list);
  return side;
}

function openMoveCardPopover(anchor, card) {
  openPopover({
    anchor,
    title: "Move card",
    width: 280,
    content: (body) => {
      let targetListId = card.list_id;
      let targetPos = null;
      const renderMove = () => {
        body.replaceChildren();
        body.append(el("div", { className: "popover-label", textContent: "Select list" }));
        const listMenu = el("div", { className: "menu-list" });
        for (const l of board.lists) {
          const active = l.id === targetListId;
          const btn = el("button", { type: "button", className: "menu-item" },
            el("span", { textContent: l.name }),
            el("span", { className: "menu-item-meta", textContent: String(l.tickets.length) }),
            active ? icon("check", 14) : null);
          btn.addEventListener("click", () => {
            targetListId = l.id;
            const targetList = board.lists.find((x) => x.id === targetListId);
            targetPos = targetList.id === card.list_id ? Math.max(0, targetList.tickets.findIndex((t) => t.id === card.id)) : targetList.tickets.length;
            renderMove();
          });
          listMenu.append(btn);
        }
        body.append(listMenu);

        const targetList = board.lists.find((x) => x.id === targetListId) || board.lists[0];
        const maxIdx = targetList.id === card.list_id ? Math.max(0, targetList.tickets.length - 1) : targetList.tickets.length;
        if (targetPos === null || targetPos > maxIdx) targetPos = maxIdx;

        body.append(el("div", { className: "popover-label", textContent: "Position" }));
        const posRow = el("div", { className: "preset-row" });
        const topBtn = el("button", { type: "button", className: "preset-btn btn-subtle" + (targetPos === 0 ? " active" : ""), textContent: "Top" });
        topBtn.addEventListener("click", () => { targetPos = 0; renderMove(); });
        const botBtn = el("button", { type: "button", className: "preset-btn btn-subtle" + (targetPos === maxIdx ? " active" : ""), textContent: "Bottom" });
        botBtn.addEventListener("click", () => { targetPos = maxIdx; renderMove(); });
        const posNum = el("input", {
          type: "number",
          min: "1",
          max: String(maxIdx + 1),
          value: String(targetPos + 1),
          className: "popover-input",
          style: "width:74px;padding:4px 8px",
        });
        posNum.addEventListener("change", () => {
          const n = Number(posNum.value);
          if (!Number.isNaN(n)) targetPos = Math.max(0, Math.min(maxIdx, n - 1));
          renderMove();
        });
        posRow.append(topBtn, botBtn, posNum);
        body.append(posRow);

        const moveBtn = el("button", { type: "button", className: "btn-primary", textContent: "Move" });
        moveBtn.addEventListener("click", () => {
          closePopover();
          mutate(() => api("PATCH", `/api/tickets/${card.id}`, { list_id: targetListId, position: targetPos }));
        });
        body.append(moveBtn);
      };
      renderMove();
    },
  });
}

function openLabelsPopover(anchor, card) {
  openPopover({
    anchor,
    title: "Labels",
    width: 304,
    content: (body) => {
      let query = "";
      let editingLabel = null;
      let creating = false;

      const renderList = () => {
        body.replaceChildren();
        const search = el("input", { type: "text", className: "popover-input", placeholder: "Search labels...", value: query });
        search.addEventListener("input", () => { query = search.value.trim().toLowerCase(); renderRows(); });
        const rows = el("div", { className: "menu-list" });
        const renderRows = () => {
          rows.replaceChildren();
          const currentCard = findCardAny(card.id)?.card || card;
          const filtered = board.labels.filter((l) => !query || l.name.toLowerCase().includes(query));
          for (const l of filtered) {
            const checked = currentCard.label_ids.includes(l.id);
            const box = el("input", { type: "checkbox", className: "label-pick-check", checked });
            const chip = el("button", { type: "button", className: "label-pick-color", style: `background:${l.color}`, textContent: l.name || " " });
            const toggle = async () => {
              const nowChecked = !currentCard.label_ids.includes(l.id);
              if (nowChecked) await mutate(() => api("PUT", `/api/tickets/${card.id}/labels/${l.id}`));
              else await mutate(() => api("DELETE", `/api/tickets/${card.id}/labels/${l.id}`));
              renderRows();
            };
            box.addEventListener("change", toggle);
            chip.addEventListener("click", toggle);
            const editBtn = el("button", { type: "button", className: "icon-btn", title: "Edit label", ariaLabel: "Edit label" }, icon("edit", 14));
            editBtn.addEventListener("click", () => { editingLabel = l; creating = false; renderEditor(); });
            rows.append(el("div", { className: "label-pick-row" }, box, chip, editBtn));
          }
        };
        renderRows();
        const createBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Create a new label" });
        createBtn.addEventListener("click", () => { creating = true; editingLabel = null; renderEditor(); });
        body.append(search, rows, createBtn);
      };

      const renderEditor = () => {
        body.replaceChildren();
        let name = editingLabel ? editingLabel.name : "";
        let color = editingLabel ? editingLabel.color : LABEL_COLORS[0];
        const preview = el("div", { className: "label-pick-color", style: `background:${color}`, textContent: name || "Preview" });
        const nameInput = el("input", { type: "text", className: "popover-input", placeholder: "Label title...", value: name });
        nameInput.addEventListener("input", () => { name = nameInput.value; preview.textContent = name || "Preview"; });
        const swatches = el("div", { className: "swatch-grid" });
        for (const c of LABEL_COLORS) {
          const sw = el("button", { type: "button", className: "swatch" + (c === color ? " active" : ""), style: `background:${c}` });
          sw.addEventListener("click", () => {
            color = c;
            preview.style.background = color;
            swatches.querySelectorAll(".swatch").forEach((x) => x.classList.remove("active"));
            sw.classList.add("active");
          });
          swatches.append(sw);
        }
        const saveBtn = el("button", { type: "button", className: "btn-primary", textContent: creating ? "Create" : "Save" });
        saveBtn.addEventListener("click", async () => {
          if (creating) {
            const created = await api("POST", `/api/boards/${board.id}/labels`, { name: name.trim(), color });
            await mutate(() => api("PUT", `/api/tickets/${card.id}/labels/${created.id}`));
          } else {
            await mutate(() => api("PATCH", `/api/labels/${editingLabel.id}`, { name: name.trim(), color }));
          }
          renderList();
        });
        const backBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Back" });
        backBtn.addEventListener("click", renderList);
        const actions = el("div", { className: "popover-actions" }, saveBtn, backBtn);
        if (!creating && editingLabel) {
          const delBtn = el("button", { type: "button", className: "btn-danger", style: "margin-left:auto", textContent: "Delete" });
          delBtn.addEventListener("click", async () => {
            await mutate(() => api("DELETE", `/api/labels/${editingLabel.id}`));
            renderList();
          });
          actions.append(delBtn);
        }
        body.append(preview, el("div", { className: "popover-label", textContent: "Title" }), nameInput,
          el("div", { className: "popover-label", textContent: "Color" }), swatches, actions);
        setTimeout(() => nameInput.focus());
      };

      renderList();
    },
  });
}

function openDatesPopover(anchor, card) {
  openPopover({
    anchor,
    title: "Dates",
    width: 296,
    content: (body) => {
      const cur = card.due_date ? parseDueDate(card.due_date) : null;
      const toDateStr = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const initDate = card.due_date ? card.due_date.slice(0, 10) : toDateStr(new Date(Date.now() + 86400000));
      const initTime = card.due_date && card.due_date.includes("T") && cur
        ? `${String(cur.getHours()).padStart(2, "0")}:${String(cur.getMinutes()).padStart(2, "0")}`
        : "";

      const dateInput = el("input", { type: "date", className: "popover-input", value: initDate });
      const timeInput = el("input", { type: "time", className: "popover-input", value: initTime });

      const presets = el("div", { className: "preset-row" });
      for (const [label, days] of [["Today", 0], ["Tomorrow", 1], ["+3 days", 3], ["+1 week", 7]]) {
        const b = el("button", { type: "button", className: "preset-btn btn-subtle", textContent: label });
        b.addEventListener("click", () => {
          dateInput.value = toDateStr(new Date(Date.now() + days * 86400000));
        });
        presets.append(b);
      }

      const saveBtn = el("button", { type: "button", className: "btn-primary", textContent: "Save" });
      saveBtn.addEventListener("click", () => {
        if (!dateInput.value) return;
        let due = dateInput.value;
        if (timeInput.value) {
          const [y, m, d] = dateInput.value.split("-").map(Number);
          const [hh, mm] = timeInput.value.split(":").map(Number);
          due = new Date(y, m - 1, d, hh, mm).toISOString();
        }
        closePopover();
        mutate(() => api("PATCH", `/api/tickets/${card.id}`, { due_date: due }));
      });
      const removeBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Remove" });
      removeBtn.addEventListener("click", () => {
        closePopover();
        mutate(() => api("PATCH", `/api/tickets/${card.id}`, { due_date: null, completed: false }));
      });

      body.append(
        el("div", { className: "popover-label", textContent: "Due date" }), dateInput,
        el("div", { className: "popover-label", textContent: "Time (optional)" }), timeInput,
        presets,
        el("div", { className: "popover-actions" }, saveBtn, card.due_date ? removeBtn : null));
    },
  });
}

function openChecklistPopover(anchor, card) {
  openPopover({
    anchor,
    title: "Add checklist",
    width: 280,
    content: (body) => {
      const input = el("input", { type: "text", className: "popover-input", value: "Checklist" });
      const addBtn = el("button", { type: "button", className: "btn-primary", textContent: "Add" });
      const submit = () => {
        const name = input.value.trim();
        if (!name) { input.focus(); return; }
        closePopover();
        mutate(() => api("POST", `/api/tickets/${card.id}/checklists`, { name }));
      };
      addBtn.addEventListener("click", submit);
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
      body.append(el("div", { className: "popover-label", textContent: "Title" }), input, addBtn);
      setTimeout(() => { input.focus(); input.select(); });
    },
  });
}

function openCoverPopover(anchor, card) {
  openPopover({
    anchor,
    title: "Cover",
    width: 300,
    content: (body) => {
      const colors = el("div", { className: "swatch-grid" });
      for (const c of LABEL_COLORS) {
        const sw = el("button", { type: "button", className: "swatch" + (card.cover_color === c ? " active" : ""), style: `background:${c}` });
        sw.addEventListener("click", () => {
          closePopover();
          mutate(() => api("PATCH", `/api/tickets/${card.id}`, { cover_color: c }));
        });
        colors.append(sw);
      }
      body.append(el("div", { className: "popover-label", textContent: "Colors" }), colors);

      const imgs = card.attachments.filter(isImage);
      if (imgs.length) {
        body.append(el("div", { className: "popover-label", textContent: "Attachments" }));
        const grid = el("div", { className: "cover-att-grid" });
        for (const a of imgs) {
          const opt = el("button", {
            type: "button",
            className: "cover-att-opt" + (card.cover_attachment_id === a.id ? " active" : ""),
            style: `background-image:url("${fileUrl(a)}")`,
            title: a.filename,
          });
          opt.addEventListener("click", () => {
            closePopover();
            mutate(() => api("PATCH", `/api/tickets/${card.id}`, { cover_attachment_id: a.id }));
          });
          grid.append(opt);
        }
        body.append(grid);
      }

      if (card.cover_attachment_id || card.cover_color) {
        const rmBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Remove cover" });
        rmBtn.addEventListener("click", () => {
          closePopover();
          mutate(() => api("PATCH", `/api/tickets/${card.id}`, { cover_attachment_id: null, cover_color: null }));
        });
        body.append(rmBtn);
      }
    },
  });
}

function openCardMenuPopover(anchor, card, archived) {
  openPopover({
    anchor,
    title: "Card actions",
    width: 248,
    content: (body) => {
      const menu = el("div", { className: "menu-list" });
      const moveBtn = el("button", { type: "button", className: "menu-item" }, icon("arrowRight", 15), el("span", { textContent: "Move card" }));
      moveBtn.addEventListener("click", () => openMoveCardPopover(anchor, card));
      const copyBtn = el("button", { type: "button", className: "menu-item" }, icon("link", 15), el("span", { textContent: "Copy link" }));
      copyBtn.addEventListener("click", async () => {
        closePopover();
        try { await navigator.clipboard.writeText(`${location.origin}/c/${encodeURIComponent(card.id)}`); } catch {}
        toast("Card link copied");
      });
      const archBtn = el("button", { type: "button", className: "menu-item" },
        icon(archived ? "restore" : "archive", 15),
        el("span", { textContent: archived ? "Restore to board" : "Archive card" }));
      archBtn.addEventListener("click", async () => {
        closePopover();
        if (!archived) {
          closeCardModal();
          await mutate(() => api("PATCH", `/api/tickets/${card.id}`, { archived: true }));
          toast(`Archived "${card.title}"`, {
            undo: () => mutate(() => api("PATCH", `/api/tickets/${card.id}`, { archived: false })),
          });
        } else {
          await mutate(() => api("PATCH", `/api/tickets/${card.id}`, { archived: false }));
        }
      });
      const delBtn = el("button", { type: "button", className: "menu-item danger" }, icon("trash", 15), el("span", { textContent: "Delete permanently" }));
      delBtn.addEventListener("click", () => {
        confirmPopover({
          anchor,
          title: "Delete card?",
          message: `Permanently delete "${card.title}" and its ${card.attachments.length} attachments?`,
          confirmLabel: "Delete card",
          onConfirm: async () => {
            closeCardModal();
            await mutate(() => api("DELETE", `/api/tickets/${card.id}`));
          },
        });
      });
      menu.append(moveBtn, copyBtn, el("div", { className: "menu-divider" }), archBtn, delBtn);
      body.append(menu);
    },
  });
}

async function uploadFiles(ticketId, files) {
  if (!files.length) return;
  await mutate(async () => {
    for (const file of files) {
      const name = file.name || `pasted-${Date.now()}.${(file.type.split("/")[1] || "bin")}`;
      await api("POST", `/api/tickets/${ticketId}/attachments?filename=${encodeURIComponent(name)}`, file);
    }
  });
}

function openViewer(card, attId) {
  const items = card.attachments.filter(isImage);
  if (!items.length) return;
  const index = Math.max(0, items.findIndex((a) => a.id === attId));
  viewerState = { items, index };
  renderViewer();
}

function renderViewer() {
  const backdrop = $("#viewer-backdrop");
  if (!viewerState) { backdrop.hidden = true; backdrop.replaceChildren(); return; }
  const { items, index } = viewerState;
  const current = items[index];

  const closeBtn = el("button", { type: "button", className: "bb-btn icon-only", ariaLabel: "Close viewer" }, icon("close", 18));
  closeBtn.addEventListener("click", () => { viewerState = null; renderViewer(); });
  const bar = el("div", { className: "viewer-bar" },
    el("span", { className: "viewer-title", textContent: `${current.filename} (${index + 1}/${items.length})` }),
    closeBtn);

  const img = el("img", { className: "viewer-img", src: fileUrl(current), alt: current.filename });
  const nodes = [bar, img];
  if (items.length > 1) {
    const prev = el("button", { type: "button", className: "viewer-nav prev", ariaLabel: "Previous image" }, icon("chevronLeft", 22));
    prev.addEventListener("click", (e) => {
      e.stopPropagation();
      viewerState.index = (viewerState.index - 1 + items.length) % items.length;
      renderViewer();
    });
    const next = el("button", { type: "button", className: "viewer-nav next", ariaLabel: "Next image" }, icon("chevronRight", 22));
    next.addEventListener("click", (e) => {
      e.stopPropagation();
      viewerState.index = (viewerState.index + 1) % items.length;
      renderViewer();
    });
    nodes.push(prev, next);
  }
  backdrop.replaceChildren(...nodes);
  backdrop.hidden = false;
}

function setupStaticIconsAndEvents() {
  $("#brand-icon").append(icon("logo", 18));
  $("#boards-btn-icon").append(icon("chevronDown", 14));
  $("#search-icon").append(icon("search", 15));
  $("#search-clear").append(icon("close", 14));
  $("#filter-btn-icon").append(icon("filter", 14));
  $("#create-btn-icon").append(icon("plus", 15));
  $("#theme-btn-icon").append(icon("palette", 15));
  $("#archive-btn-icon").append(icon("archive", 15));
  $("#board-menu-btn").append(icon("more", 16));

  $("#brand-link").addEventListener("click", (e) => {
    e.preventDefault();
    closePopover();
    if (openCardId) closeCardModal();
    archiveOpen = false;
    renderArchiveDrawer();
  });

  $("#boards-btn").addEventListener("click", () => openBoardsPopover($("#boards-btn")));
  $("#create-btn").addEventListener("click", () => openCreatePopover($("#create-btn")));
  $("#filter-btn").addEventListener("click", () => openFilterPopover($("#filter-btn")));
  $("#theme-btn").addEventListener("click", () => openThemePopover($("#theme-btn")));
  $("#archive-btn").addEventListener("click", () => { archiveOpen = !archiveOpen; renderArchiveDrawer(); });
  $("#board-menu-btn").addEventListener("click", () => openBoardMenuPopover($("#board-menu-btn")));

  $("#search").addEventListener("input", (e) => {
    filterState.query = e.target.value.trim();
    render();
  });
  $("#search-clear").addEventListener("click", () => {
    $("#search").value = "";
    filterState.query = "";
    render();
    $("#search").focus();
  });

  $("#board-name").addEventListener("blur", async (e) => {
    if (!board) return;
    const name = e.target.textContent.trim();
    if (!name || name === board.name) { e.target.textContent = board.name; return; }
    await mutate(() => api("PATCH", `/api/boards/${board.id}`, { name }));
  });
  $("#board-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); e.target.blur(); }
  });

  $("#card-modal-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "card-modal-backdrop" && !isPopoverOpen()) closeCardModal();
  });
  $("#viewer-backdrop").addEventListener("click", (e) => {
    if (e.target.id === "viewer-backdrop") { viewerState = null; renderViewer(); }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (isPopoverOpen()) return;
      if (viewerState) { viewerState = null; renderViewer(); return; }
      if (openCardId) { closeCardModal(); return; }
      if (archiveOpen) { archiveOpen = false; renderArchiveDrawer(); return; }
    }
    if (viewerState && e.key === "ArrowLeft" && viewerState.items.length > 1) {
      viewerState.index = (viewerState.index - 1 + viewerState.items.length) % viewerState.items.length;
      renderViewer();
      return;
    }
    if (viewerState && e.key === "ArrowRight" && viewerState.items.length > 1) {
      viewerState.index = (viewerState.index + 1) % viewerState.items.length;
      renderViewer();
      return;
    }
    if (e.key === "/" && !openCardId && !isPopoverOpen()) {
      const tag = document.activeElement?.tagName;
      if (tag !== "INPUT" && tag !== "TEXTAREA" && !document.activeElement?.isContentEditable) {
        e.preventDefault();
        $("#search").focus();
      }
    }
  });

  window.addEventListener("popstate", () => syncRoute(true));
}

async function syncRoute(fromPopstate = false) {
  const route = parseRoute();
  if (route.cardId) {
    if (board && findCardAny(route.cardId)) {
      openCardModal(route.cardId, { skipRoute: true });
      return;
    }
    try {
      const t = await api("GET", `/api/tickets/${encodeURIComponent(route.cardId)}`);
      await loadBoards(t.board_id, { skipRoute: true });
      openCardModal(t.id, { skipRoute: true });
      return;
    } catch {
      await loadBoards(null, { replaceRoute: true });
      return;
    }
  }
  if (openCardId) closeCardModal({ skipRoute: true });
  if (route.boardId) {
    if (!board || board.id !== route.boardId) await loadBoards(route.boardId, { skipRoute: fromPopstate });
  } else {
    await loadBoards(null, { replaceRoute: !fromPopstate });
  }
}

setupStaticIconsAndEvents();
syncRoute(false);
