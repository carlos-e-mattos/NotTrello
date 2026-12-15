import { icon } from "./icons.js";
import { fmtDate, dueState, parseDueDate } from "./markdown.js";

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c != null) node.append(c);
  return node;
}

function checklistStats(card) {
  let total = 0, done = 0;
  for (const cl of card.checklists) for (const it of cl.items) { total++; if (it.done) done++; }
  return { total, done };
}

export function renderTableView({ board, filterFn, labelById, sortState, onSort, onOpenCard, onToggleComplete }) {
  const rows = [];
  board.lists.forEach((list, listIdx) => {
    list.tickets.filter(filterFn).forEach((card, cardIdx) => {
      rows.push({ card, list, listIdx, cardIdx });
    });
  });

  const dir = sortState.dir === "desc" ? -1 : 1;
  rows.sort((a, b) => {
    if (sortState.col === "title") return dir * a.card.title.localeCompare(b.card.title, undefined, { sensitivity: "base" });
    if (sortState.col === "due") {
      const ad = a.card.due_date || "";
      const bd = b.card.due_date || "";
      if (ad && bd) return dir * ad.localeCompare(bd);
      if (ad) return -1;
      if (bd) return 1;
      return a.listIdx - b.listIdx || a.cardIdx - b.cardIdx;
    }
    if (sortState.col === "progress") {
      const ap = checklistStats(a.card);
      const bp = checklistStats(b.card);
      const ar = ap.total ? ap.done / ap.total : -1;
      const br = bp.total ? bp.done / bp.total : -1;
      return dir * (ar - br);
    }
    if (sortState.col === "activity") {
      const ac = a.card.comments.length + a.card.attachments.length;
      const bc = b.card.comments.length + b.card.attachments.length;
      return dir * (ac - bc);
    }
    return dir * (a.listIdx - b.listIdx || a.cardIdx - b.cardIdx);
  });

  const cols = [
    ["title", "Card"],
    ["list", "List"],
    [null, "Labels"],
    ["due", "Due date"],
    ["progress", "Checklists"],
    ["activity", "Activity"],
  ];

  const thead = el("thead", {}, el("tr", {}, ...cols.map(([key, label]) => {
    if (!key) return el("th", { textContent: label });
    const active = sortState.col === key;
    const btn = el("button", { type: "button", className: "tv-sort-btn" + (active ? " active" : "") },
      el("span", { textContent: label }),
      active ? el("span", { className: "tv-sort-dir", textContent: sortState.dir === "desc" ? "v" : "^" }) : null);
    btn.addEventListener("click", () => onSort(key));
    return el("th", {}, btn);
  })));

  const tbody = el("tbody");
  if (!rows.length) {
    tbody.append(el("tr", {}, el("td", { colSpan: 6, className: "tv-empty", textContent: "No cards match the current filter." })));
  } else {
    for (const { card, list } of rows) {
      const doneBtn = el("button", {
        type: "button",
        className: "tv-complete-btn" + (card.completed ? " completed" : ""),
        title: card.completed ? "Mark incomplete" : "Mark complete",
        ariaLabel: card.completed ? "Mark incomplete" : "Mark complete",
      }, icon(card.completed ? "checkCircle" : "circle", 16));
      doneBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        onToggleComplete(card);
      });

      const titleCell = el("td", {}, el("div", { className: "tv-card-cell" },
        doneBtn,
        el("span", { className: "tv-card-title", textContent: card.title }),
        card.is_template ? el("span", { className: "tv-pill-template", textContent: "Template" }) : null));

      const listCell = el("td", {}, el("span", { className: "tv-list-pill", textContent: list.name }));

      const lblWrap = el("div", { className: "tv-labels" });
      for (const lid of card.label_ids) {
        const l = labelById(lid);
        if (!l) continue;
        lblWrap.append(el("span", { className: "tv-label-chip", style: `background:${l.color}`, textContent: l.name || " " }));
      }
      const labelsCell = el("td", {}, lblWrap);

      let dueEl = el("span", { className: "tv-muted", textContent: "None" });
      if (card.due_date) {
        const st = dueState(card.due_date, card.completed);
        dueEl = el("span", { className: `badge due-${st}` }, icon("calendar", 12), el("span", { textContent: fmtDate(card.due_date) }));
      }
      const dueCell = el("td", {}, dueEl);

      const { total, done } = checklistStats(card);
      const progCell = el("td", {}, total
        ? el("span", { className: "badge" + (done === total ? " done" : " plain") }, icon("checklist", 13), el("span", { textContent: `${done}/${total}` }))
        : el("span", { className: "tv-muted", textContent: "0" }));

      const actWrap = el("div", { className: "tv-activity-cell" });
      if (card.comments.length) actWrap.append(el("span", { className: "badge plain" }, icon("comment", 13), el("span", { textContent: String(card.comments.length) })));
      if (card.attachments.length) actWrap.append(el("span", { className: "badge plain" }, icon("attachment", 13), el("span", { textContent: String(card.attachments.length) })));
      if (!actWrap.childElementCount) actWrap.append(el("span", { className: "tv-muted", textContent: "0" }));

      const tr = el("tr", { className: "tv-row" + (card.completed ? " completed" : "") },
        titleCell, listCell, labelsCell, dueCell, progCell, el("td", {}, actWrap));
      tr.addEventListener("click", () => onOpenCard(card.id));
      tbody.append(tr);
    }
  }

  return el("div", { className: "table-view" }, el("table", { className: "tv-table" }, thead, tbody));
}

