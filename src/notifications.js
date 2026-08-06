// Slack (incoming webhook) notifications. Zero-dep: a plain HTTPS POST.
// Alerts are queued in SQLite (notify_queue) and delivered with retries, so a
// down alert born during a network outage — when Slack is unreachable over the
// same dead uplink — is not silently lost. Recovery alerts only fire when
// their down alert actually reached the channel, and a mass outage (every
// monitor down at once = the monitoring host itself lost connectivity)
// collapses into a single message instead of a false alert per service.
import https from 'node:https';
import http from 'node:http';
import * as db from './db.js';

// How long a down alert waits in the queue before its first delivery attempt.
// The wait costs a little latency but buys two things: outages shorter than
// the grace never alert at all, and a monitoring-host outage has time to take
// ALL monitors down so it can be recognized and collapsed into one message.
const GRACE_MS = envSeconds('NOTIFY_GRACE_SEC', 30) * 1000;

// Retry schedule after a failed delivery (base × 1, 2, 4, 10, then flat).
// Items older than MAX_AGE are dropped — a day-old alert is history, not news.
const RETRY_BASE_MS = envSeconds('NOTIFY_RETRY_SEC', 30) * 1000;
const BACKOFF_STEPS = [1, 2, 4, 10];
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function envSeconds(name, fallback) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

function getUrl() {
  return db.getSetting('slack_webhook_url', '') || '';
}

export function isEnabled() {
  return db.getSetting('notify_enabled', '0') === '1' && getUrl().length > 0;
}

function maskUrl(url) {
  try {
    const u = new URL(url);
    return `${u.host}/…${url.slice(-4)}`;
  } catch {
    return '…';
  }
}

// Never returns the full secret URL — only whether it's set and a masked hint.
export function getConfig() {
  const url = getUrl();
  return {
    enabled: db.getSetting('notify_enabled', '0') === '1',
    configured: url.length > 0,
    hint: url ? maskUrl(url) : '',
  };
}

export function setConfig({ enabled, url, clear }) {
  if (clear) db.setSetting('slack_webhook_url', '');
  else if (typeof url === 'string' && url.trim()) db.setSetting('slack_webhook_url', url.trim());
  if (enabled !== undefined) db.setSetting('notify_enabled', enabled ? '1' : '0');
  return getConfig();
}

function postJson(targetUrl, payload) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(targetUrl); } catch { reject(new Error('Invalid webhook URL')); return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') { reject(new Error('Webhook URL must be http(s)')); return; }
    const lib = u.protocol === 'http:' ? http : https;
    const data = JSON.stringify(payload);
    const req = lib.request(u, {
      method: 'POST',
      timeout: 10000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { if (body.length < 2048) body += c; });
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: body.trim() }));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Timed out')); });
    req.on('error', reject);
    req.end(data);
  });
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), rs = s % 60;
  if (m < 60) return rs ? `${m}m ${rs}s` : `${m}m`;
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 24) return rm ? `${h}h ${rm}m` : `${h}h`;
  const d = Math.floor(h / 24), rh = h % 24;
  return rh ? `${d}d ${rh}h` : `${d}d`;
}

function targetLabel(m) {
  return m.type === 'tcp' ? `${m.target}:${m.port}` : m.target;
}

// ---- Transition entry points (called by the scheduler) ----------------------

export function notifyDown(monitor, result) {
  if (!isEnabled() || !monitor.notify) return;
  const text = `🔴 *${monitor.name} is DOWN*\n${String(monitor.type).toUpperCase()} · ${targetLabel(monitor)} · ${result.msg || 'No response'}`;
  db.enqueueNotification(monitor.id, 'down', { text }, GRACE_MS);
  scheduleDrain();
}

export function notifyRecovery(monitor, result, downMs) {
  if (!isEnabled() || !monitor.notify) return;
  const pending = db.pendingDownAlert(monitor.id);
  const state = db.getAlertState(monitor.id);
  db.clearAlertState(monitor.id);
  if (pending) db.deleteNotification(pending.id);

  // Only send a recovery the channel has context for: either its down alert
  // was delivered, or delivery was genuinely attempted and kept failing (then
  // the recovery doubles as the outage report). An outage shorter than the
  // grace (attempts = 0) or one folded into a mass-outage message stays quiet
  // — an unpaired "recovered" alert is exactly the noise this queue prevents.
  const undeliveredTried = !!pending && pending.attempts > 0;
  if (!undeliveredTried && state !== 'delivered') return;

  const dur = downMs ? ` Was down for ${fmtDuration(downMs)}.` : '';
  const late = undeliveredTried ? ' (The down alert could not be delivered while the outage was ongoing.)' : '';
  const text = `🟢 *${monitor.name} recovered*\n${String(monitor.type).toUpperCase()} · ${targetLabel(monitor)}.${dur}${late}`;
  db.enqueueNotification(monitor.id, 'recovery', { text }, 0);
  scheduleDrain();
}

