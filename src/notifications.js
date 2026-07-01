// Slack (incoming webhook) notifications. Zero-dep: a plain HTTPS POST.
// Fires on down<->recovery transitions only; failures are logged, never thrown.
import https from 'node:https';
import http from 'node:http';
import * as db from './db.js';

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

// Deliver to the configured webhook with one retry on network/5xx errors.
async function deliver(payload) {
  const url = getUrl();
  if (!url) return { ok: false, error: 'No webhook configured' };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await postJson(url, payload);
      if (r.ok || r.status < 500) return r; // don't retry client errors
    } catch (e) {
      if (attempt === 1) return { ok: false, error: e.message };
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ok: false, error: 'delivery failed' };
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

export async function notifyDown(monitor, result) {
  if (!isEnabled() || !monitor.notify) return;
  const text = `🔴 *${monitor.name} is DOWN*\n${String(monitor.type).toUpperCase()} · ${targetLabel(monitor)} · ${result.msg || 'No response'}`;
  const r = await deliver({ text });
  if (!r.ok) console.warn(`[notify] down alert failed for "${monitor.name}": ${r.error || 'HTTP ' + r.status}`);
}

export async function notifyRecovery(monitor, result, downMs) {
  if (!isEnabled() || !monitor.notify) return;
  const dur = downMs ? ` Was down for ${fmtDuration(downMs)}.` : '';
  const text = `🟢 *${monitor.name} recovered*\n${String(monitor.type).toUpperCase()} · ${targetLabel(monitor)}.${dur}`;
  const r = await deliver({ text });
  if (!r.ok) console.warn(`[notify] recovery alert failed for "${monitor.name}": ${r.error || 'HTTP ' + r.status}`);
}

// Used by the "Send test" button. Targets a provided URL or the stored one.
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
