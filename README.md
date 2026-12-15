# NotTrello

Self-hosted Kanban board application built with Node.js, SQLite (`node:sqlite`), and vanilla ES modules with zero external npm dependencies.

## Features

- **Boards & Themes**: Multi-board workspace with inline board renaming, JSON export, 6 selectable gradient themes (`purple`, `ocean`, `emerald`, `sunset`, `slate`, `charcoal`), and a light/dark mode toggle.
- **Views**: Switch between **Board** (columns), **Table** (sortable grid), and **Calendar** (monthly due-date schedule + unscheduled strip).
- **Lists**: Inline renaming, collapse/expand, drag-and-drop reordering, copy list with all active cards, sort cards (`newest`, `oldest`, `title_asc`, `title_desc`, `due_asc`), and soft archive/restore.
- **Cards**:
  - Two-column modal with move-from-modal across lists and boards, deep links (`/b/:boardId`, `/c/:ticketId`), duplicate card, and reusable **Card templates**.
  - **Rich Markdown Editor**: Formatting toolbar (heading, bold, italic, strikethrough, inline code, fenced code blocks, bullet/numbered/task lists, quotes, links, dividers), live Preview toggle, list auto-continuation, `Tab` indentation, URL paste wrapping, and clipboard image paste directly into Markdown. Renders GFM tables, task lists, and grouped blockquotes.
  - **Comments & Activity Log**: Markdown comments with inline edit/delete interleaved with automatic activity history (moves, completions, due dates, checklists, attachments, archives, automations) and a details toggle.
  - **Covers, Labels & Dates**: Color or attachment image covers (auto-set on first image upload), custom board labels with inline editing and filtering, and due dates with overdue/due-soon/complete states.
  - **Checklists**: Multiple checklists per card, percentage progress bar, hide checked items toggle, drag-to-reorder checklist items, and one-click convert item to card.
  - **Attachments**: Drag-and-drop, file picker, and clipboard paste uploads (up to 25 MB), full-screen lightbox viewer with keyboard navigation, and safe inline serving for images, PDFs, and plain text.
- **Global Search**: Instant cross-board search (`GET /api/search`) matching card titles, descriptions, comments, attachments, checklist items, labels, lists, and board names, with highlighted snippets, archived-item toggle, and keyboard navigation.
- **Automations**: Rule engine per board supporting triggers (`card_moved_to_list`, `card_created_in_list`, `card_completed`) and actions (`mark_complete`, `mark_incomplete`, `add_label`, `add_checklist`, `add_comment`, `move_to_list`, `set_due_days`).
- **Drag & Drop**: HTML5 drag-and-drop with horizontal/vertical auto-scroll plus touch long-press drag-and-drop.

## Requirements

- Node.js >= 22.13 (tested with Node 24; uses built-in `node:sqlite`)

## Local Development

```bash
npm start
```

Open `http://127.0.0.1:3000`.

To seed the sample board from `seed/board.json` and `seed/attachments.json`:

```bash
npm run seed
```

Pass `--force` (or run `npm run reseed`) to replace the seeded board.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP listen port |
| `HOST` | `127.0.0.1` | Bind host (`0.0.0.0` in Docker/Fly.io) |
| `NOTTRELLO_DATA` | `./data` | Directory for `nottrello.db` and `attachments/` |
| `AUTH_USER` | `admin` | HTTP Basic Auth username |
| `AUTH_PASSWORD` | `""` | HTTP Basic Auth password (disabled when empty) |

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Cmd+K` or `/` | Focus global search |
| `?` | Open keyboard shortcuts guide |
| `n` | New card in first list |
| `Enter` | Open hovered card |
| `e` | Rename hovered card |
| `l` | Edit labels on hovered card |
| `d` | Edit due date on hovered card |
| `m` | Move hovered card |
| `x` | Toggle complete on hovered card |
| `c` | Archive hovered card |
| `Esc` | Close active popover, search dropdown, viewer, modal, or drawer |

Inside the rich text editor: `Cmd/Ctrl+B` (bold), `Cmd/Ctrl+I` (italic), `Cmd/Ctrl+E` (inline code), `Cmd/Ctrl+K` (link), `Cmd/Ctrl+Shift+X` (strikethrough), `Cmd/Ctrl+Enter` (save), `Tab` / `Shift+Tab` (indent/unindent).

## Project Structure

```text
server.js            HTTP server, static/SPA routing, and REST API routes
db/
  schema.sql         SQLite schema (boards, lists, tickets, checklists, attachments, comments, labels, activities, automations)
  index.js           Connection setup, idempotent migrations, repository, automation runner, and search
public/
  index.html         App shell and global/board bars
  style.css          Dark and light themes, board/table/calendar layouts, modals, and popovers
  app.js             State management, routing, board/card rendering, DnD, and shortcuts
  editor.js          Reusable rich Markdown editor with toolbar and live preview
  markdown.js        Safe GFM Markdown renderer and date/byte formatters
  popover.js         Viewport-clamped floating popovers and confirmation dialogs
  views.js           Table and Calendar board views
  automations.js     Board automation rules popover
  icons.js           Inline SVG icon set
scripts/seed.js      Seed importer
docs/API.md          HTTP API reference
```

## Deployment (Fly.io)

Configured via `Dockerfile` and `fly.toml` with a persistent volume mounted at `/data` (`NOTTRELLO_DATA=/data`):

```bash
export PATH="$HOME/.fly/bin:$PATH"
fly deploy --depot=false --wg=false
```

## API Reference

See [docs/API.md](docs/API.md) for all endpoints, payloads, and status codes.
