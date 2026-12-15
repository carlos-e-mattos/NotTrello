import { readFileSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, tx, ATTACHMENTS_DIR } from "../db/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const board = JSON.parse(readFileSync(path.join(root, "seed", "board.json"), "utf8"));
const attachments = JSON.parse(readFileSync(path.join(root, "seed", "attachments.json"), "utf8"));
const force = process.argv.includes("--force");

const db = openDb();
const boardId = "trello-TE6mwro6";

if (db.prepare("SELECT 1 FROM boards WHERE id = ?").get(boardId)) {
  if (!force) {
    console.log("Seed board already present. Run with --force to replace it.");
    process.exit(0);
  }
  db.prepare("DELETE FROM boards WHERE id = ?").run(boardId);
}

const ins = {
  board: db.prepare("INSERT INTO boards (id, name) VALUES (?, ?)"),
  list: db.prepare("INSERT INTO lists (id, board_id, name, position) VALUES (?, ?, ?, ?)"),
  ticket: db.prepare("INSERT INTO tickets (id, list_id, title, description, position) VALUES (?, ?, ?, ?, ?)"),
  checklist: db.prepare("INSERT INTO checklists (id, ticket_id, name, position) VALUES (?, ?, ?, ?)"),
  item: db.prepare("INSERT INTO checklist_items (id, checklist_id, text, done, position) VALUES (?, ?, ?, ?, ?)"),
  attachment: db.prepare("INSERT INTO attachments (id, ticket_id, filename, mime_type, bytes, path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"),
};

const counts = { lists: 0, tickets: 0, checklists: 0, items: 0, attachments: 0, missing: 0 };
const ticketIds = new Set();

tx(db, () => {
  ins.board.run(boardId, board.name);
  board.lists.forEach((list, li) => {
    ins.list.run(list.id, boardId, list.name, li);
    counts.lists++;
    list.cards.forEach((card, ci) => {
      ins.ticket.run(card.id, list.id, card.name, card.desc || "", ci);
      ticketIds.add(card.id);
      counts.tickets++;
      (card.checklists || []).forEach((cl, k) => {
        const clId = `${card.id}-cl${k}`;
        ins.checklist.run(clId, card.id, cl.name, k);
        counts.checklists++;
        cl.items.forEach((it, n) => {
          ins.item.run(`${clId}-i${n}`, clId, it.name, it.done ? 1 : 0, n);
          counts.items++;
        });
      });
    });
  });
  for (const a of attachments) {
    if (!ticketIds.has(a.card)) continue;
    const abs = path.join(ATTACHMENTS_DIR, a.file);
    if (!existsSync(abs)) { counts.missing++; continue; }
    const mime = a.mime || (a.name.endsWith(".txt") ? "text/plain" : "application/octet-stream");
    ins.attachment.run(a.id, a.card, a.name, mime, statSync(abs).size, a.file, a.date);
    counts.attachments++;
  }
});

console.log("Seeded:", counts);
