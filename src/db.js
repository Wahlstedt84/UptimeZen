// Persistence layer backed by Node's built-in SQLite (node:sqlite).
// No native modules, no external packages.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Status codes used throughout the app.
export const STATUS = {
  DOWN: 0,
  UP: 1,
  DEGRADED: 2, // reachable but slower than the degraded threshold
  PENDING: 3, // created but not checked yet
};

const DB_PATH = process.env.DB_PATH || './data/uptimezen.db';

mkdirSync(dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');
// The rolling-window aggregates below sweep every heartbeat in their range, so
// the whole hot table wants to live in memory. The default 2 MB page cache is
// smaller than the table itself (~5 MB for a month of 5 monitors) and thrashes;
// 16 MB leaves headroom to grow. This is a pure in-process memory hint — it
// changes nothing about what gets stored or when it is flushed to disk.
//
// Deliberately NOT setting mmap_size: it measured 14 us on a 0.56 ms query set
// once the covering index landed, and memory-mapped I/O is the one SQLite knob
// with reliability caveats on virtualised bind mounts (this DB lives on one
// under Docker Desktop). Not worth trading any durability question for 2%.
db.exec('PRAGMA cache_size = -16000;');

db.exec(`
  CREATE TABLE IF NOT EXISTS monitors (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    name               TEXT    NOT NULL,
    type               TEXT    NOT NULL DEFAULT 'http',
    target             TEXT    NOT NULL,
    port               INTEGER,
    method             TEXT    NOT NULL DEFAULT 'GET',
    interval           INTEGER NOT NULL DEFAULT 60,
    timeout            INTEGER NOT NULL DEFAULT 10,
    retries            INTEGER NOT NULL DEFAULT 1,
    expected_status    TEXT    NOT NULL DEFAULT '200-399',
    keyword            TEXT,
    ignore_tls         INTEGER NOT NULL DEFAULT 0,
    degraded_threshold INTEGER,
    group_name         TEXT,
    active             INTEGER NOT NULL DEFAULT 1,
    sort               INTEGER NOT NULL DEFAULT 0,
    created_at         INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS heartbeats (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    status     INTEGER NOT NULL,
    ping       REAL,
    msg        TEXT,
    ts         INTEGER NOT NULL
  );

  -- Covering index: every hot query filters on (monitor_id, ts) and then reads
  -- only status and ping, so carrying those two in the index lets SQLite answer
  -- them from the index alone instead of fetching each matching row.
  CREATE INDEX IF NOT EXISTS idx_hb_cov ON heartbeats (monitor_id, ts, status, ping);

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS notify_queue (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    monitor_id INTEGER REFERENCES monitors(id) ON DELETE CASCADE,
    kind       TEXT    NOT NULL,             -- 'down' | 'recovery' | 'netdown'
    payload    TEXT    NOT NULL,             -- JSON: {text} or {since, count} for netdown
    attempts   INTEGER NOT NULL DEFAULT 0,
    created_ts INTEGER NOT NULL,
    next_ts    INTEGER NOT NULL              -- earliest time to (re)attempt delivery
  );

  CREATE TABLE IF NOT EXISTS alert_state (
    monitor_id INTEGER PRIMARY KEY REFERENCES monitors(id) ON DELETE CASCADE,
    state      TEXT NOT NULL                 -- 'delivered' | 'suppressed'
  );
`);

// ---- Lightweight migrations (bring existing DBs up to date) ----------------
function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
ensureColumn('monitors', 'notify', 'INTEGER NOT NULL DEFAULT 1');

// idx_hb_cov above is a strict superset of the old (monitor_id, ts) index — same
// leading columns, so it serves every lookup the old one did, including the FK
// cascade. Dropping the old one keeps heartbeat inserts maintaining a single
// index (measured ~2% cheaper than carrying both) and saves its disk.
db.exec('DROP INDEX IF EXISTS idx_hb_monitor_ts;');

const MONITOR_COLUMNS = [
  'name', 'type', 'target', 'port', 'method', 'interval', 'timeout',
  'retries', 'expected_status', 'keyword', 'ignore_tls', 'degraded_threshold',
  'group_name', 'active', 'sort',
];

// ---- Monitors -------------------------------------------------------------

const stmtListMonitors = db.prepare('SELECT * FROM monitors ORDER BY sort ASC, id ASC');
const stmtListActive = db.prepare('SELECT * FROM monitors WHERE active = 1 ORDER BY sort ASC, id ASC');
const stmtGetMonitor = db.prepare('SELECT * FROM monitors WHERE id = ?');
const stmtCountMonitors = db.prepare('SELECT COUNT(*) AS n FROM monitors');
const stmtMaxSort = db.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM monitors');

const stmtInsertMonitor = db.prepare(`
  INSERT INTO monitors
    (name, type, target, port, method, interval, timeout, retries,
     expected_status, keyword, ignore_tls, degraded_threshold, group_name,
     active, sort, notify, created_at)
  VALUES
    (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const stmtUpdateMonitor = db.prepare(`
  UPDATE monitors SET
    name = ?, type = ?, target = ?, port = ?, method = ?, interval = ?,
    timeout = ?, retries = ?, expected_status = ?, keyword = ?,
    ignore_tls = ?, degraded_threshold = ?, group_name = ?, active = ?, sort = ?, notify = ?
  WHERE id = ?
`);

const stmtDeleteMonitor = db.prepare('DELETE FROM monitors WHERE id = ?');
const stmtSetActive = db.prepare('UPDATE monitors SET active = ? WHERE id = ?');

export function listMonitors() {
  return stmtListMonitors.all();
}

export function listActiveMonitors() {
  return stmtListActive.all();
}

export function getMonitor(id) {
  return stmtGetMonitor.get(id);
}

export function countMonitors() {
  return stmtCountMonitors.get().n;
}

export function createMonitor(m) {
  const sort = stmtMaxSort.get().m + 1;
  const info = stmtInsertMonitor.run(
    m.name, m.type, m.target, m.port ?? null, m.method ?? 'GET',
    m.interval ?? 60, m.timeout ?? 10, m.retries ?? 1,
    m.expected_status ?? '200-399', m.keyword ?? null,
    m.ignore_tls ? 1 : 0, m.degraded_threshold ?? null, m.group_name ?? null,
    m.active === 0 ? 0 : 1, m.sort ?? sort, m.notify === 0 ? 0 : 1, Date.now(),
  );
  return getMonitor(Number(info.lastInsertRowid));
}

export function updateMonitor(id, m) {
  stmtUpdateMonitor.run(
    m.name, m.type, m.target, m.port ?? null, m.method ?? 'GET',
    m.interval ?? 60, m.timeout ?? 10, m.retries ?? 1,
    m.expected_status ?? '200-399', m.keyword ?? null,
    m.ignore_tls ? 1 : 0, m.degraded_threshold ?? null, m.group_name ?? null,
    m.active === 0 ? 0 : 1, m.sort ?? 0, m.notify === 0 ? 0 : 1, id,
  );
  return getMonitor(id);
}

export function deleteMonitor(id) {
  return stmtDeleteMonitor.run(id).changes > 0;
}

export function setMonitorActive(id, active) {
  stmtSetActive.run(active ? 1 : 0, id);
  return getMonitor(id);
}

const stmtSetOrder = db.prepare('UPDATE monitors SET sort = ?, group_name = ? WHERE id = ?');

// Persist a full reordering. `items` is the desired global order as
// [{ id, group }]; the array index becomes the sort value, and group encodes
// both group membership (cross-group drags) and group order (block position).
export function setMonitorOrder(items) {
  db.exec('BEGIN');
  try {
    items.forEach((it, i) => stmtSetOrder.run(i, it.group ? String(it.group) : null, Number(it.id)));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---- Heartbeats -----------------------------------------------------------

const stmtInsertHeartbeat = db.prepare(
  'INSERT INTO heartbeats (monitor_id, status, ping, msg, ts) VALUES (?, ?, ?, ?, ?)',
);
const stmtRecentHeartbeats = db.prepare(
  'SELECT status, ping, msg, ts FROM heartbeats WHERE monitor_id = ? ORDER BY ts DESC LIMIT ?',
);
const stmtUptime = db.prepare(`
  SELECT
    SUM(CASE WHEN status IN (1, 2) THEN 1 ELSE 0 END) AS up,
    SUM(CASE WHEN status IN (0, 1, 2) THEN 1 ELSE 0 END) AS total
  FROM heartbeats WHERE monitor_id = ? AND ts >= ?
`);
const stmtAvgPing = db.prepare(`
  SELECT AVG(ping) AS avg FROM heartbeats
  WHERE monitor_id = ? AND ts >= ? AND status IN (1, 2) AND ping IS NOT NULL
`);
const stmtPrune = db.prepare('DELETE FROM heartbeats WHERE ts < ?');

export function addHeartbeat(monitorId, status, ping, msg) {
  stmtInsertHeartbeat.run(monitorId, status, ping ?? null, msg ?? null, Date.now());
}

export function getRecentHeartbeats(monitorId, limit = 50) {
  return stmtRecentHeartbeats.all(monitorId, limit).reverse(); // oldest -> newest
}

const stmtLastHeartbeat = db.prepare(
  'SELECT status, ping, msg, ts FROM heartbeats WHERE monitor_id = ? ORDER BY ts DESC LIMIT 1',
);

export function getLastHeartbeat(monitorId) {
  return stmtLastHeartbeat.get(monitorId) || null;
}

// Start (ts) of the current unbroken DOWN streak — call BEFORE inserting the
// recovery heartbeat. Returns null if not currently down.
const stmtDownSince = db.prepare(`
  SELECT MIN(ts) AS start FROM heartbeats
  WHERE monitor_id = ? AND ts > COALESCE(
    (SELECT MAX(ts) FROM heartbeats WHERE monitor_id = ? AND status != 0), 0)
`);

export function getDownSince(monitorId) {
  const r = stmtDownSince.get(monitorId, monitorId);
  return r && r.start != null ? r.start : null;
}

export function getUptime(monitorId, sinceMs) {
  const row = stmtUptime.get(monitorId, sinceMs);
  if (!row || !row.total) return null;
  return (row.up / row.total) * 100;
}

export function getAvgPing(monitorId, sinceMs) {
  const row = stmtAvgPing.get(monitorId, sinceMs);
  return row && row.avg != null ? row.avg : null;
}

export function pruneHeartbeats(retentionDays = 30) {
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  return stmtPrune.run(cutoff).changes;
}

// ---- Detail-page queries --------------------------------------------------

const stmtPingStats = db.prepare(`
  SELECT AVG(ping) AS avg, MIN(ping) AS min, MAX(ping) AS max
  FROM heartbeats
  WHERE monitor_id = ? AND ts >= ? AND status IN (1, 2) AND ping IS NOT NULL
`);

// Aggregate heartbeats into time buckets for the chart. First param is the
// bucket size in ms; integer division groups rows into fixed windows.
const stmtBuckets = db.prepare(`
  SELECT
    CAST(ts / ? AS INTEGER) AS bucket,
    AVG(CASE WHEN status IN (1, 2) THEN ping END) AS avg,
    MIN(CASE WHEN status IN (1, 2) THEN ping END) AS min,
    MAX(CASE WHEN status IN (1, 2) THEN ping END) AS max,
    SUM(CASE WHEN status IN (1, 2) THEN 1 ELSE 0 END) AS up,
    SUM(CASE WHEN status = 0 THEN 1 ELSE 0 END) AS down
  FROM heartbeats
  WHERE monitor_id = ? AND ts >= ?
  GROUP BY bucket
  ORDER BY bucket ASC
`);

// Return only the rows where the up/down state flips — enough to reconstruct
// every incident without pulling the full history.
// `msg` is deliberately left out of the scan: including it forces a table
// fetch for every heartbeat in the range (tens of thousands) just to read the
// few dozen that turn out to be transitions. Scanning status alone stays inside
// idx_hb_cov, and msg is then looked up by rowid for the survivors only.
const stmtIncidentTransitions = db.prepare(`
  WITH marked AS (
    SELECT
      id,
      ts,
      CASE WHEN status = 0 THEN 1 ELSE 0 END AS is_down,
      LAG(CASE WHEN status = 0 THEN 1 ELSE 0 END) OVER (ORDER BY ts) AS prev_down
    FROM heartbeats
    WHERE monitor_id = ? AND ts >= ?
  )
  SELECT ts, (SELECT msg FROM heartbeats h WHERE h.id = marked.id) AS msg, is_down
  FROM marked
  WHERE prev_down IS NULL OR is_down != prev_down
  ORDER BY ts ASC
`);

export function getPingStats(monitorId, sinceMs) {
  const r = stmtPingStats.get(monitorId, sinceMs);
  return { avg: r?.avg ?? null, min: r?.min ?? null, max: r?.max ?? null };
}

export function getHeartbeatBuckets(monitorId, sinceMs, bucketMs) {
  return stmtBuckets.all(bucketMs, monitorId, sinceMs).map((r) => ({
    ts: r.bucket * bucketMs,
    avg: r.avg,
    min: r.min,
    max: r.max,
    up: r.up,
    down: r.down,
  }));
}

export function getIncidents(monitorId, sinceMs, nowMs) {
  const rows = stmtIncidentTransitions.all(monitorId, sinceMs);
  const incidents = [];
  let open = null;
  for (const row of rows) {
    if (row.is_down === 1) {
      if (!open) open = { start: row.ts, reason: row.msg || 'Down' };
    } else if (open) {
      incidents.push({ start: open.start, end: row.ts, reason: open.reason, ongoing: false });
      open = null;
    }
  }
  if (open) incidents.push({ start: open.start, end: nowMs, reason: open.reason, ongoing: true });
  incidents.reverse(); // newest first
  return incidents.map((i) => ({ ...i, durationMs: i.end - i.start }));
}

// ---- Notification queue ----------------------------------------------------
// Outbound alerts are persisted here until delivered, so an alert born during
// a network outage (when the webhook is unreachable too) survives retries and
// even a restart instead of being dropped.

const stmtEnqueueNotify = db.prepare(
  'INSERT INTO notify_queue (monitor_id, kind, payload, attempts, created_ts, next_ts) VALUES (?, ?, ?, 0, ?, ?)',
);
const stmtNextDueNotify = db.prepare(
  'SELECT * FROM notify_queue WHERE next_ts <= ? ORDER BY next_ts ASC, id ASC LIMIT 1',
);
const stmtNextNotifyAt = db.prepare('SELECT MIN(next_ts) AS t FROM notify_queue');
const stmtPendingByKind = db.prepare('SELECT * FROM notify_queue WHERE kind = ? ORDER BY id ASC');
const stmtPendingDownFor = db.prepare(
  "SELECT * FROM notify_queue WHERE kind = 'down' AND monitor_id = ? LIMIT 1",
);
const stmtDeleteNotify = db.prepare('DELETE FROM notify_queue WHERE id = ?');
const stmtDeferNotify = db.prepare(
  'UPDATE notify_queue SET attempts = attempts + 1, next_ts = ? WHERE id = ?',
);
const stmtUpdateNotifyPayload = db.prepare('UPDATE notify_queue SET payload = ? WHERE id = ?');

export function enqueueNotification(monitorId, kind, payload, delayMs = 0) {
  const now = Date.now();
  stmtEnqueueNotify.run(monitorId, kind, JSON.stringify(payload), now, now + delayMs);
}

export function nextDueNotification(now) {
  return stmtNextDueNotify.get(now) || null;
}

// MIN(next_ts) across the queue, or null when it's empty — drives the drain timer.
export function nextNotificationAt() {
  const r = stmtNextNotifyAt.get();
  return r && r.t != null ? r.t : null;
}

export function pendingNotifications(kind) {
  return stmtPendingByKind.all(kind);
}

export function pendingDownAlert(monitorId) {
  return stmtPendingDownFor.get(monitorId) || null;
}

export function deleteNotification(id) {
  stmtDeleteNotify.run(id);
}

export function deferNotification(id, nextTs) {
  stmtDeferNotify.run(nextTs, id);
}

export function updateNotificationPayload(id, payload) {
  stmtUpdateNotifyPayload.run(JSON.stringify(payload), id);
}

// Tracks what the channel was told about a monitor's current outage, so the
// recovery side can stay consistent with it ('delivered' = down alert went
// out, 'suppressed' = folded into a mass-outage message). Cleared on recovery.
const stmtGetAlertState = db.prepare('SELECT state FROM alert_state WHERE monitor_id = ?');
const stmtSetAlertState = db.prepare(
  'INSERT INTO alert_state (monitor_id, state) VALUES (?, ?) ON CONFLICT(monitor_id) DO UPDATE SET state = excluded.state',
);
const stmtClearAlertState = db.prepare('DELETE FROM alert_state WHERE monitor_id = ?');

export function getAlertState(monitorId) {
  const r = stmtGetAlertState.get(monitorId);
  return r ? r.state : null;
}

export function setAlertState(monitorId, state) {
  stmtSetAlertState.run(monitorId, state);
}

export function clearAlertState(monitorId) {
  stmtClearAlertState.run(monitorId);
}

// Latest status across all active monitors, used to spot "everything is down
// at once" — the signature of the monitoring host losing its own network.
// DEGRADED counts as reachable: one slow-but-alive monitor proves connectivity.
const stmtDownSummary = db.prepare(`
  SELECT COUNT(*) AS total, COALESCE(SUM(last_status = 0), 0) AS down FROM (
    SELECT (SELECT status FROM heartbeats h WHERE h.monitor_id = m.id
            ORDER BY h.ts DESC LIMIT 1) AS last_status
    FROM monitors m WHERE m.active = 1
  ) WHERE last_status IS NOT NULL
`);

export function getDownSummary() {
  return stmtDownSummary.get();
}

// ---- Settings -------------------------------------------------------------

const stmtGetSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
const stmtSetSetting = db.prepare(
  'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
);

export function getSetting(key, fallback = null) {
  const row = stmtGetSetting.get(key);
  return row ? row.value : fallback;
}

export function setSetting(key, value) {
  stmtSetSetting.run(key, String(value));
}

// Flush the WAL into the main DB and close cleanly on shutdown. Without this the
// -wal file can grow unbounded and (on flaky bind mounts) lose recent writes.
export function close() {
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* ignore */ }
  try { db.close(); } catch { /* ignore */ }
}

export { db, MONITOR_COLUMNS };
