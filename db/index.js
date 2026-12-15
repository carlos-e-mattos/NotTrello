import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = process.env.NOTTRELLO_DATA || path.join(root, "data");
export const ATTACHMENTS_DIR = path.join(DATA_DIR, "attachments");

export function openDb(file = path.join(DATA_DIR, "nottrello.db")) {
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(readFileSync(path.join(root, "db", "schema.sql"), "utf8"));
  return db;
}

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

export function repo(db) {
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const get = (sql, ...a) => db.prepare(sql).get(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  const now = () => new Date().toISOString();

  function reorder(table, parentCol, parentId, movedId, toIndex) {
    const ids = all(`SELECT id FROM ${table} WHERE ${parentCol} = ? AND id != ? ORDER BY position`, parentId, movedId).map((r) => r.id);
    const idx = Math.max(0, Math.min(toIndex ?? ids.length, ids.length));
    ids.splice(idx, 0, movedId);
    const stmt = db.prepare(`UPDATE ${table} SET position = ? WHERE id = ?`);
    ids.forEach((id, i) => stmt.run(i, id));
  }
  const nextPos = (table, parentCol, parentId) =>
    get(`SELECT COALESCE(MAX(position) + 1, 0) AS p FROM ${table} WHERE ${parentCol} = ?`, parentId).p;

  return {
    listBoards: () =>
      all(`SELECT b.id, b.name, b.created_at, b.updated_at,
             (SELECT COUNT(*) FROM tickets t JOIN lists l ON l.id = t.list_id WHERE l.board_id = b.id) AS ticket_count
           FROM boards b ORDER BY b.created_at`),

    getBoard(id) {
      const board = get("SELECT id, name, created_at, updated_at FROM boards WHERE id = ?", id);
      if (!board) return null;
      const lists = all("SELECT id, name, position FROM lists WHERE board_id = ? ORDER BY position", id);
      const tickets = all(
        `SELECT t.id, t.list_id, t.title, t.description, t.position, t.created_at, t.updated_at
         FROM tickets t JOIN lists l ON l.id = t.list_id WHERE l.board_id = ? ORDER BY t.position`, id);
      const checklists = all(
        `SELECT c.id, c.ticket_id, c.name FROM checklists c JOIN tickets t ON t.id = c.ticket_id
         JOIN lists l ON l.id = t.list_id WHERE l.board_id = ? ORDER BY c.position`, id);
      const items = all(
        `SELECT i.id, i.checklist_id, i.text, i.done FROM checklist_items i JOIN checklists c ON c.id = i.checklist_id
         JOIN tickets t ON t.id = c.ticket_id JOIN lists l ON l.id = t.list_id WHERE l.board_id = ? ORDER BY i.position`, id);
      const attachments = all(
        `SELECT a.id, a.ticket_id, a.filename, a.mime_type, a.bytes, a.created_at FROM attachments a
         JOIN tickets t ON t.id = a.ticket_id JOIN lists l ON l.id = t.list_id WHERE l.board_id = ? ORDER BY a.created_at`, id);

      const byChecklist = Map.groupBy(items.map((i) => ({ ...i, done: !!i.done })), (i) => i.checklist_id);
      const checklistsByTicket = Map.groupBy(checklists.map((c) => ({ ...c, items: byChecklist.get(c.id) || [] })), (c) => c.ticket_id);
      const attByTicket = Map.groupBy(attachments, (a) => a.ticket_id);
      const ticketsByList = Map.groupBy(
        tickets.map((t) => ({ ...t, checklists: checklistsByTicket.get(t.id) || [], attachments: attByTicket.get(t.id) || [] })),
        (t) => t.list_id);
      return { ...board, lists: lists.map((l) => ({ ...l, tickets: ticketsByList.get(l.id) || [] })) };
    },
    createBoard: (name) => {
      const id = newId();
      run("INSERT INTO boards (id, name) VALUES (?, ?)", id, name);
      return id;
    },
    renameBoard: (id, name) => run("UPDATE boards SET name = ?, updated_at = ? WHERE id = ?", name, now(), id).changes,
    deleteBoard: (id) => run("DELETE FROM boards WHERE id = ?", id).changes,
    boardOfList: (id) => get("SELECT board_id FROM lists WHERE id = ?", id)?.board_id,

    createList: (boardId, name) => {
      const id = newId();
      run("INSERT INTO lists (id, board_id, name, position) VALUES (?, ?, ?, ?)", id, boardId, name, nextPos("lists", "board_id", boardId));
      return id;
    },
    renameList: (id, name) => run("UPDATE lists SET name = ? WHERE id = ?", name, id).changes,
    deleteList: (id) => run("DELETE FROM lists WHERE id = ?", id).changes,
    moveList(id, position) {
      const boardId = get("SELECT board_id FROM lists WHERE id = ?", id)?.board_id;
      if (!boardId) return 0;
      tx(db, () => reorder("lists", "board_id", boardId, id, position));
      return 1;
    },

    getTicket: (id) => get("SELECT * FROM tickets WHERE id = ?", id),
    createTicket: (listId, title, description = "") => {
      const id = newId();
      run("INSERT INTO tickets (id, list_id, title, description, position) VALUES (?, ?, ?, ?, ?)",
        id, listId, title, description, nextPos("tickets", "list_id", listId));
      return id;
    },
    updateTicket(id, { title, description }) {
      const t = get("SELECT title, description FROM tickets WHERE id = ?", id);
      if (!t) return 0;
      return run("UPDATE tickets SET title = ?, description = ?, updated_at = ? WHERE id = ?",
        title ?? t.title, description ?? t.description, now(), id).changes;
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
          const rest = all("SELECT id FROM tickets WHERE list_id = ? ORDER BY position", t.list_id);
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
      run("INSERT INTO attachments (id, ticket_id, filename, mime_type, bytes, path, created_at) VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))",
        a.id, a.ticket_id, a.filename, a.mime_type, a.bytes, a.path, a.created_at ?? null);
      return a.id;
    },
    deleteAttachment: (id) => run("DELETE FROM attachments WHERE id = ?", id).changes,
    attachmentPathsUnder: (table, id) => {
      const q = {
        boards: "SELECT a.path FROM attachments a JOIN tickets t ON t.id = a.ticket_id JOIN lists l ON l.id = t.list_id WHERE l.board_id = ?",
        lists: "SELECT a.path FROM attachments a JOIN tickets t ON t.id = a.ticket_id WHERE t.list_id = ?",
        tickets: "SELECT path FROM attachments WHERE ticket_id = ?",
      }[table];
      return all(q, id).map((r) => r.path);
    },
  };
}