// ---- Delivery loop -----------------------------------------------------------

let drainTimer = null;
let draining = false;

// (Re)arm the timer for the queue's next due item. Cheap to call anytime.
function scheduleDrain() {
  clearTimeout(drainTimer);
  const at = db.nextNotificationAt();
  if (at == null) return;
  drainTimer = setTimeout(() => { drain().catch(() => {}); }, Math.max(0, at - Date.now()) + 25);
  drainTimer.unref?.();
}

// When every active monitor is down at once, the cause is almost certainly the
// monitoring host's own connectivity — not N simultaneous real outages. Fold
// the pending per-monitor down alerts into one 'netdown' message and mark
// those outages suppressed so their recoveries stay quiet too. (If a real
// mass outage unfolds slowly, alerts already delivered stay delivered — only
// still-pending ones are folded.)
function collapseMassOutage() {
  const pending = db.pendingNotifications('down');
  if (!pending.length) return;
  const { total, down } = db.getDownSummary();
  if (total < 2 || down < total) return;

  let since = null;
  for (const item of pending) {
    const s = db.getDownSince(item.monitor_id) ?? item.created_ts;
    if (since == null || s < since) since = s;
    db.setAlertState(item.monitor_id, 'suppressed');
    db.deleteNotification(item.id);
  }
  const existing = db.pendingNotifications('netdown')[0];
  if (existing) {
    const p = JSON.parse(existing.payload);
    db.updateNotificationPayload(existing.id, { since: Math.min(p.since ?? since, since), count: total });
  } else {
    db.enqueueNotification(null, 'netdown', { since, count: total });
  }
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    for (;;) {
      collapseMassOutage();
      const item = db.nextDueNotification(Date.now());
      if (!item) break;

      // Settings may have changed since the item was queued.
      if (!isEnabled()) { db.deleteNotification(item.id); continue; }
      if (Date.now() - item.created_ts > MAX_AGE_MS) {
        console.warn(`[notify] giving up on ${item.kind} alert after 24h of failed deliveries`);
        db.deleteNotification(item.id);
        continue;
      }

      const payload = JSON.parse(item.payload);
      let text = payload.text;
      if (item.kind === 'netdown') {
        // Composed at delivery time: this can only get through once the
        // network is back, so it reads as a report on the whole interruption.
        const dur = payload.since ? ` for ${fmtDuration(Date.now() - payload.since)}` : '';
        text = `⚠️ *Monitoring interrupted* — UptimeZen lost contact with all ${payload.count} monitors${dur}, most likely a network problem on the monitoring host. Per-monitor alerts were suppressed.`;
      }

      let r;
      try {
        r = await postJson(getUrl(), { text });
      } catch (e) {
        r = { ok: false, error: e.message };
      }

      if (r.ok) {
        db.deleteNotification(item.id);
        if (item.kind === 'down') db.setAlertState(item.monitor_id, 'delivered');
        continue;
      }
      if (r.status && r.status < 500) {
        // 4xx = the webhook itself is bad (revoked, malformed) — retrying won't help.
        console.warn(`[notify] ${item.kind} alert rejected (HTTP ${r.status}${r.body ? ': ' + r.body : ''}) — dropping`);
        db.deleteNotification(item.id);
        continue;
      }
      // Transient (network error or 5xx): back off and end this pass — if the
      // webhook is unreachable, the rest of the queue would fail the same way.
      const step = BACKOFF_STEPS[Math.min(item.attempts, BACKOFF_STEPS.length - 1)];
      db.deferNotification(item.id, Date.now() + RETRY_BASE_MS * step);
      console.warn(`[notify] ${item.kind} alert delivery failed (${r.error || 'HTTP ' + r.status}) — will retry`);
      break;
    }
  } finally {
    draining = false;
    scheduleDrain();
  }
}

// Resume any queue left over from before a restart.
export function start() {
  scheduleDrain();
}

export function stop() {
  clearTimeout(drainTimer);
  drainTimer = null;
}

// Used by the "Send test" button. Targets a provided URL or the stored one.
// Deliberately direct (no queue): the user is waiting for the result.
export async function test(url) {
  const target = (typeof url === 'string' && url.trim()) ? url.trim() : getUrl();
  if (!target) return { ok: false, error: 'No webhook URL configured' };
  try {
    const r = await postJson(target, { text: '✅ *UptimeZen test* — your Slack notifications are wired up correctly.' });
    return r.ok ? { ok: true } : { ok: false, error: `Slack returned HTTP ${r.status}${r.body ? ': ' + r.body : ''}` };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
