# ⚡ UptimeZen

**A beautiful, self-hosted uptime monitor for your home lab — like Uptime Kuma, but with a clean dashboard built to live on a wall display.**

![architecture](https://img.shields.io/badge/arch-amd64%20%7C%20arm64-blue)
![base](https://img.shields.io/badge/base-node%3A24--bookworm--slim-green)
![deps](https://img.shields.io/badge/runtime%20deps-zero-success)

---

## What is UptimeZen?

UptimeZen continuously checks your servers and services and shows their status on a
glanceable, dark dashboard designed to be left running on a screen. It's a single,
tiny container with **zero runtime dependencies** — built entirely on Node.js
built-ins (`node:sqlite`, `node:http`), so there's nothing to compile and nothing
to install.

### Features

- **Three check types** — HTTP/HTTPS (status code + keyword + self-signed TLS), TCP port, and ICMP ping
- **Glanceable dashboard** — big status tiles, live heartbeat bars (bar height = response time), rolling uptime %, automatic grouping
- **Status-aware ambient** — the whole background glows calm when everything's healthy and washes amber, then red, the moment something degrades or goes down — a signal you can read from across the room (respects `prefers-reduced-motion`)
- **Instrument-style numerals** — response times, uptime, and the clock are set in a self-hosted monospace (Space Mono) for crisp, jitter-free readouts — still zero dependencies
- **Per-monitor detail page** — click any card for a response-time graph (24h/7d/30d), multi-window uptime, and an incident log
- **Drag-and-drop arrange** — reorder cards and groups (and move cards between groups) directly on the dashboard
- **Optional password protection** — one env var puts a login in front of the dashboard + API
- **Slack notifications** — a message when a monitor goes down or recovers (state-change only, per-monitor toggle, test button)
- **Built for wall displays** — fullscreen kiosk mode, auto-hiding cursor, scales up on TVs/4K, live updates with no flicker
- **Full config UI** — add, edit, pause, test, and delete monitors from the browser; no YAML required
- **Persists to a single SQLite file** you can back up
- **Multi-architecture** — runs on `linux/amd64` and `linux/arm64` (x86 mini-PCs *and* Raspberry Pi)
- **Tiny & self-contained** — ~80 MB image, no external services, no database container

---

## Quick start

### docker run

```bash
docker run -d \
  --name uptimezen \
  --restart unless-stopped \
  -p 3000:3000 \
  -v "$(pwd)/data:/app/data" \
  -e TZ=Europe/Stockholm \
  wahlstedt/uptimezen:latest
```

Then open **http://localhost:3000** (or `http://<server-ip>:3000`).

### docker compose

```yaml
services:
  uptimezen:
    image: wahlstedt/uptimezen:latest
    container_name: uptimezen
    restart: unless-stopped
    pull_policy: always
    ports:
      - "3000:3000"
    environment:
      - TZ=Europe/Stockholm
    volumes:
      - ./data:/app/data       # monitors + history live here — back this up
      # - ./config:/app/config:ro   # optional first-run bulk import
```

```bash
docker compose up -d
```

On first run the database is empty, so a few **example monitors** are added so you
can see it working. Open the **gear icon**, delete them, and add your own.

---

## Using the dashboard

Everything is driven from the top-bar buttons and the cards themselves:

- **Add & manage monitors** — the **⚙ gear** opens a full configuration page: add/edit
  HTTP, TCP, or ping checks with all options (intervals, timeouts, expected status,
  keyword match, self-signed TLS, retries, "degraded over X ms"), plus the dashboard
  title and refresh interval.
- **Monitor detail** — **click any card** to open its detail page: a response-time
  graph over **24h / 7d / 30d**, uptime for each window, min/avg/max response, and an
  **incident log** (every down period with duration and the failure reason).
- **Rearrange** — the **arrange button** toggles drag-and-drop: reorder cards, reorder
  groups, and drag cards between groups. Your layout is saved automatically. (Mouse
  only; the live dashboard stays locked otherwise so it can't be nudged on a wall.)
- **Wall / kiosk mode** — the **fullscreen button** goes edge-to-edge; the cursor
  auto-hides and the layout scales up on TVs and 4K screens.
- **Sign in & password** — if a password is configured you get a login screen;
  once in, you can change it any time from **Configuration → Change password**.
- **Notifications** — wire up a Slack webhook under **Configuration → Notifications**
  to get alerts when monitors go down or recover.

---

## Notifications (Slack)

Get a Slack message when a monitor goes **down** or **recovers**:

1. In Slack, create an app with an **Incoming Webhook** for your channel and copy
   the webhook URL (api.slack.com/apps → Incoming Webhooks).
2. In UptimeZen: **Configuration → Notifications (Slack)** → enable, paste the URL,
   **Save**, and **Send test**.

Alerts fire on **state changes only** (one down, one recovery with downtime
duration) — never every check. Each monitor has a per-monitor toggle, and the
webhook URL is shown only masked in the UI. Zero extra dependencies — it's a plain
HTTPS POST.

Alerting stays honest when the network itself misbehaves: down alerts wait out a
short grace period (`NOTIFY_GRACE_SEC`, default 30s) so single blips stay silent;
recoveries are only sent when their down alert was actually delivered; if *every*
monitor goes down at once (= the monitoring host lost its own connectivity) the
flood collapses into one "Monitoring interrupted" message; and undeliverable
alerts are queued in SQLite and retried with backoff for up to 24h, surviving
restarts.

---

## Authentication

UptimeZen is **open by default** (fine on a trusted LAN). Set `UPTIMEZEN_PASSWORD`
to require a single shared password:

```yaml
environment:
  - UPTIMEZEN_PASSWORD=your-strong-password
```

- A signed session cookie keeps you logged in (default 30 days, survives restarts;
  configurable via `UPTIMEZEN_SESSION_DAYS`). Failed logins are rate-limited
  (locked 60s after 5 attempts).
- `UPTIMEZEN_PASSWORD` is the **initial** password. After the first run it's stored
  (hashed) in the database and can be changed from **Configuration → Change
  password** — the new password persists across restarts even though the env var is
  unchanged. Changing the env var's *value* and restarting re-applies it (a handy
  reset lever).
- It's a single gate — no per-user accounts or roles. For SSO/per-user access, run
  it behind a reverse proxy that handles auth, and don't expose it to the internet
  without TLS.

---

## Supported tags

| Tag | Description |
|---|---|
| `latest` | Latest stable build |
| `vX` / `vX.Y` | Pinned version, recommended for production so you can roll back |

All tags are multi-arch manifests (`linux/amd64`, `linux/arm64`); Docker pulls the
right architecture for your host automatically.

---

## Configuration

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port inside the container |
| `TZ` | `UTC` | Timezone for displayed times (e.g. `Europe/Stockholm`) |
| `DB_PATH` | `/app/data/uptimezen.db` | SQLite database location |
| `RETENTION_DAYS` | `30` | How long heartbeat history is kept |
| `UPTIMEZEN_PASSWORD` | _(unset)_ | Set to require a login. Unset = open (no auth). |
| `UPTIMEZEN_SESSION_DAYS` | `30` | How long a login session stays valid |
| `NOTIFY_GRACE_SEC` | `30` | How long an outage must last before a down alert is sent (shorter blips stay silent) |
| `NOTIFY_RETRY_SEC` | `30` | Base delay before a failed alert delivery is retried (backs off up to 10×) |

### Volumes

| Path | Purpose |
|---|---|
| `/app/data` | **Required for persistence.** Holds the SQLite database (monitors + history). |
| `/app/config` | *Optional, read-only.* Drop a `monitors.json` here to bulk-import on first run. |

### Ports

| Port | Purpose |
|---|---|
| `3000` | Web dashboard + JSON API |

### Healthcheck

The image ships with a built-in `HEALTHCHECK` hitting `/api/health`, so
`docker ps` and orchestrators report container health out of the box.

---

## A note on ICMP ping

Ping checks use the system `ping` binary, which needs the `NET_RAW` capability.
**Docker grants `NET_RAW` by default, so ping works out of the box.** If your host
hardens the default capability set, add:

```yaml
    cap_add:
      - NET_RAW
```

---

## Updating

Your data lives in the `./data` volume on the host, so upgrades never touch it:

```bash
docker compose pull
docker compose up -d
```

(Avoid `docker compose down -v` — the `-v` would delete the data volume.)

---

## Backup

Everything is in one SQLite database. To back it up, copy the data directory:

```bash
cp -r data data.bak-$(date +%F)
```

For a guaranteed-consistent copy, briefly stop the container first.

---

## Tech & security notes

- Base image: `node:24-bookworm-slim`
- Zero runtime npm dependencies (Node built-ins only)
- **Authentication is optional** — set `UPTIMEZEN_PASSWORD` to require a login
  (single shared password, signed session cookie, rate-limited). Left unset, the
  dashboard is open, which is fine on a trusted LAN.
- Even with a password set, don't expose port `3000` directly to the internet
  without TLS — put it behind a reverse proxy (or a VPN) for anything off-LAN.