function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function renderCalendarView({ board, filterFn, labelById, monthDate, onChangeMonth, onOpenCard }) {
  const year = monthDate.getFullYear();
  const month = monthDate.getMonth();
  const first = new Date(year, month, 1);
  const startOffset = first.getDay();
  const gridStart = new Date(year, month, 1 - startOffset);
  const todayStr = dayKey(new Date());

  const byDay = new Map();
  const unscheduled = [];
  for (const list of board.lists) {
    for (const card of list.tickets.filter(filterFn)) {
      if (!card.due_date) {
        unscheduled.push({ card, list });
        continue;
      }
      const dt = parseDueDate(card.due_date);
      if (!dt) continue;
      const k = dayKey(dt);
      if (!byDay.has(k)) byDay.set(k, []);
      byDay.get(k).push({ card, list });
    }
  }

  const prevBtn = el("button", { type: "button", className: "btn-subtle", ariaLabel: "Previous month" }, icon("chevronLeft", 15));
  prevBtn.addEventListener("click", () => onChangeMonth(new Date(year, month - 1, 1)));
  const todayBtn = el("button", { type: "button", className: "btn-subtle", textContent: "Today" });
  todayBtn.addEventListener("click", () => onChangeMonth(new Date()));
  const nextBtn = el("button", { type: "button", className: "btn-subtle", ariaLabel: "Next month" }, icon("chevronRight", 15));
  nextBtn.addEventListener("click", () => onChangeMonth(new Date(year, month + 1, 1)));

  const monthLabel = first.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const header = el("div", { className: "cal-head" },
    el("div", { className: "cal-nav" }, prevBtn, todayBtn, nextBtn),
    el("h2", { className: "cal-title", textContent: monthLabel }),
    el("span", { className: "cal-summary", textContent: `${unscheduled.length} unscheduled` }));

  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const grid = el("div", { className: "cal-grid" },
    ...weekdays.map((w) => el("div", { className: "cal-weekday", textContent: w })));

  for (let i = 0; i < 42; i++) {
    const d = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
    const k = dayKey(d);
    const inMonth = d.getMonth() === month;
    const isToday = k === todayStr;
    const items = byDay.get(k) || [];
    const cell = el("div", { className: "cal-cell" + (inMonth ? "" : " muted") + (isToday ? " today" : "") },
      el("div", { className: "cal-day-num", textContent: String(d.getDate()) }));

    const listEl = el("div", { className: "cal-cards" });
    for (const { card, list } of items) {
      const st = dueState(card.due_date, card.completed);
      const firstLbl = card.label_ids.map(labelById).find(Boolean);
      const pill = el("button", {
        type: "button",
        className: `cal-card due-${st}` + (card.completed ? " completed" : ""),
        title: `${card.title} (${list.name})`,
        style: firstLbl ? `border-left:3px solid ${firstLbl.color}` : "",
      }, el("span", { className: "cal-card-title", textContent: card.title }));
      pill.addEventListener("click", () => onOpenCard(card.id));
      listEl.append(pill);
    }
    cell.append(listEl);
    grid.append(cell);
  }

  const wrap = el("div", { className: "calendar-view" }, header, grid);
  if (unscheduled.length) {
    const strip = el("div", { className: "cal-unscheduled" },
      el("div", { className: "cal-unscheduled-head", textContent: `Unscheduled cards (${unscheduled.length})` }),
      el("div", { className: "cal-unscheduled-list" }, ...unscheduled.slice(0, 24).map(({ card, list }) => {
        const b = el("button", { type: "button", className: "cal-unscheduled-pill" },
          el("span", { textContent: card.title }),
          el("span", { className: "cal-unscheduled-listname", textContent: list.name }));
        b.addEventListener("click", () => onOpenCard(card.id));
        return b;
      })));
    wrap.append(strip);
  }
  return wrap;
}
