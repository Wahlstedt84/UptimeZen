// UptimeZen HTTP server: serves the dashboard and a small JSON API.
// Zero dependencies — built on node:http and node:fs.
import http from 'node:http';
import { readFile, readFileSync, existsSync, stat } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, extname } from 'node:path';
import { createHash } from 'node:crypto';
import * as db from './db.js';
import * as scheduler from './scheduler.js';
import * as auth from './auth.js';
import * as notifications from './notifications.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 3000);

const DAY = 24 * 60 * 60 * 1000;

// The dashboard's heartbeat bars render a fixed 42 slots (SLOTS in app.js), so
// sending more per monitor only inflates the payload and the scan behind it.
const DASHBOARD_BEATS = 42;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

// ---- Helpers --------------------------------------------------------------

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const VALID_TYPES = new Set(['http', 'tcp', 'ping']);

// Validate + normalize an incoming monitor payload into DB column shape.
function normalizeMonitor(body) {
  const errors = [];
  const name = String(body.name || '').trim();
  const type = String(body.type || 'http').trim().toLowerCase();
  const target = String(body.target || '').trim();

  if (!name) errors.push('Name is required');
  if (!VALID_TYPES.has(type)) errors.push('Type must be one of: http, tcp, ping');
  if (!target) errors.push('Target is required');

  let port = body.port != null && body.port !== '' ? Number(body.port) : null;
  if (type === 'tcp') {
    if (!port || port < 1 || port > 65535) errors.push('TCP monitors need a valid port (1-65535)');
  } else {
    port = port && port >= 1 && port <= 65535 ? port : null;
  }

  const interval = clampInt(body.interval, 60, 5, 86400);
  const timeout = clampInt(body.timeout, 10, 1, 300);
  const retries = clampInt(body.retries, 1, 0, 10);
  const degraded = body.degradedThreshold || body.degraded_threshold;
  const degraded_threshold = degraded ? clampInt(degraded, 0, 1, 600000) : null;

  return {
    errors,
    monitor: {
      name,
      type,
      target,
      port,
      method: String(body.method || 'GET').trim().toUpperCase() || 'GET',
      interval,
      timeout,
      retries,
      expected_status: String(body.expectedStatus || body.expected_status || '200-399').trim() || '200-399',
      keyword: (body.keyword && String(body.keyword).trim()) || null,
      ignore_tls: body.ignoreTls || body.ignore_tls ? 1 : 0,
      degraded_threshold,
      group_name: (body.group || body.group_name) ? String(body.group || body.group_name).trim() : null,
      active: body.active === false || body.active === 0 ? 0 : 1,
      notify: body.notify === false || body.notify === 0 ? 0 : 1,
    },
  };
}

