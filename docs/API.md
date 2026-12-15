# NotTrello HTTP API

## Authentication & Common Behavior

- When `AUTH_PASSWORD` is configured, all routes except `GET /healthz` require HTTP Basic Auth (`Authorization: Basic <base64(user:password)>`).
- JSON responses include `Cache-Control: no-store`.
- Errors return `{ "error": "<message>" }` with standard HTTP status codes (`400`, `401`, `404`, `405`, `413`, `500`).

## Health & Global Search

### `GET /healthz`
Returns `200 { "ok": true }`.

### `GET /api/search`
Cross-board search across board names, card titles, descriptions, comments, attachments, checklist items, labels, and list names.

Query params:
- `q`: whitespace-separated search terms
- `archived`: `1` or `true` to include archived cards/lists (default `0`)
- `limit`: max ticket results (`1` to `100`, default `30`)

Response `200`:
```json
{
  "query": "budget",
  "boards": [{ "id": "...", "name": "...", "theme": "purple", "ticket_count": 12 }],
  "tickets": [
    {
      "id": "...",
      "title": "...",
      "list_id": "...",
      "list_name": "...",
      "board_id": "...",
      "board_name": "...",
      "board_theme": "ocean",
      "archived": false,
      "completed": false,
      "due_date": null,
      "labels": [{ "id": "...", "name": "Launch", "color": "#216e4e" }],
      "match_in": "comment",
      "snippet": "..."
    }
  ]
}
```

## Boards

- `GET /api/boards`: List all boards with active ticket counts.
- `POST /api/boards`: Body `{ "name": "...", "theme?": "purple|ocean|emerald|sunset|slate|charcoal" }`. Returns `201` full board (seeded with 6 default labels).
- `GET /api/boards/:id`: Returns full board state (`lists`, `labels`, `automations`, `archived_lists`, `archived_tickets`). Each ticket includes `label_ids`, `checklists`, `attachments`, `comments`, and `activities`.
- `PATCH /api/boards/:id`: Body `{ "name?", "theme?" }`. Returns updated board.
- `DELETE /api/boards/:id`: Deletes board and removes attachment files on disk. Returns `204`.

## Lists

- `POST /api/boards/:id/lists`: Body `{ "name": "..." }`. Returns `201 { "id": "..." }`.
- `PATCH /api/lists/:id`: Body `{ "name?", "position?", "collapsed?", "archived?" }`. Returns `{ "ok": true }`.
- `POST /api/lists/:id/sort`: Body `{ "by": "newest|oldest|title_asc|title_desc|due_asc" }`. Returns `{ "ok": true }`.
- `POST /api/lists/:id/copy`: Body `{ "name?" }`. Clones list and all active tickets. Returns `201 { "id": "..." }`.
- `DELETE /api/lists/:id`: Permanently deletes list and attachment files. Returns `204`.

## Tickets (Cards)

- `POST /api/lists/:id/tickets`: Body `{ "title": "...", "description?": "..." }`. Triggers `card_created_in_list` automations. Returns `201 { "id": "..." }`.
- `GET /api/tickets/:id`: Returns ticket row plus `board_id` and `list_archived`.
- `PATCH /api/tickets/:id`: Body `{ "title?", "description?", "list_id?", "position?", "archived?", "completed?", "is_template?", "due_date?", "cover_attachment_id?", "cover_color?" }`.
  - Pass `null` to clear `due_date`, `cover_attachment_id`, or `cover_color`.
  - Setting `cover_attachment_id` clears `cover_color` and vice versa.
  - `list_id` supports cross-board moves (clears board-specific labels from the old board).
  - Triggers `card_completed` and `card_moved_to_list` automations when applicable.
- `POST /api/tickets/:id/duplicate`: Body `{ "list_id?", "title?", "is_template?" }`. Clones ticket, labels (if same board), checklists, and items. Returns `201 { "id": "..." }`.
- `DELETE /api/tickets/:id`: Permanently deletes ticket and attachment files. Returns `204`.

## Checklists & Items

- `POST /api/tickets/:id/checklists`: Body `{ "name": "..." }`. Returns `201 { "id": "..." }`.
- `PATCH /api/checklists/:id`: Body `{ "name": "..." }`. Returns `{ "ok": true }`.
- `DELETE /api/checklists/:id`: Returns `204`.
- `POST /api/checklists/:id/items`: Body `{ "text": "..." }`. Returns `201 { "id": "..." }`.
- `PATCH /api/items/:id`: Body `{ "text?", "done?", "position?" }`. Returns `{ "ok": true }`.
- `POST /api/items/:id/convert`: Converts checklist item into a new ticket in the parent ticket's list and deletes the item. Returns `201 { "ticket_id": "..." }`.
- `DELETE /api/items/:id`: Returns `204`.

## Attachments

- `POST /api/tickets/:id/attachments?filename=<name>`: Raw binary body (max 25 MB) with `Content-Type` header. Auto-sets `cover_attachment_id` for images if the ticket has no cover. Returns `201` attachment record.
- `GET /api/attachments/:id/file`: Streams file inline for supported types (`image/*`, `application/pdf`, `text/plain`), or as attachment when `?download` is present.
- `DELETE /api/attachments/:id`: Deletes attachment record, clears `cover_attachment_id` if referenced, and removes file from disk. Returns `204`.

## Comments

- `POST /api/tickets/:id/comments`: Body `{ "body": "..." }`. Returns `201` comment.
- `PATCH /api/comments/:id`: Body `{ "body": "..." }`. Returns updated comment.
- `DELETE /api/comments/:id`: Returns `204`.

## Labels

- `POST /api/boards/:id/labels`: Body `{ "name?": "...", "color": "#rrggbb" }`. Returns `201` label.
- `PATCH /api/labels/:id`: Body `{ "name?", "color?" }`. Returns updated label.
- `DELETE /api/labels/:id`: Returns `204`.
- `PUT /api/tickets/:id/labels/:labelId`: Attaches board label to ticket. Returns `{ "ok": true }`.
- `DELETE /api/tickets/:id/labels/:labelId`: Detaches label from ticket. Returns `204`.

## Automations

Valid `trigger_type`: `card_moved_to_list`, `card_created_in_list`, `card_completed`.
Valid `action_type`: `mark_complete`, `mark_incomplete`, `add_label`, `add_checklist`, `add_comment`, `move_to_list`, `set_due_days`.

- `POST /api/boards/:id/automations`: Body `{ "name", "trigger_type", "trigger_value?", "action_type", "action_value?", "enabled?" }`. Returns `201` automation rule.
- `PATCH /api/automations/:id`: Updates rule fields or `enabled` flag. Returns updated rule.
- `DELETE /api/automations/:id`: Returns `204`.

## SPA Deep Links

`GET /`, `GET /b/:boardId`, `GET /c/:ticketId`, and `GET /b/:boardId/c/:ticketId` serve `public/index.html` so deep links and page refreshes resolve client-side.
