import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = process.env.NOTTRELLO_DATA || path.join(root, "data");
export const ATTACHMENTS_DIR = path.join(DATA_DIR, "attachments");

export const BOARD_THEMES = ["purple", "ocean", "emerald", "sunset", "slate", "charcoal"];
export const AUTOMATION_TRIGGERS = ["card_moved_to_list", "card_created_in_list", "card_completed"];
export const AUTOMATION_ACTIONS = ["mark_complete", "mark_incomplete", "add_label", "add_checklist", "add_comment", "move_to_list", "set_due_days"];
export const DEFAULT_LABELS = [
  { name: "", color: "#216e4e" },
  { name: "", color: "#7f5f01" },
  { name: "", color: "#a54800" },
  { name: "", color: "#ae2e24" },
  { name: "", color: "#5e4db2" },
  { name: "", color: "#0055cc" },
];

export const newId = () => randomUUID();

const txDepth = new WeakMap();
export function tx(db, fn) {
  const depth = txDepth.get(db) || 0;
  const sp = `sp_${depth}`;
  txDepth.set(db, depth + 1);
  db.exec(depth === 0 ? "BEGIN" : `SAVEPOINT ${sp}`);
  try {
    const result = fn();
    db.exec(depth === 0 ? "COMMIT" : `RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (err) {
    db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO SAVEPOINT ${sp}`);
    throw err;
  } finally {
    if (depth === 0) txDepth.delete(db);
    else txDepth.set(db, depth);
  }
}

function seedBoardLabels(db, boardId) {
  const ins = db.prepare("INSERT INTO labels (id, board_id, name, color, position) VALUES (?, ?, ?, ?, ?)");
  DEFAULT_LABELS.forEach((l, i) => ins.run(newId(), boardId, l.name, l.color, i));
}

