import http from "node:http";
import { createReadStream, existsSync, statSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { openDb, repo, newId, ATTACHMENTS_DIR } from "./db/index.js";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const MAX_UPLOAD = 25 * 1024 * 1024;
const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "text/plain"]);
const STATIC_TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

const AUTH_USER = process.env.AUTH_USER || "admin";
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || "";

const db = openDb();
const r = repo(db);

function authorized(req) {
  if (!AUTH_PASSWORD) return true;
  const [scheme, encoded] = (req.headers.authorization || "").split(" ");
  if (scheme !== "Basic" || !encoded) return false;
  const given = Buffer.from(encoded, "base64");
  const expected = Buffer.from(`${AUTH_USER}:${AUTH_PASSWORD}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const need = (cond, status = 404, msg = "Not found") => { if (!cond) throw new HttpError(status, msg); };
const text = (v, field) => {
  need(typeof v === "string" && v.trim(), 400, `${field} is required`);
  return v.trim();
};

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}
async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, "Payload too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
async function json(req) {
  const buf = await readBody(req, 1024 * 1024);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString("utf8")); } catch { throw new HttpError(400, "Invalid JSON"); }
}
function storedPath(rel) {
  const abs = path.resolve(ATTACHMENTS_DIR, rel);
  need(abs.startsWith(ATTACHMENTS_DIR + path.sep), 400, "Bad path");
  return abs;
}
function removeFiles(paths) {
  for (const p of paths) { try { unlinkSync(storedPath(p)); } catch {} }
}

const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp("^" + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return "([^/]+)"; }) + "$");
  routes.push({ method, re, keys, handler });
};

route("GET", "/api/boards", () => [200, r.listBoards()]);
route("POST", "/api/boards", async ({ req }) => {
  const { name } = await json(req);
  return [201, r.getBoard(r.createBoard(text(name, "name")))];
});
route("GET", "/api/boards/:id", ({ p }) => { const b = r.getBoard(p.id); need(b); return b; });
route("PATCH", "/api/boards/:id", async ({ req, p }) => {
  const { name } = await json(req);
  need(r.renameBoard(p.id, text(name, "name")));
  return r.getBoard(p.id);
});
route("DELETE", "/api/boards/:id", ({ p }) => {
  const files = r.attachmentPathsUnder("boards", p.id);
  need(r.deleteBoard(p.id));
  removeFiles(files);
  return [204];
});

route("POST", "/api/boards/:id/lists", async ({ req, p }) => {
  const { name } = await json(req);
  need(r.getBoard(p.id));
  return [201, { id: r.createList(p.id, text(name, "name")) }];
});
route("PATCH", "/api/lists/:id", async ({ req, p }) => {
  const body = await json(req);
  need(r.boardOfList(p.id));
  if (body.name !== undefined) r.renameList(p.id, text(body.name, "name"));
  if (body.position !== undefined) r.moveList(p.id, Number(body.position));
  return { ok: true };
});
route("DELETE", "/api/lists/:id", ({ p }) => {
  const files = r.attachmentPathsUnder("lists", p.id);
  need(r.deleteList(p.id));
  removeFiles(files);
  return [204];
});

route("POST", "/api/lists/:id/tickets", async ({ req, p }) => {
  const { title, description } = await json(req);
  need(r.boardOfList(p.id));
  return [201, { id: r.createTicket(p.id, text(title, "title"), typeof description === "string" ? description : "") }];
});
route("PATCH", "/api/tickets/:id", async ({ req, p }) => {
  const body = await json(req);
  need(r.getTicket(p.id));
  const title = body.title !== undefined ? text(body.title, "title") : undefined;
  const description = typeof body.description === "string" ? body.description : undefined;
  r.updateTicket(p.id, { title, description });
  if (body.list_id !== undefined || body.position !== undefined) {
    const listId = body.list_id ?? r.getTicket(p.id).list_id;
    need(r.moveTicket(p.id, listId, body.position == null ? undefined : Number(body.position)), 400, "Unknown list");
  }
  return r.getTicket(p.id);
});
route("DELETE", "/api/tickets/:id", ({ p }) => {
  const files = r.attachmentPathsUnder("tickets", p.id);
  need(r.deleteTicket(p.id));
  removeFiles(files);
  return [204];
});

route("POST", "/api/tickets/:id/checklists", async ({ req, p }) => {
  const { name } = await json(req);
  need(r.getTicket(p.id));
  return [201, { id: r.createChecklist(p.id, text(name, "name")) }];
});
route("PATCH", "/api/checklists/:id", async ({ req, p }) => {
  const { name } = await json(req);
  need(r.renameChecklist(p.id, text(name, "name")));
  return { ok: true };
});
route("DELETE", "/api/checklists/:id", ({ p }) => { need(r.deleteChecklist(p.id)); return [204]; });
route("POST", "/api/checklists/:id/items", async ({ req, p }) => {
  const { text: t } = await json(req);
  try { return [201, { id: r.createItem(p.id, text(t, "text")) }]; }
  catch (e) { if (/FOREIGN KEY/.test(e.message)) throw new HttpError(404, "Not found"); throw e; }
});
route("PATCH", "/api/items/:id", async ({ req, p }) => {
  const body = await json(req);
  need(r.updateItem(p.id, { text: body.text !== undefined ? text(body.text, "text") : undefined, done: body.done }));
  return { ok: true };
});
route("DELETE", "/api/items/:id", ({ p }) => { need(r.deleteItem(p.id)); return [204]; });

route("POST", "/api/tickets/:id/attachments", async ({ req, p, url }) => {
  need(r.getTicket(p.id));
  const filename = path.basename(text(url.searchParams.get("filename"), "filename"));
  const buf = await readBody(req, MAX_UPLOAD);
  need(buf.length, 400, "Empty file");
  const id = newId();
  const ext = path.extname(filename).toLowerCase().replace(/[^.a-z0-9]/g, "");
  const rel = `${p.id}/${id}${ext}`;
  mkdirSync(path.join(ATTACHMENTS_DIR, p.id), { recursive: true });
  writeFileSync(storedPath(rel), buf);
  const mime = (req.headers["content-type"] || "application/octet-stream").split(";")[0].trim().toLowerCase();
  r.createAttachment({ id, ticket_id: p.id, filename, mime_type: mime, bytes: buf.length, path: rel });
  return [201, r.getAttachment(id)];
});
route("GET", "/api/attachments/:id/file", ({ p, res, url }) => {
  const a = r.getAttachment(p.id);
  need(a);
  const abs = storedPath(a.path);
  need(existsSync(abs), 404, "File missing");
  const inline = INLINE_TYPES.has(a.mime_type) && url.searchParams.get("download") === null;
  res.writeHead(200, {
    "Content-Type": inline ? a.mime_type : "application/octet-stream",
    "Content-Length": statSync(abs).size,
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'",
    "Cache-Control": "private, max-age=86400",
  });
  createReadStream(abs).pipe(res);
  return null;
});
route("DELETE", "/api/attachments/:id", ({ p }) => {
  const a = r.getAttachment(p.id);
  need(a);
  r.deleteAttachment(p.id);
  removeFiles([a.path]);
  return [204];
});

function serveStatic(url, res) {
  const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
  const abs = path.resolve(PUBLIC_DIR, rel);
  if (!abs.startsWith(PUBLIC_DIR + path.sep) || !existsSync(abs) || !statSync(abs).isFile()) return send(res, 404, { error: "Not found" });
  res.writeHead(200, { "Content-Type": STATIC_TYPES[path.extname(abs)] || "application/octet-stream", "Cache-Control": "no-cache" });
  createReadStream(abs).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (url.pathname === "/healthz") return send(res, 200, { ok: true });
  if (!authorized(req)) {
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="NotTrello", charset="UTF-8"', "Content-Type": "text/plain" });
    return res.end("Authentication required");
  }
  try {
    if (!url.pathname.startsWith("/api/")) {
      need(req.method === "GET" || req.method === "HEAD", 405, "Method not allowed");
      return serveStatic(url, res);
    }
    for (const rt of routes) {
      const m = rt.method === req.method && url.pathname.match(rt.re);
      if (!m) continue;
      const p = Object.fromEntries(rt.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const out = await rt.handler({ req, res, p, url });
      if (out === null) return;
      const [status, body] = Array.isArray(out) ? out : [200, out];
      return send(res, status, body);
    }
    send(res, 404, { error: "Not found" });
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(err);
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : "Internal error" });
    else res.destroy();
  }
});

server.listen(PORT, HOST, () => console.log(`NotTrello running at http://${HOST}:${PORT}`));
