# ⚡ UptimeZen

A beautiful, self-hosted uptime monitor for your home lab — like Uptime Kuma, but with a clean dashboard built to live on a wall display.

- **Monitor types:** HTTP/HTTPS (status code + keyword + self-signed TLS), TCP port, ICMP ping
- **Glanceable dashboard:** big status tiles, live heartbeat bars (height = response time), uptime %, auto-grouping, fullscreen kiosk mode
- **Status-aware ambient:** the whole background glows calm when everything's healthy and washes amber, then red, the moment something degrades or goes down — a signal you can read from across the room (respects `prefers-reduced-motion`)
- **Instrument-style numerals:** response times, uptime, and the clock are set in a self-hosted monospace (Space Mono) for crisp, jitter-free readouts — still zero dependencies, since it's a bundled font file rather than an npm package
- **Per-monitor detail page:** click any card for a response-time graph (24h/7d/30d), uptime windows, and an incident log
- **Drag-and-drop arrange:** reorder cards and groups — and move cards between groups — right on the dashboard (click the arrange button to toggle)
- **Optional password protection:** set one env var to put a login in front of the dashboard and API
- **Slack notifications:** a message when a monitor goes down or recovers — fires on state changes only, with a per-monitor toggle and a test button
- **Live updates** with a built-in auto-refresh
- **Zero dependencies:** pure Node.js (`node:sqlite`, `node:http`) — nothing to `npm install`, no native builds. The Docker image is tiny and bulletproof.
- **Persists everything** to a single SQLite file you can back up.

## Quick start (Docker)

```bash
docker compose up -d --build
```

Then open **http://localhost:3000** (or `http://<your-server-ip>:3000`).

On first run, the database is empty, so a few example monitors are added automatically. Open the **Manage** panel (gear icon, top right), delete them, and add your own.

> The SQLite database lives in `./data` (mounted as a volume), so your monitors and history survive restarts and rebuilds.

## Deploying to another server (via Docker Hub)

This Mac is arm64; most servers are amd64. Build a **multi-arch** image so it runs
on either, push it to Docker Hub, and pull it on the server.

**On this machine (one time per release):**

```bash
docker login            # your Docker Hub username + an access token
./push.sh wahlstedt     # builds amd64+arm64 and pushes wahlstedt/uptimezen:latest
```

> Create the access token at hub.docker.com → *Account Settings → Personal access
> tokens* (Read/Write). The repo is created automatically on first push.

**On the server (no source code needed — just Docker):**

```bash
mkdir -p uptimezen/data && cd uptimezen
# copy docker-compose.prod.yml here (already points at wahlstedt/uptimezen:latest)
docker compose -f docker-compose.prod.yml up -d
```

Open `http://<server-ip>:3000`. To ship an update later: `./push.sh <user>` again,
then on the server `docker compose -f docker-compose.prod.yml pull && docker compose -f docker-compose.prod.yml up -d`. Your `./data` (monitors + history) is untouched.

> `./push.sh wahlstedt v2` publishes **both** `:latest` and a pinned `:v2` in one build — so every release is current *and* individually rollback-able.

## Adding your home services

Click the **gear icon** → fill the form → **Add monitor**. Examples:

| Service | Type | Target | Notes |
|---|---|---|---|
| Router | `ping` | `192.168.1.1` | |
| NAS share | `tcp` | `192.168.1.10` + port `445` | |
| Home Assistant | `http` | `http://192.168.1.20:8123` | |
| Pi-hole | `http` | `http://192.168.1.30/admin` | add keyword `Pi-hole` |
| Proxmox | `http` | `https://192.168.1.40:8006` | tick **Ignore TLS errors** |

### Bulk import (optional)

To pre-load monitors on the **first** run, copy the example and edit it:

```bash
cp config/monitors.example.json config/monitors.json
```

The file is mounted read-only into the container and imported only when the database is empty.

## Wall display / kiosk mode

- Click the **fullscreen icon** (top right) to go edge-to-edge.
- The cursor auto-hides after a few seconds of inactivity.
- The layout scales up on large screens (TVs / 4K).
- Set a custom **title** and **refresh interval** in the Manage panel under *Dashboard*.

A common setup: a Raspberry Pi or mini-PC running Chromium in kiosk mode pointed at `http://<server>:3000`.

## Configuration

Environment variables (see `docker-compose.yml`):

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `TZ` | `Europe/Stockholm` | Timezone for displayed times |
| `DB_PATH` | `/app/data/uptimezen.db` | SQLite location |
| `RETENTION_DAYS` | `30` | How long heartbeat history is kept |
| `UPTIMEZEN_PASSWORD` | _(unset)_ | Set to require a login. Unset = open (no auth). |
| `UPTIMEZEN_SESSION_DAYS` | `30` | How long a login session stays valid |
| `NOTIFY_GRACE_SEC` | `30` | How long an outage must last before a down alert is sent (shorter blips stay silent) |
| `NOTIFY_RETRY_SEC` | `30` | Base delay before a failed alert delivery is retried (backs off up to 10×) |