function migrate(db) {
  const cols = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
  const addCol = (table, col, def) => {
    if (!cols(table).has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  addCol("boards", "theme", "TEXT NOT NULL DEFAULT 'purple'");
  addCol("lists", "archived", "INTEGER NOT NULL DEFAULT 0");
  addCol("lists", "collapsed", "INTEGER NOT NULL DEFAULT 0");
  addCol("tickets", "archived", "INTEGER NOT NULL DEFAULT 0");
  addCol("tickets", "completed", "INTEGER NOT NULL DEFAULT 0");
  addCol("tickets", "due_date", "TEXT");
  addCol("tickets", "cover_attachment_id", "TEXT");
  addCol("tickets", "cover_color", "TEXT");
  addCol("tickets", "is_template", "INTEGER NOT NULL DEFAULT 0");

  const labelCount = db.prepare("SELECT COUNT(*) AS c FROM labels").get().c;
  if (labelCount === 0) {
    const boards = db.prepare("SELECT id FROM boards").all();
    if (boards.length) {
      tx(db, () => {
        for (const b of boards) seedBoardLabels(db, b.id);
      });
    }
  }
}

export function openDb(file = path.join(DATA_DIR, "nottrello.db")) {
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(readFileSync(path.join(root, "db", "schema.sql"), "utf8"));
  migrate(db);
  return db;
}

export function repo(db) {
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const get = (sql, ...a) => db.prepare(sql).get(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  const now = () => new Date().toISOString();

  function reorder(table, parentCol, parentId, movedId, toIndex) {
    const active = table === "lists" || table === "tickets" ? " AND archived = 0" : "";
    const ids = all(`SELECT id FROM ${table} WHERE ${parentCol} = ? AND id != ?${active} ORDER BY position`, parentId, movedId).map((r) => r.id);
    const idx = Math.max(0, Math.min(toIndex ?? ids.length, ids.length));
    ids.splice(idx, 0, movedId);
    const stmt = db.prepare(`UPDATE ${table} SET position = ? WHERE id = ?`);
    ids.forEach((id, i) => stmt.run(i, id));
  }
  const nextPos = (table, parentCol, parentId) => {
    const active = table === "lists" || table === "tickets" ? " AND archived = 0" : "";
    return get(`SELECT COALESCE(MAX(position) + 1, 0) AS p FROM ${table} WHERE ${parentCol} = ?${active}`, parentId).p;
  };

  function logActivity(ticketId, kind, message) {
    run("INSERT INTO activities (id, ticket_id, kind, message, created_at) VALUES (?, ?, ?, ?, ?)",
      newId(), ticketId, kind, message, now());
  }

  function runAutomations(boardId, triggerType, triggerValue, ticketId, depth = 0) {
    if (depth >= 2) return;
    const rules = all(
      "SELECT * FROM automations WHERE board_id = ? AND enabled = 1 AND trigger_type = ? ORDER BY created_at",
      boardId, triggerType);
    for (const rule of rules) {
      if (rule.trigger_value && rule.trigger_value !== String(triggerValue || "")) continue;
      const cur = get("SELECT id, list_id, completed FROM tickets WHERE id = ? AND is_template = 0", ticketId);
      if (!cur) continue;
      if (rule.action_type === "mark_complete") {
        if (!cur.completed) run("UPDATE tickets SET completed = 1, updated_at = ? WHERE id = ?", now(), ticketId);
      } else if (rule.action_type === "mark_incomplete") {
        if (cur.completed) run("UPDATE tickets SET completed = 0, updated_at = ? WHERE id = ?", now(), ticketId);
      } else if (rule.action_type === "add_label") {
        const lbl = get("SELECT id FROM labels WHERE id = ? AND board_id = ?", rule.action_value, boardId);
        if (lbl) run("INSERT OR IGNORE INTO ticket_labels (ticket_id, label_id) VALUES (?, ?)", ticketId, lbl.id);
      } else if (rule.action_type === "add_checklist") {
        const parts = String(rule.action_value || "").split("|").map((s) => s.trim()).filter(Boolean);
        const clName = parts[0] || "Checklist";
        const exists = get("SELECT id FROM checklists WHERE ticket_id = ? AND name = ?", ticketId, clName);
        if (!exists) {
          const clId = newId();
          run("INSERT INTO checklists (id, ticket_id, name, position) VALUES (?, ?, ?, ?)",
            clId, ticketId, clName, nextPos("checklists", "ticket_id", ticketId));
          parts.slice(1).forEach((itemText, idx) => {
            run("INSERT INTO checklist_items (id, checklist_id, text, position) VALUES (?, ?, ?, ?)",
              newId(), clId, itemText, idx);
          });
        }
      } else if (rule.action_type === "add_comment") {
        const body = String(rule.action_value || "").trim();
        if (body) {
          const ts = now();
          run("INSERT INTO comments (id, ticket_id, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            newId(), ticketId, body, ts, ts);
        }
      } else if (rule.action_type === "move_to_list") {
        const dest = get("SELECT id FROM lists WHERE id = ? AND board_id = ? AND archived = 0", rule.action_value, boardId);
        if (dest && dest.id !== cur.list_id) {
          const oldListId = cur.list_id;
          run("UPDATE tickets SET list_id = ?, position = ?, updated_at = ? WHERE id = ?",
            dest.id, nextPos("tickets", "list_id", dest.id), now(), ticketId);
          const rest = all("SELECT id FROM tickets WHERE list_id = ? AND archived = 0 ORDER BY position", oldListId);
          const stmt = db.prepare("UPDATE tickets SET position = ? WHERE id = ?");
          rest.forEach((r, i) => stmt.run(i, r.id));
          runAutomations(boardId, "card_moved_to_list", dest.id, ticketId, depth + 1);
        }
      } else if (rule.action_type === "set_due_days") {
        const days = Math.max(0, Math.min(365, parseInt(rule.action_value || "1", 10) || 0));
        const d = new Date(Date.now() + days * 86400000);
        const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        run("UPDATE tickets SET due_date = ?, updated_at = ? WHERE id = ?", iso, now(), ticketId);
      }
      logActivity(ticketId, "automation", `Automation "${rule.name}" ran`);
    }
  }

  return {
    listBoards: () =>
      all(`SELECT b.id, b.name, b.theme, b.created_at, b.updated_at,
             (SELECT COUNT(*) FROM tickets t JOIN lists l ON l.id = t.list_id
              WHERE l.board_id = b.id AND l.archived = 0 AND t.archived = 0) AS ticket_count
           FROM boards b ORDER BY b.created_at`),

    getBoard(id) {
      const board = get("SELECT id, name, theme, created_at, updated_at FROM boards WHERE id = ?", id);
      if (!board) return null;
      const lists = all("SELECT id, name, position, collapsed FROM lists WHERE board_id = ? AND archived = 0 ORDER BY position", id);
      const archivedLists = all(
        `SELECT l.id, l.name,
           (SELECT COUNT(*) FROM tickets t WHERE t.list_id = l.id) AS ticket_count
         FROM lists l WHERE l.board_id = ? AND l.archived = 1 ORDER BY l.created_at DESC`, id);
      const labels = all("SELECT id, board_id, name, color, position FROM labels WHERE board_id = ? ORDER BY position", id);
      const automations = all("SELECT id, board_id, name, enabled, trigger_type, trigger_value, action_type, action_value, created_at FROM automations WHERE board_id = ? ORDER BY created_at", id)
        .map((a) => ({ ...a, enabled: !!a.enabled }));
      const tickets = all(
        `SELECT t.id, t.list_id, l.name AS list_name, t.title, t.description, t.position,
                t.archived, t.completed, t.due_date, t.cover_attachment_id, t.cover_color, t.is_template,
                t.created_at, t.updated_at
         FROM tickets t JOIN lists l ON l.id = t.list_id
         WHERE l.board_id = ? AND (l.archived = 0 OR t.archived = 1)
         ORDER BY t.position`, id);
      const checklists = all(
        `SELECT c.id, c.ticket_id, c.name FROM checklists c JOIN tickets t ON t.id = c.ticket_id
         JOIN lists l ON l.id = t.list_id WHERE l.board_id = ? ORDER BY c.position`, id);
      const items = all(
        `SELECT i.id, i.checklist_id, i.text, i.done FROM checklist_items i JOIN checklists c ON c.id = i.checklist_id
         JOIN tickets t ON t.id = c.ticket_id JOIN lists l ON l.id = t.list_id WHERE l.board_id = ? ORDER BY i.position`, id);
      const attachments = all(
        `SELECT a.id, a.ticket_id, a.filename, a.mime_type, a.bytes, a.created_at FROM attachments a
         JOIN tickets t ON t.id = a.ticket_id JOIN lists l ON l.id = t.list_id WHERE l.board_id = ? ORDER BY a.created_at`, id);
      const comments = all(
        `SELECT cm.id, cm.ticket_id, cm.body, cm.created_at, cm.updated_at FROM comments cm
         JOIN tickets t ON t.id = cm.ticket_id JOIN lists l ON l.id = t.list_id WHERE l.board_id = ? ORDER BY cm.created_at DESC`, id);
      const activities = all(
        `SELECT act.id, act.ticket_id, act.kind, act.message, act.created_at FROM activities act
         JOIN tickets t ON t.id = act.ticket_id JOIN lists l ON l.id = t.list_id WHERE l.board_id = ? ORDER BY act.created_at DESC`, id);
      const tLabels = all(
        `SELECT tl.ticket_id, tl.label_id FROM ticket_labels tl
         JOIN tickets t ON t.id = tl.ticket_id JOIN lists l ON l.id = t.list_id WHERE l.board_id = ?`, id);

      const byChecklist = Map.groupBy(items.map((i) => ({ ...i, done: !!i.done })), (i) => i.checklist_id);
      const checklistsByTicket = Map.groupBy(checklists.map((c) => ({ ...c, items: byChecklist.get(c.id) || [] })), (c) => c.ticket_id);
      const attByTicket = Map.groupBy(attachments, (a) => a.ticket_id);
      const commentsByTicket = Map.groupBy(comments, (c) => c.ticket_id);
      const activitiesByTicket = Map.groupBy(activities, (a) => a.ticket_id);
      const labelsByTicket = new Map();
      for (const row of tLabels) {
        if (!labelsByTicket.has(row.ticket_id)) labelsByTicket.set(row.ticket_id, []);
        labelsByTicket.get(row.ticket_id).push(row.label_id);
      }

      const activeTickets = [];
      const archivedTickets = [];
      for (const t of tickets) {
        const mapped = {
          id: t.id,
          list_id: t.list_id,
          list_name: t.list_name,
          title: t.title,
          description: t.description,
          position: t.position,
          archived: !!t.archived,
          completed: !!t.completed,
          due_date: t.due_date || null,
          cover_attachment_id: t.cover_attachment_id || null,
          cover_color: t.cover_color || null,
          is_template: !!t.is_template,
          created_at: t.created_at,
          updated_at: t.updated_at,
          label_ids: labelsByTicket.get(t.id) || [],
          checklists: checklistsByTicket.get(t.id) || [],
          attachments: attByTicket.get(t.id) || [],
          comments: commentsByTicket.get(t.id) || [],
          activities: activitiesByTicket.get(t.id) || [],
        };
        if (t.archived) archivedTickets.push(mapped);
        else activeTickets.push(mapped);
      }
      archivedTickets.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const ticketsByList = Map.groupBy(activeTickets, (t) => t.list_id);

      return {
        ...board,
        labels,
        automations,
        lists: lists.map((l) => ({
          id: l.id,
          name: l.name,
          position: l.position,
          collapsed: !!l.collapsed,
          tickets: ticketsByList.get(l.id) || [],
        })),
        archived_lists: archivedLists,
        archived_tickets: archivedTickets,
      };
    },

    createBoard: (name, theme = "purple") => {
      const id = newId();
      tx(db, () => {
        run("INSERT INTO boards (id, name, theme) VALUES (?, ?, ?)", id, name, theme);
        seedBoardLabels(db, id);
      });
      return id;
    },
    updateBoard(id, fields) {
      const b = get("SELECT name, theme FROM boards WHERE id = ?", id);
      if (!b) return 0;
      const name = Object.hasOwn(fields, "name") && fields.name !== undefined ? fields.name : b.name;
      const theme = Object.hasOwn(fields, "theme") && fields.theme !== undefined ? fields.theme : b.theme;
      return run("UPDATE boards SET name = ?, theme = ?, updated_at = ? WHERE id = ?", name, theme, now(), id).changes;
    },
    renameBoard: (id, name) => run("UPDATE boards SET name = ?, updated_at = ? WHERE id = ?", name, now(), id).changes,
    deleteBoard: (id) => run("DELETE FROM boards WHERE id = ?", id).changes,
    boardOfList: (id) => get("SELECT board_id FROM lists WHERE id = ?", id)?.board_id,

    createList: (boardId, name) => {
      const id = newId();
      run("INSERT INTO lists (id, board_id, name, position) VALUES (?, ?, ?, ?)", id, boardId, name, nextPos("lists", "board_id", boardId));
      return id;
    },
    updateList(id, fields) {
      const l = get("SELECT id, board_id, name, collapsed, archived FROM lists WHERE id = ?", id);
      if (!l) return 0;
      const name = Object.hasOwn(fields, "name") && fields.name !== undefined ? fields.name : l.name;
      const collapsed = Object.hasOwn(fields, "collapsed") && fields.collapsed !== undefined ? (fields.collapsed ? 1 : 0) : l.collapsed;
      const archived = Object.hasOwn(fields, "archived") && fields.archived !== undefined ? (fields.archived ? 1 : 0) : l.archived;
      tx(db, () => {
        if (l.archived === 1 && archived === 0) {
          const pos = nextPos("lists", "board_id", l.board_id);
          run("UPDATE lists SET name = ?, collapsed = ?, archived = 0, position = ? WHERE id = ?", name, collapsed, pos, id);
        } else {
          run("UPDATE lists SET name = ?, collapsed = ?, archived = ? WHERE id = ?", name, collapsed, archived, id);
        }
      });
      return 1;
    },
    renameList: (id, name) => run("UPDATE lists SET name = ? WHERE id = ?", name, id).changes,
    deleteList: (id) => run("DELETE FROM lists WHERE id = ?", id).changes,
    moveList(id, position) {
      const boardId = get("SELECT board_id FROM lists WHERE id = ?", id)?.board_id;
      if (!boardId) return 0;
      tx(db, () => reorder("lists", "board_id", boardId, id, position));
      return 1;
    },
    sortList(id, by) {
      const l = get("SELECT id FROM lists WHERE id = ?", id);
      if (!l) return 0;
      const tickets = all("SELECT id, title, due_date, created_at, position FROM tickets WHERE list_id = ? AND archived = 0 ORDER BY position", id);
      tickets.sort((a, b) => {
        if (by === "newest") return b.created_at.localeCompare(a.created_at);
        if (by === "oldest") return a.created_at.localeCompare(b.created_at);
        if (by === "title_asc") return a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
        if (by === "title_desc") return b.title.localeCompare(a.title, undefined, { sensitivity: "base" });
        if (by === "due_asc") {
          if (a.due_date && b.due_date) return a.due_date.localeCompare(b.due_date);
          if (a.due_date) return -1;
          if (b.due_date) return 1;
        }
        return a.position - b.position;
      });
      tx(db, () => {
        const stmt = db.prepare("UPDATE tickets SET position = ? WHERE id = ?");
        tickets.forEach((t, i) => stmt.run(i, t.id));
      });
      return 1;
    },
    copyList(id, name) {
      const src = get("SELECT * FROM lists WHERE id = ?", id);
      if (!src) return null;
      const newListId = newId();
      const targetName = name || `${src.name} (copy)`;
      tx(db, () => {
        run("INSERT INTO lists (id, board_id, name, position) VALUES (?, ?, ?, ?)",
          newListId, src.board_id, targetName, src.position + 1);
        reorder("lists", "board_id", src.board_id, newListId, src.position + 1);
        const tickets = all("SELECT * FROM tickets WHERE list_id = ? AND archived = 0 ORDER BY position", id);
        tickets.forEach((t, idx) => {
          const ntId = newId();
          run(
            `INSERT INTO tickets (id, list_id, title, description, position, completed, due_date, cover_color, is_template)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ntId, newListId, t.title, t.description, idx, t.completed, t.due_date, t.cover_color, t.is_template);
          const lbls = all("SELECT label_id FROM ticket_labels WHERE ticket_id = ?", t.id);
          for (const lb of lbls) run("INSERT OR IGNORE INTO ticket_labels (ticket_id, label_id) VALUES (?, ?)", ntId, lb.label_id);
          const cls = all("SELECT * FROM checklists WHERE ticket_id = ? ORDER BY position", t.id);
          for (const cl of cls) {
            const nclId = newId();
            run("INSERT INTO checklists (id, ticket_id, name, position) VALUES (?, ?, ?, ?)", nclId, ntId, cl.name, cl.position);
            const items = all("SELECT * FROM checklist_items WHERE checklist_id = ? ORDER BY position", cl.id);
            for (const it of items) {
              run("INSERT INTO checklist_items (id, checklist_id, text, done, position) VALUES (?, ?, ?, ?, ?)",
                newId(), nclId, it.text, it.done, it.position);
            }
          }
          logActivity(ntId, "create", `copied this card with list "${targetName}"`);
        });
      });
      return newListId;
    },

    getTicket: (id) =>
      get(
        `SELECT t.*, l.board_id, l.archived AS list_archived
         FROM tickets t JOIN lists l ON l.id = t.list_id WHERE t.id = ?`, id),
    createTicket: (listId, title, description = "") => {
      const id = newId();
      const l = get("SELECT board_id, name FROM lists WHERE id = ?", listId);
      tx(db, () => {
        run("INSERT INTO tickets (id, list_id, title, description, position) VALUES (?, ?, ?, ?, ?)",
          id, listId, title, description, nextPos("tickets", "list_id", listId));
        if (l) {
          logActivity(id, "create", `created this card in ${l.name}`);
          runAutomations(l.board_id, "card_created_in_list", listId, id);
        }
      });
      return id;
    },
    duplicateTicket(id, opts = {}) {
      const src = get(
        `SELECT t.*, l.board_id FROM tickets t JOIN lists l ON l.id = t.list_id WHERE t.id = ?`, id);
      if (!src) return null;
      const targetListId = opts.listId || src.list_id;
      const destList = get("SELECT id, board_id, name FROM lists WHERE id = ?", targetListId);
      if (!destList) return null;
      const ntId = newId();
      const title = opts.title || (opts.isTemplate === false ? src.title : `${src.title} (copy)`);
      const isTemplate = opts.isTemplate !== undefined ? (opts.isTemplate ? 1 : 0) : src.is_template;
      tx(db, () => {
        const pos = targetListId === src.list_id ? src.position + 1 : nextPos("tickets", "list_id", targetListId);
        run(
          `INSERT INTO tickets (id, list_id, title, description, position, due_date, cover_color, is_template)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ntId, targetListId, title, src.description, pos, src.due_date, src.cover_color, isTemplate);
        reorder("tickets", "list_id", targetListId, ntId, pos);
        if (destList.board_id === src.board_id) {
          const lbls = all("SELECT label_id FROM ticket_labels WHERE ticket_id = ?", id);
          for (const lb of lbls) run("INSERT OR IGNORE INTO ticket_labels (ticket_id, label_id) VALUES (?, ?)", ntId, lb.label_id);
        }
        const cls = all("SELECT * FROM checklists WHERE ticket_id = ? ORDER BY position", id);
        for (const cl of cls) {
          const nclId = newId();
          run("INSERT INTO checklists (id, ticket_id, name, position) VALUES (?, ?, ?, ?)", nclId, ntId, cl.name, cl.position);
          const items = all("SELECT * FROM checklist_items WHERE checklist_id = ? ORDER BY position", cl.id);
          for (const it of items) {
            run("INSERT INTO checklist_items (id, checklist_id, text, done, position) VALUES (?, ?, ?, ?, ?)",
              newId(), nclId, it.text, opts.isTemplate === false ? 0 : it.done, it.position);
          }
        }
        logActivity(ntId, "create", `created this card from "${src.title}" in ${destList.name}`);
        if (!isTemplate) runAutomations(destList.board_id, "card_created_in_list", targetListId, ntId);
      });
      return ntId;
    },
    updateTicket(id, fields) {
      const t = get(
        `SELECT t.*, l.board_id, l.archived AS list_archived
         FROM tickets t JOIN lists l ON l.id = t.list_id WHERE t.id = ?`, id);
      if (!t) return 0;
      const title = Object.hasOwn(fields, "title") && fields.title !== undefined ? fields.title : t.title;
      const description = Object.hasOwn(fields, "description") && fields.description !== undefined ? fields.description : t.description;
      const completed = Object.hasOwn(fields, "completed") && fields.completed !== undefined ? (fields.completed ? 1 : 0) : t.completed;
      const isTemplate = Object.hasOwn(fields, "is_template") && fields.is_template !== undefined ? (fields.is_template ? 1 : 0) : t.is_template;
      const dueDate = Object.hasOwn(fields, "due_date") ? fields.due_date : t.due_date;
      let coverAttachmentId = Object.hasOwn(fields, "cover_attachment_id") ? fields.cover_attachment_id : t.cover_attachment_id;
      let coverColor = Object.hasOwn(fields, "cover_color") ? fields.cover_color : t.cover_color;
      if (Object.hasOwn(fields, "cover_attachment_id") && fields.cover_attachment_id) coverColor = null;
      if (Object.hasOwn(fields, "cover_color") && fields.cover_color) coverAttachmentId = null;

      const archived = Object.hasOwn(fields, "archived") && fields.archived !== undefined ? (fields.archived ? 1 : 0) : t.archived;
      return tx(db, () => {
        let targetListId = t.list_id;
        let position = t.position;
        if (t.archived === 1 && archived === 0) {
          if (t.list_archived) {
            const firstActive = get("SELECT id FROM lists WHERE board_id = ? AND archived = 0 ORDER BY position LIMIT 1", t.board_id);
            if (firstActive) {
              targetListId = firstActive.id;
            } else {
              run("UPDATE lists SET archived = 0, position = 0 WHERE id = ?", t.list_id);
            }
          }
          position = nextPos("tickets", "list_id", targetListId);
        }
        const changes = run(
          `UPDATE tickets
           SET list_id = ?, title = ?, description = ?, completed = ?, due_date = ?,
               cover_attachment_id = ?, cover_color = ?, archived = ?, is_template = ?, position = ?, updated_at = ?
           WHERE id = ?`,
          targetListId, title, description, completed, dueDate ?? null,
          coverAttachmentId ?? null, coverColor ?? null, archived, isTemplate, position, now(), id).changes;

        if (t.completed !== completed) {
          logActivity(id, "complete", completed ? "marked this card complete" : "marked this card incomplete");
          if (completed === 1 && !isTemplate) runAutomations(t.board_id, "card_completed", "", id);
        }
        if (t.archived !== archived) {
          logActivity(id, "archive", archived ? "archived this card" : "restored this card to the board");
        }
        if ((t.due_date || null) !== (dueDate ?? null)) {
          logActivity(id, "due", dueDate ? `set due date to ${dueDate.slice(0, 10)}` : "removed due date");
        }
        return changes;
      });
    },
    deleteTicket: (id) => run("DELETE FROM tickets WHERE id = ?", id).changes,
    moveTicket(id, listId, position) {
      const t = get(
        `SELECT t.list_id, t.is_template, l.name AS list_name, l.board_id, b.name AS board_name
         FROM tickets t JOIN lists l ON l.id = t.list_id JOIN boards b ON b.id = l.board_id WHERE t.id = ?`, id);
      const target = get(
        `SELECT l.id, l.name AS list_name, l.board_id, b.name AS board_name
         FROM lists l JOIN boards b ON b.id = l.board_id WHERE l.id = ?`, listId);
      if (!t || !target) return 0;
      tx(db, () => {
        run("UPDATE tickets SET list_id = ?, updated_at = ? WHERE id = ?", listId, now(), id);
        reorder("tickets", "list_id", listId, id, position);
        if (t.list_id !== listId) {
          const rest = all("SELECT id FROM tickets WHERE list_id = ? AND archived = 0 ORDER BY position", t.list_id);
          const stmt = db.prepare("UPDATE tickets SET position = ? WHERE id = ?");
          rest.forEach((r, i) => stmt.run(i, r.id));
          if (t.board_id !== target.board_id) {
            run("DELETE FROM ticket_labels WHERE ticket_id = ?", id);
            logActivity(id, "move", `moved this card from ${t.board_name} / ${t.list_name} to ${target.board_name} / ${target.list_name}`);
          } else {
            logActivity(id, "move", `moved this card from ${t.list_name} to ${target.list_name}`);
          }
          if (!t.is_template) runAutomations(target.board_id, "card_moved_to_list", listId, id);
        }
      });
      return 1;
    },

    createChecklist: (ticketId, name) => {
      const id = newId();
      tx(db, () => {
        run("INSERT INTO checklists (id, ticket_id, name, position) VALUES (?, ?, ?, ?)", id, ticketId, name, nextPos("checklists", "ticket_id", ticketId));
        logActivity(ticketId, "checklist", `added checklist "${name}"`);
      });
      return id;
    },
    renameChecklist: (id, name) => run("UPDATE checklists SET name = ? WHERE id = ?", name, id).changes,
    deleteChecklist: (id) => run("DELETE FROM checklists WHERE id = ?", id).changes,
    createItem: (checklistId, text) => {
      const id = newId();
      run("INSERT INTO checklist_items (id, checklist_id, text, position) VALUES (?, ?, ?, ?)", id, checklistId, text, nextPos("checklist_items", "checklist_id", checklistId));
      return id;
    },
    updateItem(id, { text, done, position }) {
      const i = get("SELECT checklist_id, text, done FROM checklist_items WHERE id = ?", id);
      if (!i) return 0;
      return tx(db, () => {
        const ch = run("UPDATE checklist_items SET text = ?, done = ? WHERE id = ?",
          text ?? i.text, done == null ? i.done : done ? 1 : 0, id).changes;
        if (position !== undefined && Number.isFinite(Number(position))) {
          reorder("checklist_items", "checklist_id", i.checklist_id, id, Number(position));
        }
        return ch;
      });
    },
    deleteItem: (id) => run("DELETE FROM checklist_items WHERE id = ?", id).changes,
    convertItemToTicket(itemId) {
      const row = get(
        `SELECT ci.id, ci.text, ci.checklist_id, c.ticket_id, t.list_id, l.board_id, l.name AS list_name
         FROM checklist_items ci
         JOIN checklists c ON c.id = ci.checklist_id
         JOIN tickets t ON t.id = c.ticket_id
         JOIN lists l ON l.id = t.list_id
         WHERE ci.id = ?`, itemId);
      if (!row) return null;
      const newTicketId = newId();
      tx(db, () => {
        run("INSERT INTO tickets (id, list_id, title, description, position) VALUES (?, ?, ?, '', ?)",
          newTicketId, row.list_id, row.text, nextPos("tickets", "list_id", row.list_id));
        run("DELETE FROM checklist_items WHERE id = ?", itemId);
        logActivity(row.ticket_id, "checklist", `converted "${row.text}" to a card`);
        logActivity(newTicketId, "create", `created this card from checklist item in ${row.list_name}`);
        runAutomations(row.board_id, "card_created_in_list", row.list_id, newTicketId);
      });
      return { ticket_id: newTicketId };
    },

    getAttachment: (id) => get("SELECT * FROM attachments WHERE id = ?", id),
    createAttachment: (a) => {
      tx(db, () => {
        run("INSERT INTO attachments (id, ticket_id, filename, mime_type, bytes, path, created_at) VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))",
          a.id, a.ticket_id, a.filename, a.mime_type, a.bytes, a.path, a.created_at ?? null);
        if (a.mime_type.startsWith("image/")) {
          const t = get("SELECT cover_attachment_id, cover_color FROM tickets WHERE id = ?", a.ticket_id);
          if (t && !t.cover_attachment_id && !t.cover_color) {
            run("UPDATE tickets SET cover_attachment_id = ?, updated_at = ? WHERE id = ?", a.id, now(), a.ticket_id);
          }
        }
        logActivity(a.ticket_id, "attachment", `attached ${a.filename}`);
      });
      return a.id;
    },
    deleteAttachment: (id) =>
      tx(db, () => {
        run("UPDATE tickets SET cover_attachment_id = NULL WHERE cover_attachment_id = ?", id);
        return run("DELETE FROM attachments WHERE id = ?", id).changes;
      }),
    attachmentPathsUnder: (table, id) => {
      const q = {
        boards: "SELECT a.path FROM attachments a JOIN tickets t ON t.id = a.ticket_id JOIN lists l ON l.id = t.list_id WHERE l.board_id = ?",
        lists: "SELECT a.path FROM attachments a JOIN tickets t ON t.id = a.ticket_id WHERE t.list_id = ?",
        tickets: "SELECT path FROM attachments WHERE ticket_id = ?",
      }[table];
      return all(q, id).map((r) => r.path);
    },

    getComment: (id) => get("SELECT * FROM comments WHERE id = ?", id),
    createComment: (ticketId, body) => {
      const id = newId();
      const ts = now();
      run("INSERT INTO comments (id, ticket_id, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?)", id, ticketId, body, ts, ts);
      return get("SELECT * FROM comments WHERE id = ?", id);
    },
    updateComment: (id, body) => {
      const changes = run("UPDATE comments SET body = ?, updated_at = ? WHERE id = ?", body, now(), id).changes;
      return changes ? get("SELECT * FROM comments WHERE id = ?", id) : null;
    },
    deleteComment: (id) => run("DELETE FROM comments WHERE id = ?", id).changes,

    getLabel: (id) => get("SELECT * FROM labels WHERE id = ?", id),
    createLabel: (boardId, name, color) => {
      const id = newId();
      run("INSERT INTO labels (id, board_id, name, color, position) VALUES (?, ?, ?, ?, ?)",
        id, boardId, name, color, nextPos("labels", "board_id", boardId));
      return get("SELECT * FROM labels WHERE id = ?", id);
    },
    updateLabel(id, fields) {
      const l = get("SELECT * FROM labels WHERE id = ?", id);
      if (!l) return null;
      const name = Object.hasOwn(fields, "name") && fields.name !== undefined ? fields.name : l.name;
      const color = Object.hasOwn(fields, "color") && fields.color !== undefined ? fields.color : l.color;
      run("UPDATE labels SET name = ?, color = ? WHERE id = ?", name, color, id);
      return get("SELECT * FROM labels WHERE id = ?", id);
    },
    deleteLabel: (id) => run("DELETE FROM labels WHERE id = ?", id).changes,
    addTicketLabel: (ticketId, labelId) => {
      const t = get("SELECT l.board_id FROM tickets t JOIN lists l ON l.id = t.list_id WHERE t.id = ?", ticketId);
      const lbl = get("SELECT board_id FROM labels WHERE id = ?", labelId);
      if (!t || !lbl || t.board_id !== lbl.board_id) return 0;
      run("INSERT OR IGNORE INTO ticket_labels (ticket_id, label_id) VALUES (?, ?)", ticketId, labelId);
      return 1;
    },
    removeTicketLabel: (ticketId, labelId) =>
      run("DELETE FROM ticket_labels WHERE ticket_id = ? AND label_id = ?", ticketId, labelId).changes,

    getAutomation: (id) => {
      const a = get("SELECT * FROM automations WHERE id = ?", id);
      return a ? { ...a, enabled: !!a.enabled } : null;
    },
    createAutomation: (boardId, data) => {
      const id = newId();
      run(
        `INSERT INTO automations (id, board_id, name, enabled, trigger_type, trigger_value, action_type, action_value, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, boardId, data.name, data.enabled === false ? 0 : 1,
        data.trigger_type, data.trigger_value || "", data.action_type, data.action_value || "", now());
      const a = get("SELECT * FROM automations WHERE id = ?", id);
      return { ...a, enabled: !!a.enabled };
    },
    updateAutomation(id, fields) {
      const cur = get("SELECT * FROM automations WHERE id = ?", id);
      if (!cur) return null;
      const name = fields.name ?? cur.name;
      const enabled = fields.enabled === undefined ? cur.enabled : (fields.enabled ? 1 : 0);
      const triggerType = fields.trigger_type ?? cur.trigger_type;
      const triggerValue = fields.trigger_value ?? cur.trigger_value;
      const actionType = fields.action_type ?? cur.action_type;
      const actionValue = fields.action_value ?? cur.action_value;
      run(
        `UPDATE automations
         SET name = ?, enabled = ?, trigger_type = ?, trigger_value = ?, action_type = ?, action_value = ?
         WHERE id = ?`,
        name, enabled, triggerType, triggerValue, actionType, actionValue, id);
      const updated = get("SELECT * FROM automations WHERE id = ?", id);
      return { ...updated, enabled: !!updated.enabled };
    },
    deleteAutomation: (id) => run("DELETE FROM automations WHERE id = ?", id).changes,

    search(query, { includeArchived = false, limit = 30 } = {}) {
      const terms = String(query || "").trim().split(/\s+/).filter(Boolean).slice(0, 8);
      if (!terms.length) return { boards: [], tickets: [] };
      const escLike = (s) => s.replace(/[\\%_]/g, "\\$&");
      const patterns = terms.map((t) => `%${escLike(t)}%`);
      const lowerTerms = terms.map((t) => t.toLowerCase());
      const cap = Math.max(1, Math.min(100, Number(limit) || 30));

      const boardWhere = patterns.map(() => "b.name LIKE ? ESCAPE '\\'").join(" AND ");
      const boards = all(
        `SELECT b.id, b.name, b.theme,
           (SELECT COUNT(*) FROM tickets t JOIN lists l ON l.id = t.list_id
            WHERE l.board_id = b.id AND l.archived = 0 AND t.archived = 0) AS ticket_count
         FROM boards b
         WHERE ${boardWhere}
         ORDER BY b.updated_at DESC
         LIMIT 6`,
        ...patterns);

      const termClause =
        "(t.title LIKE ? ESCAPE '\\' OR t.description LIKE ? ESCAPE '\\' OR l.name LIKE ? ESCAPE '\\' " +
        "OR EXISTS (SELECT 1 FROM comments cm WHERE cm.ticket_id = t.id AND cm.body LIKE ? ESCAPE '\\') " +
        "OR EXISTS (SELECT 1 FROM attachments a WHERE a.ticket_id = t.id AND a.filename LIKE ? ESCAPE '\\') " +
        "OR EXISTS (SELECT 1 FROM checklist_items ci JOIN checklists c ON c.id = ci.checklist_id WHERE c.ticket_id = t.id AND ci.text LIKE ? ESCAPE '\\') " +
        "OR EXISTS (SELECT 1 FROM ticket_labels tl JOIN labels lb ON lb.id = tl.label_id WHERE tl.ticket_id = t.id AND lb.name LIKE ? ESCAPE '\\'))";
      const ticketWhere = patterns.map(() => termClause).join(" AND ");
      const ticketParams = [includeArchived ? 1 : 0];
      for (const p of patterns) ticketParams.push(p, p, p, p, p, p, p);
      ticketParams.push(patterns[0], cap);

      const rows = all(
        `SELECT t.id, t.title, t.description, t.list_id, l.name AS list_name,
                b.id AS board_id, b.name AS board_name, b.theme AS board_theme,
                (t.archived = 1 OR l.archived = 1) AS is_archived,
                t.completed, t.due_date
         FROM tickets t
         JOIN lists l ON l.id = t.list_id
         JOIN boards b ON b.id = l.board_id
         WHERE (? = 1 OR (l.archived = 0 AND t.archived = 0)) AND (${ticketWhere})
         ORDER BY CASE WHEN LOWER(t.title) LIKE LOWER(?) ESCAPE '\\' THEN 0 ELSE 1 END, t.updated_at DESC
         LIMIT ?`,
        ...ticketParams);

      if (!rows.length) return { boards, tickets: [] };

      const ids = rows.map((r) => r.id);
      const placeholders = ids.map(() => "?").join(",");
      const labelRows = all(
        `SELECT tl.ticket_id, lb.id, lb.name, lb.color
         FROM ticket_labels tl JOIN labels lb ON lb.id = tl.label_id
         WHERE tl.ticket_id IN (${placeholders})
         ORDER BY lb.position`,
        ...ids);
      const commentRows = all(
        `SELECT ticket_id, body FROM comments WHERE ticket_id IN (${placeholders}) ORDER BY created_at DESC`,
        ...ids);
      const itemRows = all(
        `SELECT c.ticket_id, ci.text FROM checklist_items ci
         JOIN checklists c ON c.id = ci.checklist_id
         WHERE c.ticket_id IN (${placeholders})`,
        ...ids);
      const attRows = all(
        `SELECT ticket_id, filename FROM attachments WHERE ticket_id IN (${placeholders})`,
        ...ids);

      const labelsByTicket = Map.groupBy(labelRows, (x) => x.ticket_id);
      const commentsByTicket = Map.groupBy(commentRows, (x) => x.ticket_id);
      const itemsByTicket = Map.groupBy(itemRows, (x) => x.ticket_id);
      const attsByTicket = Map.groupBy(attRows, (x) => x.ticket_id);

      const findHit = (text) => {
        const lower = text.toLowerCase();
        return lowerTerms.find((t) => lower.includes(t)) || null;
      };
      const clip = (raw, term) => {
        const clean = raw.replace(/\s+/g, " ").trim();
        const idx = clean.toLowerCase().indexOf(term);
        if (idx < 0) return clean.slice(0, 110);
        const start = Math.max(0, idx - 34);
        const end = Math.min(clean.length, start + 110);
        return (start > 0 ? "..." : "") + clean.slice(start, end) + (end < clean.length ? "..." : "");
      };

      const tickets = rows.map((t) => {
        const labels = (labelsByTicket.get(t.id) || []).map(({ id, name, color }) => ({ id, name, color }));
        let match_in = "title";
        let snippet = "";
        let hit;
        if ((hit = t.description && findHit(t.description))) {
          match_in = "description";
          snippet = clip(t.description, hit);
        } else if ((commentRows.length)) {
          const cm = (commentsByTicket.get(t.id) || []).find((c) => findHit(c.body));
          if (cm) {
            match_in = "comment";
            snippet = clip(cm.body, findHit(cm.body));
          }
        }
        if (!snippet && !findHit(t.title)) {
          const it = (itemsByTicket.get(t.id) || []).find((i) => findHit(i.text));
          if (it) {
            match_in = "checklist";
            snippet = clip(it.text, findHit(it.text));
          } else {
            const at = (attsByTicket.get(t.id) || []).find((a) => findHit(a.filename));
            if (at) {
              match_in = "attachment";
              snippet = at.filename;
            } else {
              const lb = labels.find((l) => l.name && findHit(l.name));
              if (lb) {
                match_in = "label";
                snippet = lb.name;
              } else if (findHit(t.list_name)) {
                match_in = "list";
                snippet = t.list_name;
              }
            }
          }
        }
        return {
          id: t.id,
          title: t.title,
          list_id: t.list_id,
          list_name: t.list_name,
          board_id: t.board_id,
          board_name: t.board_name,
          board_theme: t.board_theme,
          archived: !!t.is_archived,
          completed: !!t.completed,
          due_date: t.due_date || null,
          labels,
          match_in,
          snippet,
        };
      });

      return { boards, tickets };
    },
  };
}