function clampInt(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Build the full dashboard payload in a single call (efficient for polling).
function buildDashboard() {
  const monitors = db.listMonitors();
  const now = Date.now();
  const out = [];
  const summary = { total: 0, up: 0, down: 0, degraded: 0, paused: 0, pending: 0 };
  let uptimeSum = 0;
  let uptimeCount = 0;
  let pingSum = 0;
  let pingCount = 0;

  for (const m of monitors) {
    const heartbeats = db.getRecentHeartbeats(m.id, DASHBOARD_BEATS);
    const latest = heartbeats.length ? heartbeats[heartbeats.length - 1] : null;
    const uptime24h = db.getUptime(m.id, now - DAY);
    const avgPing24h = db.getAvgPing(m.id, now - DAY);

    let effectiveStatus;
    if (!m.active) {
      effectiveStatus = 'paused';
      summary.paused++;
    } else if (!latest) {
      effectiveStatus = 'pending';
      summary.pending++;
    } else if (latest.status === db.STATUS.UP) {
      effectiveStatus = 'up';
      summary.up++;
    } else if (latest.status === db.STATUS.DEGRADED) {
      effectiveStatus = 'degraded';
      summary.degraded++;
    } else {
      effectiveStatus = 'down';
      summary.down++;
    }
    summary.total++;

    if (m.active && uptime24h != null) {
      uptimeSum += uptime24h;
      uptimeCount++;
    }
    if (m.active && avgPing24h != null) {
      pingSum += avgPing24h;
      pingCount++;
    }

    out.push({
      id: m.id,
      name: m.name,
      type: m.type,
      target: m.target,
      port: m.port,
      method: m.method,
      interval: m.interval,
      timeout: m.timeout,
      retries: m.retries,
      expectedStatus: m.expected_status,
      keyword: m.keyword,
      ignoreTls: !!m.ignore_tls,
      degradedThreshold: m.degraded_threshold,
      group: m.group_name,
      active: !!m.active,
      notify: m.notify !== 0,
      status: effectiveStatus,
      ping: latest ? latest.ping : null,
      message: latest ? latest.msg : 'Awaiting first check',
      lastCheck: latest ? latest.ts : null,
      uptime24h,
      avgPing24h,
      heartbeats: heartbeats.map((h) => ({ status: h.status, ping: h.ping, ts: h.ts, msg: h.msg })),
    });
  }

  summary.uptime24h = uptimeCount ? uptimeSum / uptimeCount : null;
  summary.avgPing = pingCount ? pingSum / pingCount : null;

  return {
    serverTime: now,
    config: {
      title: db.getSetting('title', 'UptimeZen'),
      refreshSeconds: Number(db.getSetting('refreshSeconds', '5')),
    },
    summary,
    monitors: out,
  };
}

function effectiveStatus(m, latest) {
  if (!m.active) return 'paused';
  if (!latest) return 'pending';
  if (latest.status === db.STATUS.UP) return 'up';
  if (latest.status === db.STATUS.DEGRADED) return 'degraded';
  return 'down';
}

const RANGES = { '24h': 24, '7d': 168, '30d': 720 };

// Detailed payload for a single monitor: chart buckets, multi-window uptime,
// response-time stats, and the incident log over the selected range.
function buildMonitorDetail(id, rangeKey) {
  const m = db.getMonitor(id);
  const now = Date.now();
  const range = rangeKey in RANGES ? rangeKey : '24h';
  const rangeMs = RANGES[range] * 60 * 60 * 1000;
  const since = now - rangeMs;
  const bucketMs = Math.max(60 * 1000, Math.floor(rangeMs / 120));

  const recent = db.getRecentHeartbeats(id, 1);
  const latest = recent.length ? recent[recent.length - 1] : null;
  const ping = db.getPingStats(id, since);
  const chart = db.getHeartbeatBuckets(id, since, bucketMs);

  return {
    serverTime: now,
    range,
    bucketMs,
    refreshSeconds: Number(db.getSetting('refreshSeconds', '5')),
    monitor: {
      id: m.id, name: m.name, type: m.type, target: m.target, port: m.port,
      method: m.method, interval: m.interval, group: m.group_name, active: !!m.active,
    },
    status: effectiveStatus(m, latest),
    latest: latest ? { status: latest.status, ping: latest.ping, msg: latest.msg, ts: latest.ts } : null,
    uptime: {
      '24h': db.getUptime(id, now - DAY),
      '7d': db.getUptime(id, now - 7 * DAY),
      '30d': db.getUptime(id, now - 30 * DAY),
    },
    ping: { ...ping, current: latest ? latest.ping : null },
    checks: chart.reduce((n, b) => n + b.up + b.down, 0),
    chart,
    incidents: db.getIncidents(id, since, now),
  };
}

// ---- Static files ---------------------------------------------------------

// Assets are held in memory and revalidated against mtime+size on every request,
// so an edited file is still picked up immediately — the same guarantee the old
// no-store header gave. The difference is that an unchanged asset now answers a
// conditional request with an empty 304 instead of resending the body, so a
// wall display reloading the page stops refetching ~130 KB of JS, CSS and fonts.
const staticCache = new Map(); // filePath -> { key, etag, content, type }

function notFound(res) {
  res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
}

// True when the client already holds this exact version. Browsers echo the ETag
// verbatim, but the header is allowed to carry a list.
function etagMatches(header, etag) {
  if (!header) return false;
  return header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
}

function sendAsset(req, res, entry) {
  const headers = {
    'Content-Type': entry.type,
    ETag: entry.etag,
    // no-cache means "revalidate before every use" — not "don't store". The
    // client must still check in, so it can never render a stale asset, but a
    // matching ETag saves the transfer.
    'Cache-Control': 'no-cache',
  };
  if (etagMatches(req.headers['if-none-match'], entry.etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, headers);
  res.end(entry.content);
}

function serveStatic(req, res) {
  let pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (pathname === '/') pathname = '/index.html';
  // Prevent path traversal.
  const filePath = normalize(join(PUBLIC_DIR, pathname));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  stat(filePath, (statErr, st) => {
    if (statErr || !st.isFile()) {
      notFound(res);
      return;
    }
    const key = `${st.mtimeMs}:${st.size}`;
    const cached = staticCache.get(filePath);
    if (cached && cached.key === key) {
      sendAsset(req, res, cached);
      return;
    }
    readFile(filePath, (err, content) => {
      if (err) {
        notFound(res);
        return;
      }
      const entry = {
        key,
        etag: `"${createHash('sha1').update(content).digest('base64url')}"`,
        content,
        type: MIME[extname(filePath)] || 'application/octet-stream',
      };
      staticCache.set(filePath, entry);
      sendAsset(req, res, entry);
    });
  });
}

// ---- Router ---------------------------------------------------------------

async function handleApi(req, res, pathname) {
  const method = req.method;

  // Auth gate: health + the auth endpoints are open; everything else needs a session.
  const isOpen = pathname === '/api/health' || pathname.startsWith('/api/auth/');
  if (!isOpen && !auth.isAuthed(req)) {
    return sendJson(res, 401, { error: 'Authentication required' });
  }

  if (pathname === '/api/auth/status' && method === 'GET') {
    return sendJson(res, 200, { enabled: auth.authEnabled(), authenticated: auth.isAuthed(req) });
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    if (!auth.authEnabled()) return sendJson(res, 400, { error: 'Authentication is not enabled on this server' });
    const ip = clientIp(req);
    const throttle = auth.loginThrottle(ip);
    if (throttle.locked) {
      res.setHeader('Retry-After', String(throttle.retryAfter));
      return sendJson(res, 429, { error: `Too many attempts — wait ${throttle.retryAfter}s and try again` });
    }
    const body = await readBody(req);
    await delay(250); // slow down brute-force attempts
    if (!body.password || !auth.checkPassword(body.password)) {
      auth.recordFail(ip);
      return sendJson(res, 401, { error: 'Incorrect password' });
    }
    auth.recordSuccess(ip);
    res.setHeader('Set-Cookie', auth.cookieHeader(req, auth.issueToken(), auth.SESSION_SECONDS));
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    res.setHeader('Set-Cookie', auth.cookieHeader(req, '', 0));
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/auth/password' && method === 'POST') {
    if (!auth.authEnabled()) return sendJson(res, 400, { error: 'Authentication is not enabled' });
    if (!auth.isAuthed(req)) return sendJson(res, 401, { error: 'Authentication required' });
    const body = await readBody(req);
    if (!auth.checkPassword(body.currentPassword)) {
      return sendJson(res, 403, { error: 'Current password is incorrect' });
    }
    const next = String(body.newPassword ?? '');
    if (next.length < auth.MIN_PASSWORD_LENGTH) {
      return sendJson(res, 400, { error: `New password must be at least ${auth.MIN_PASSWORD_LENGTH} characters` });
    }
    auth.setPassword(next);
    // Re-issue a cookie signed with the new key so this session stays valid.
    res.setHeader('Set-Cookie', auth.cookieHeader(req, auth.issueToken(), auth.SESSION_SECONDS));
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/health' && method === 'GET') {
    return sendJson(res, 200, { ok: true, time: Date.now() });
  }

  if (pathname === '/api/monitors' && method === 'GET') {
    return sendJson(res, 200, buildDashboard());
  }

  if (pathname === '/api/monitors' && method === 'POST') {
    const body = await readBody(req);
    const { errors, monitor } = normalizeMonitor(body);
    if (errors.length) return sendJson(res, 400, { error: errors.join('. ') });
    const created = db.createMonitor(monitor);
    scheduler.sync();
    return sendJson(res, 201, created);
  }

  if (pathname === '/api/monitors/order' && method === 'PUT') {
    const body = await readBody(req);
    if (!Array.isArray(body.order)) return sendJson(res, 400, { error: 'order must be an array' });
    const items = body.order
      .filter((it) => it && it.id != null)
      .map((it) => ({ id: Number(it.id), group: it.group ? String(it.group).trim() : null }));
    db.setMonitorOrder(items);
    return sendJson(res, 200, { ok: true });
  }

  // /api/monitors/:id/detail?range=24h|7d|30d
  const detailMatch = pathname.match(/^\/api\/monitors\/(\d+)\/detail$/);
  if (detailMatch && method === 'GET') {
    const id = Number(detailMatch[1]);
    if (!db.getMonitor(id)) return sendJson(res, 404, { error: 'Monitor not found' });
    const range = new URL(req.url, 'http://x').searchParams.get('range') || '24h';
    return sendJson(res, 200, buildMonitorDetail(id, range));
  }

  // /api/monitors/:id  and sub-actions
  const idMatch = pathname.match(/^\/api\/monitors\/(\d+)(\/(check|pause|resume))?$/);
  if (idMatch) {
    const id = Number(idMatch[1]);
    const action = idMatch[3];
    const existing = db.getMonitor(id);
    if (!existing) return sendJson(res, 404, { error: 'Monitor not found' });

    if (!action && method === 'GET') return sendJson(res, 200, existing);

    if (!action && method === 'PUT') {
      const body = await readBody(req);
      const { errors, monitor } = normalizeMonitor(body);
      if (errors.length) return sendJson(res, 400, { error: errors.join('. ') });
      const updated = db.updateMonitor(id, monitor);
      scheduler.sync();
      return sendJson(res, 200, updated);
    }

    if (!action && method === 'DELETE') {
      db.deleteMonitor(id);
      scheduler.sync();
      return sendJson(res, 200, { ok: true });
    }

    if (action === 'pause' && method === 'POST') {
      const m = db.setMonitorActive(id, false);
      scheduler.sync();
      return sendJson(res, 200, m);
    }

    if (action === 'resume' && method === 'POST') {
      const m = db.setMonitorActive(id, true);
      scheduler.sync();
      return sendJson(res, 200, m);
    }

    if (action === 'check' && method === 'POST') {
      const result = await scheduler.runNow(id);
      return sendJson(res, 200, result || { error: 'Check failed' });
    }
  }

  if (pathname === '/api/config' && method === 'GET') {
    return sendJson(res, 200, {
      title: db.getSetting('title', 'UptimeZen'),
      refreshSeconds: Number(db.getSetting('refreshSeconds', '5')),
    });
  }

  if (pathname === '/api/config' && method === 'PUT') {
    const body = await readBody(req);
    if (typeof body.title === 'string' && body.title.trim()) db.setSetting('title', body.title.trim().slice(0, 60));
    if (body.refreshSeconds != null) db.setSetting('refreshSeconds', String(clampInt(body.refreshSeconds, 5, 2, 300)));
    return sendJson(res, 200, {
      title: db.getSetting('title', 'UptimeZen'),
      refreshSeconds: Number(db.getSetting('refreshSeconds', '5')),
    });
  }

  if (pathname === '/api/notifications' && method === 'GET') {
    return sendJson(res, 200, notifications.getConfig());
  }

  if (pathname === '/api/notifications' && method === 'PUT') {
    const body = await readBody(req);
    return sendJson(res, 200, notifications.setConfig({
      enabled: body.enabled,
      url: body.url,
      clear: body.clear === true,
    }));
  }

  if (pathname === '/api/notifications/test' && method === 'POST') {
    const body = await readBody(req);
    return sendJson(res, 200, await notifications.test(body.url));
  }

  return sendJson(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://x').pathname;
  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname).catch((err) => {
      sendJson(res, 400, { error: err.message || 'Request failed' });
    });
    return;
  }
  serveStatic(req, res);
});

