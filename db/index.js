import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = process.env.NOTTRELLO_DATA || path.join(root, "data");
export const ATTACHMENTS_DIR = path.join(DATA_DIR, "attachments");

export const BOARD_THEMES = ["purple", "ocean", "emerald", "sunset", "slate", "charcoal"];
export const DEFAULT_LABELS = [
  { name: "", color: "#216e4e" },
  { name: "", color: "#7f5f01" },
  { name: "", color: "#a54800" },
  { name: "", color: "#ae2e24" },
  { name: "", color: "#5e4db2" },
  { name: "", color: "#0055cc" },
];

export const newId = () => randomUUID();

export function tx(db, fn) {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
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
      const tickets = all(
        `SELECT t.id, t.list_id, l.name AS list_name, t.title, t.description, t.position,
                t.archived, t.completed, t.due_date, t.cover_attachment_id, t.cover_color,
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
      const tLabels = all(
        `SELECT tl.ticket_id, tl.label_id FROM ticket_labels tl
         JOIN tickets t ON t.id = tl.ticket_id JOIN lists l ON l.id = t.list_id WHERE l.board_id = ?`, id);

      const byChecklist = Map.groupBy(items.map((i) => ({ ...i, done: !!i.done })), (i) => i.checklist_id);
      const checklistsByTicket = Map.groupBy(checklists.map((c) => ({ ...c, items: byChecklist.get(c.id) || [] })), (c) => c.ticket_id);
      const attByTicket = Map.groupBy(attachments, (a) => a.ticket_id);
      const commentsByTicket = Map.groupBy(comments, (c) => c.ticket_id);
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
          created_at: t.created_at,
          updated_at: t.updated_at,
          label_ids: labelsByTicket.get(t.id) || [],
          checklists: checklistsByTicket.get(t.id) || [],
          attachments: attByTicket.get(t.id) || [],
          comments: commentsByTicket.get(t.id) || [],
        };
        if (t.archived) archivedTickets.push(mapped);
        else activeTickets.push(mapped);
      }
      archivedTickets.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      const ticketsByList = Map.groupBy(activeTickets, (t) => t.list_id);

      return {
        ...board,
        labels,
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

    getTicket: (id) =>
      get(
        `SELECT t.*, l.board_id, l.archived AS list_archived
         FROM tickets t JOIN lists l ON l.id = t.list_id WHERE t.id = ?`, id),
    createTicket: (listId, title, description = "") => {
      const id = newId();
      run("INSERT INTO tickets (id, list_id, title, description, position) VALUES (?, ?, ?, ?, ?)",
        id, listId, title, description, nextPos("tickets", "list_id", listId));
      return id;
    },
    updateTicket(id, fields) {
      const t = get(
        `SELECT t.*, l.board_id, l.archived AS list_archived
         FROM tickets t JOIN lists l ON l.id = t.list_id WHERE t.id = ?`, id);
      if (!t) return 0;
      const title = Object.hasOwn(fields, "title") && fields.title !== undefined ? fields.title : t.title;
      const description = Object.hasOwn(fields, "description") && fields.description !== undefined ? fields.description : t.description;
      const completed = Object.hasOwn(fields, "completed") && fields.completed !== undefined ? (fields.completed ? 1 : 0) : t.completed;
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
        return run(
          `UPDATE tickets
           SET list_id = ?, title = ?, description = ?, completed = ?, due_date = ?,
               cover_attachment_id = ?, cover_color = ?, archived = ?, position = ?, updated_at = ?
           WHERE id = ?`,
          targetListId, title, description, completed, dueDate ?? null,
          coverAttachmentId ?? null, coverColor ?? null, archived, position, now(), id).changes;
      });
    },
    deleteTicket: (id) => run("DELETE FROM tickets WHERE id = ?", id).changes,
    moveTicket(id, listId, position) {
      const t = get("SELECT list_id FROM tickets WHERE id = ?", id);
      const target = get("SELECT board_id FROM lists WHERE id = ?", listId);
      if (!t || !target) return 0;
      tx(db, () => {
        run("UPDATE tickets SET list_id = ?, updated_at = ? WHERE id = ?", listId, now(), id);
        reorder("tickets", "list_id", listId, id, position);
        if (t.list_id !== listId) {
          const rest = all("SELECT id FROM tickets WHERE list_id = ? AND archived = 0 ORDER BY position", t.list_id);
          const stmt = db.prepare("UPDATE tickets SET position = ? WHERE id = ?");
          rest.forEach((r, i) => stmt.run(i, r.id));
        }
      });
      return 1;
    },

    createChecklist: (ticketId, name) => {
      const id = newId();
      run("INSERT INTO checklists (id, ticket_id, name, position) VALUES (?, ?, ?, ?)", id, ticketId, name, nextPos("checklists", "ticket_id", ticketId));
      return id;
    },
    renameChecklist: (id, name) => run("UPDATE checklists SET name = ? WHERE id = ?", name, id).changes,
    deleteChecklist: (id) => run("DELETE FROM checklists WHERE id = ?", id).changes,
    createItem: (checklistId, text) => {
      const id = newId();
      run("INSERT INTO checklist_items (id, checklist_id, text, position) VALUES (?, ?, ?, ?)", id, checklistId, text, nextPos("checklist_items", "checklist_id", checklistId));
      return id;
    },
    updateItem(id, { text, done }) {
      const i = get("SELECT text, done FROM checklist_items WHERE id = ?", id);
      if (!i) return 0;
      return run("UPDATE checklist_items SET text = ?, done = ? WHERE id = ?", text ?? i.text, done == null ? i.done : done ? 1 : 0, id).changes;
    },
    deleteItem: (id) => run("DELETE FROM checklist_items WHERE id = ?", id).changes,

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
  };
}
