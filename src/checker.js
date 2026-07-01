// The check engine. Given a monitor, performs the appropriate probe and returns
// { status, ping, msg }. Pure Node built-ins — http(s), net, child_process.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { STATUS } from './db.js';

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 512 * 1024; // cap body read for keyword checks

// Parse an expected-status spec like "200-299", "200,301,302", "2xx" into a
// predicate. Defaults to 200-399 on anything unparseable.
function statusMatcher(spec) {
  if (!spec || !String(spec).trim()) return (c) => c >= 200 && c < 400;
  const parts = String(spec).split(',').map((s) => s.trim()).filter(Boolean);
  const ranges = [];
  for (const p of parts) {
    let m;
    if ((m = p.match(/^(\d{3})\s*-\s*(\d{3})$/))) {
      ranges.push([+m[1], +m[2]]);
    } else if ((m = p.match(/^([1-5])xx$/i))) {
      const base = +m[1] * 100;
      ranges.push([base, base + 99]);
    } else if ((m = p.match(/^(\d{3})$/))) {
      ranges.push([+m[1], +m[1]]);
    }
  }
  if (!ranges.length) return (c) => c >= 200 && c < 400;
  return (c) => ranges.some(([lo, hi]) => c >= lo && c <= hi);
}

function gradeUp(monitor, ping) {
  if (monitor.degraded_threshold && ping != null && ping > monitor.degraded_threshold) {
    return STATUS.DEGRADED;
  }
  return STATUS.UP;
}

// ---- HTTP / HTTPS ---------------------------------------------------------

function httpProbe(monitor, urlStr, redirectsLeft, started) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch {
      resolve({ status: STATUS.DOWN, ping: null, msg: `Invalid URL: ${urlStr}` });
      return;
    }

    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const timeoutMs = (monitor.timeout || 10) * 1000;
    const matcher = statusMatcher(monitor.expected_status);
    const needBody = !!(monitor.keyword && monitor.keyword.trim());

    const req = lib.request(
      url,
      {
        method: monitor.method || 'GET',
        timeout: timeoutMs,
        rejectUnauthorized: !monitor.ignore_tls,
        headers: {
          'User-Agent': 'UptimeZen/1.0 (+https://github.com/uptimezen)',
          Accept: '*/*',
        },
      },
      (res) => {
        const code = res.statusCode || 0;

        // Follow redirects (unless the spec explicitly wants the 3xx).
        if (code >= 300 && code < 400 && res.headers.location && redirectsLeft > 0 && !matcher(code)) {
          res.resume(); // drain
          const next = new URL(res.headers.location, url).toString();
          resolve(httpProbe(monitor, next, redirectsLeft - 1, started));
          return;
        }

        let body = '';
        let bytes = 0;
        const finish = () => {
          const ping = Math.round((performance.now() - started) * 10) / 10;
          const codeOk = matcher(code);
          if (!codeOk) {
            resolve({ status: STATUS.DOWN, ping, msg: `HTTP ${code}` });
            return;
          }
          if (needBody && !body.includes(monitor.keyword)) {
            resolve({ status: STATUS.DOWN, ping, msg: `HTTP ${code}, keyword not found` });
            return;
          }
          resolve({ status: gradeUp(monitor, ping), ping, msg: `HTTP ${code}` });
        };

        if (needBody) {
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            bytes += Buffer.byteLength(chunk);
            if (bytes <= MAX_BODY_BYTES) body += chunk;
          });
          res.on('end', finish);
          res.on('error', () => finish());
        } else {
          res.resume(); // discard body, but wait for response headers timing
          finish();
        }
      },
    );

    req.on('timeout', () => {
      req.destroy();
      resolve({ status: STATUS.DOWN, ping: null, msg: `Timed out after ${monitor.timeout || 10}s` });
    });
    req.on('error', (err) => {
      resolve({ status: STATUS.DOWN, ping: null, msg: err.code || err.message || 'Request failed' });
    });
    req.end();
  });
}

function checkHttp(monitor) {
  let target = monitor.target.trim();
  if (!/^https?:\/\//i.test(target)) target = `http://${target}`;
  return httpProbe(monitor, target, MAX_REDIRECTS, performance.now());
}

// ---- TCP ------------------------------------------------------------------

function checkTcp(monitor) {
  return new Promise((resolve) => {
    const port = Number(monitor.port);
    if (!port) {
      resolve({ status: STATUS.DOWN, ping: null, msg: 'No port configured' });
      return;
    }
    const host = monitor.target.trim().replace(/^\w+:\/\//, '').replace(/[:/].*$/, '');
    const timeoutMs = (monitor.timeout || 10) * 1000;
    const started = performance.now();
    const socket = new net.Socket();
    let settled = false;

    const done = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      const ping = Math.round((performance.now() - started) * 10) / 10;
      done({ status: gradeUp(monitor, ping), ping, msg: `Connected to ${host}:${port}` });
    });
    socket.once('timeout', () => done({ status: STATUS.DOWN, ping: null, msg: `Timed out after ${monitor.timeout || 10}s` }));
    socket.once('error', (err) => done({ status: STATUS.DOWN, ping: null, msg: err.code || err.message || 'Connection failed' }));
    socket.connect(port, host);
  });
}

// ---- ICMP ping ------------------------------------------------------------

function checkPing(monitor) {
  return new Promise((resolve) => {
    const host = monitor.target.trim().replace(/^\w+:\/\//, '').replace(/[:/].*$/, '');
    const timeoutSec = Math.max(1, Math.round(monitor.timeout || 5));
    const isMac = process.platform === 'darwin';
    // execFile (no shell) — host is passed as a discrete arg, so no injection.
    const args = isMac
      ? ['-c', '1', '-t', String(timeoutSec), host]
      : ['-n', '-c', '1', '-w', String(timeoutSec), host];

    execFile('ping', args, { timeout: (timeoutSec + 2) * 1000 }, (err, stdout) => {
      const match = stdout && stdout.match(/time[=<]\s*([\d.]+)\s*ms/i);
      if (match) {
        const ping = Math.round(parseFloat(match[1]) * 10) / 10;
        resolve({ status: gradeUp(monitor, ping), ping, msg: `Reply in ${ping} ms` });
        return;
      }
      if (err && err.killed) {
        resolve({ status: STATUS.DOWN, ping: null, msg: `Timed out after ${timeoutSec}s` });
        return;
      }
      // 100% packet loss / unknown host etc.
      const reason = /unknown host|name or service not known|cannot resolve/i.test(stdout || '')
        ? 'Host not found'
        : 'No reply (100% packet loss)';
      resolve({ status: STATUS.DOWN, ping: null, msg: reason });
    });
  });
}

// ---- Dispatch + retry -----------------------------------------------------

function runOnce(monitor) {
  switch (monitor.type) {
    case 'http': return checkHttp(monitor);
    case 'tcp': return checkTcp(monitor);
    case 'ping': return checkPing(monitor);
    default: return Promise.resolve({ status: STATUS.DOWN, ping: null, msg: `Unknown type: ${monitor.type}` });
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// Runs the probe, retrying transient failures up to `retries` extra times so a
// single dropped packet doesn't flap the dashboard red.
export async function check(monitor) {
  const attempts = Math.max(0, Number(monitor.retries ?? 0)) + 1;
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      last = await runOnce(monitor);
    } catch (err) {
      last = { status: STATUS.DOWN, ping: null, msg: err.message || String(err) };
    }
    if (last.status === STATUS.UP || last.status === STATUS.DEGRADED) return last;
    if (i < attempts - 1) await delay(800);
  }
  return last;
}
