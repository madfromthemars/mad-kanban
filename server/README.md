# Kanban team server

Sync server for **team boards** in the Mad Kanban Obsidian plugin.
Node 24 + built-in SQLite + WebSocket. One container, one volume.

## Run it on your test server

```sh
cd server
# edit docker-compose.yml: set ADMIN_TOKEN and PUBLIC_URL (e.g. http://10.0.0.5:8787)
docker compose up -d --build        # or: docker-compose up -d --build
curl http://localhost:8787/api/health
```

## Add people

Each person gets their own token. The CLI prints a join string they paste into Obsidian.

```sh
docker compose exec kanban node cli.js add-user "Mad"
docker compose exec kanban node cli.js list-users
docker compose exec kanban node cli.js remove-user <id>
docker compose exec kanban node cli.js list-boards
```

Or over HTTP with the admin token:

```sh
curl -X POST http://host:8787/api/admin/users \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"Alice"}'
```

## In Obsidian

1. Settings → Mad Kanban → **Team** → paste the join string → *Test connection*.
2. Command palette: **Create new team board** or **Open a team board**.
3. On a team card: right-click → **Assign to...**, or click the `+` on the card.
4. Any team card assigned to you shows up on your personal boards, in the list
   with the same name as its team list (fallback list: "Team", configurable).
   Dragging it there moves it on the team board for everyone.
   *Remove from my board* unassigns you; it never deletes the team card.

## Devices

One person can be signed in on many devices. The join link above is the first sign-in;
the plugin then swaps it for a key of its own for that device.

- **Add a device:** Settings → Mad Kanban → *Add a device* shows a QR code (single use,
  10 minutes). It opens `PUBLIC_URL/pair#CODE`, whose *Open in Obsidian* button signs the
  phone in. Pasting that link into the join string field works too.
- **Remove one:** *Your devices* in settings, or a host in Manage team → *Devices*. Only that
  device is signed out. *New link* signs out only what still uses the old join link.
- API: `GET/POST /api/me/devices`, `PATCH/DELETE /api/me/devices/:id`, `POST /api/me/pairing`,
  `POST /api/pair`, `GET/DELETE /api/team/users/:id/devices[/:deviceId]`.

`PUBLIC_URL` should be the https address: pairing links and join strings use it.

### Who still uses the plain address

Each device row keeps `last_transport` (`https` or `plain`) and `last_transport_at`, updated
on its REST calls, live connection and MCP calls. No IP addresses are stored.
A request counts as `https` only when its TCP peer is the reverse proxy named in
`TRUSTED_PROXY` (comma-separated hostnames/IPs; on the VPS `edge`, the Caddy container,
set in `docker-compose.override.yml`) and it carries `X-Forwarded-Proto`/`-Host`. Without
`TRUSTED_PROXY` everything counts as `plain`.

- Owner only: `GET /api/team/devices[?transport=plain|https|unknown]`, plus
  `lastTransport`/`lastTransportAt` in the owner's device lists.
- On the server: `docker exec -w /app kanban-team node cli.js transports plain`
  (`unknown` = not seen since tracking started).

## Boards

Only the owner can delete a board (`DELETE /api/boards/:id`), because it removes every card
on it, including projects other people can't see. Hosts and users get 403.

## History (for reports)

The server keeps a permanent log for "how did this week / month go?" questions (`history.js`):
every card create/move/archive/delete/restore, assignee/due/priority/project/title/checklist
changes and comments, each with the card's title, project and assignees at that moment; plus
daily counts per project and person (`daily_stats`, days in UTC+5, override with
`REPORT_TZ_OFFSET_MIN`). Hosts read it with
`GET /api/history?from=YYYY-MM-DD&to=YYYY-MM-DD[&boardId=]` (default: last 7 days, max 3 years).

## Notes

- Tokens travel in plain text over `http://`. Put it behind HTTPS (Caddy, nginx)
  before using it outside your LAN.
- Every member of the server can see and join every board. There are no per-board
  permissions yet.
- Data lives in the `kanban-data` volume (`/data/kanban.db`). Back that up.
- Tests: `npm install && npm test` (needs Node ≥ 22.13).


## Shared project notes (`notes.js`)

Notes, canvases and attachments in each member's `Team/<project>/` folder. Live editing is
Yjs over binary frames on `/ws`; tree changes over REST:

- `GET /api/docs` → `{docs, projects}` · `GET /api/docs/trash` · `POST /api/docs/ops`
  (`doc.create`, `doc.move`, `doc.delete`, `doc.restore`, `doc.setFile`; all-or-nothing)
- `GET /api/docs/:id/content`, `/versions`, `/versions/:vid` · `POST /api/docs/files` (upload)
- Env: `NOTES_MAX_DOC_BYTES` (10 MB), `NOTES_COMPACT_AFTER` (500), `NOTES_TOUCH_MS` (2000),
  `NOTES_VERSION_EVERY_MS` (10 min). Design: `docs/design/shared-notes.md`.