// ---- First-run seeding ----------------------------------------------------

function seedIfEmpty() {
  if (db.countMonitors() > 0) return;

  const configPath = process.env.MONITORS_CONFIG || join(__dirname, '..', 'config', 'monitors.json');
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : parsed.monitors || [];
      let n = 0;
      for (const raw of list) {
        const { errors, monitor } = normalizeMonitor(raw);
        if (!errors.length) {
          db.createMonitor(monitor);
          n++;
        }
      }
      if (n > 0) {
        console.log(`[seed] Imported ${n} monitor(s) from ${configPath}`);
        return;
      }
    } catch (err) {
      console.warn(`[seed] Failed to read ${configPath}: ${err.message}`);
    }
  }

  // No config — seed a few public examples so the dashboard isn't empty.
  // Edit or delete these from the Manage panel and add your own.
  const examples = [
    { name: 'Cloudflare DNS', type: 'ping', target: '1.1.1.1', interval: 30, group: 'Examples' },
    { name: 'Google', type: 'http', target: 'https://www.google.com', interval: 60, group: 'Examples' },
    { name: 'GitHub', type: 'http', target: 'https://github.com', interval: 60, group: 'Examples' },
    { name: 'Cloudflare HTTPS', type: 'tcp', target: '1.1.1.1', port: 443, interval: 60, group: 'Examples' },
  ];
  for (const raw of examples) {
    const { monitor } = normalizeMonitor(raw);
    db.createMonitor(monitor);
  }
  console.log('[seed] Database empty — added example monitors. Edit them from the Manage panel.');
}

seedIfEmpty();
auth.initAuth();
scheduler.start();
notifications.start(); // resume any alert queue left over from before a restart

server.listen(PORT, () => {
  console.log(`\n  UptimeZen running on http://0.0.0.0:${PORT}\n`);
});

let closed = false;
function shutdown() {
  scheduler.stop();
  notifications.stop();
  const done = () => {
    if (!closed) { closed = true; db.close(); }
    process.exit(0);
  };
  server.close(done);
  setTimeout(done, 2000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