### Authentication

By default UptimeZen is **open** — fine for a trusted LAN. To require a login,
set a single shared password:

```yaml
environment:
  - UPTIMEZEN_PASSWORD=your-strong-password
```

Everyone uses the same password; once entered, a signed session cookie keeps you
logged in (default 30 days, survives restarts). Failed logins are rate-limited
(locked for 60s after 5 attempts). There are no per-user accounts or roles — it's
a single gate in front of the whole dashboard and API. For SSO/per-user access,
run it behind a reverse proxy that handles auth.

**Changing the password.** `UPTIMEZEN_PASSWORD` is the *initial* password. After
the first run it's stored (hashed) in the database, and you can change it from
**Configuration → Change password** in the UI — that new password persists across
restarts even though the env var is unchanged. The env var also doubles as a
**reset lever**: if you ever change its *value* and restart, that new value is
re-applied (handy if you forget the UI password). Any password change invalidates
all other existing sessions.

### Notifications (Slack)

Get a Slack message when a monitor goes **down** or **recovers**.

1. In Slack: **api.slack.com/apps → Create New App → From scratch**, then
   **Incoming Webhooks → Activate On → Add New Webhook to Workspace**, pick a
   channel, and copy the webhook URL.
2. In UptimeZen: **Configuration → Notifications (Slack)** → tick **Enable**,
   paste the URL, **Save**, then **Send test** to confirm it lands in the channel.

Alerts fire only on **state changes** — one message when something goes down, one
when it recovers (with the downtime duration) — never on every check. Each monitor
has a **"Send notifications"** toggle (on by default) so you can mute noisy ones.
The webhook URL is stored in the database and only ever shown **masked** in the UI.

Alerting is built to stay honest when the network itself misbehaves:

- **Grace period** — a down alert is sent only if the outage outlasts
  `NOTIFY_GRACE_SEC` (default 30s), so a single dropped check never pages anyone.
- **Guaranteed pairing** — a "recovered" message is only sent when its matching
  down alert was actually delivered (or delivery was attempted and kept failing —
  then the recovery message doubles as the outage report). No more mystery
  green messages for outages you never heard about.
- **Mass-outage collapse** — if *every* monitor goes down at once, that's the
  monitoring host losing its own connectivity, not N real outages. Instead of a
  flood of false alerts you get one "Monitoring interrupted" message once the
  network is back.
- **Persistent delivery queue** — alerts that can't be delivered (Slack
  unreachable, 5xx) are queued in SQLite and retried with backoff for up to 24h,
  surviving restarts. Delivery never affects monitoring itself.

### A note on ICMP ping

Ping uses the system `ping` binary and needs the `NET_RAW` capability, which Docker grants by default — so it works out of the box. If your host hardens the default capability set, uncomment the `cap_add: [NET_RAW]` block in `docker-compose.yml`.

## Running without Docker (dev)

Requires Node.js ≥ 22 (uses the built-in `node:sqlite`).

```bash
npm start
# open http://localhost:3000
```

## REST API

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/monitors` | Full dashboard payload (monitors + summary + config) |
| `POST` | `/api/monitors` | Create a monitor |
| `PUT` | `/api/monitors/:id` | Update a monitor |
| `DELETE` | `/api/monitors/:id` | Delete a monitor + history |
| `POST` | `/api/monitors/:id/pause` \| `/resume` | Pause / resume |
| `POST` | `/api/monitors/:id/check` | Run a check immediately |
| `GET` \| `PUT` | `/api/config` | Dashboard title + refresh interval |
| `GET` | `/api/health` | Health check |

## How it works

```
src/
├── server.js     HTTP server, JSON API, static files, first-run seeding
├── db.js         node:sqlite schema + queries (monitors, heartbeats, settings)
├── checker.js    HTTP / TCP / ping probes with retry + redirect handling
└── scheduler.js  per-monitor self-rescheduling timers + history pruning
public/
├── index.html    dashboard + manage drawer
├── styles.css    dark theme + status-aware ambient glow
├── fonts/        self-hosted Space Mono (OFL) for the data numerals
└── app.js        live polling, keyed rendering, manage UI
```

Each monitor runs on its own timer at its configured interval. Results are stored as "heartbeats"; the dashboard polls `/api/monitors` and renders the latest status, recent heartbeat bars, and rolling uptime.
