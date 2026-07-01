// Optional single-password authentication.
//
// The password is stored in the DB as a scrypt hash so it can be changed at
// runtime from the settings page. UPTIMEZEN_PASSWORD is the INITIAL password and
// a reset lever: on startup, if its value differs from the last-applied marker
// it is (re)applied; if unchanged, a UI-set password persists. With no env var
// and no stored credential, auth is disabled (open) — backward compatible.
//
// Sessions are stateless signed cookies (HMAC over an expiry). The signing key
// is derived from a persisted per-install secret AND the stored credential, so
// cookies survive restarts but any password change invalidates old sessions.
import crypto from 'node:crypto';
import * as db from './db.js';

const ENV_PASSWORD = process.env.UPTIMEZEN_PASSWORD || '';
const SESSION_DAYS = Number(process.env.UPTIMEZEN_SESSION_DAYS || 30);

export const COOKIE = 'uz_session';
export const SESSION_SECONDS = Math.max(1, SESSION_DAYS) * 24 * 60 * 60;
export const MIN_PASSWORD_LENGTH = 6;

const sha256hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function verifyHash(pw, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [saltHex, hashHex] = stored.split(':');
  let expected;
  try { expected = Buffer.from(hashHex, 'hex'); } catch { return false; }
  const actual = crypto.scryptSync(String(pw ?? ''), Buffer.from(saltHex, 'hex'), expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Seed/reset the stored credential from the env var (see file header).
export function initAuth() {
  if (!ENV_PASSWORD) return;
  const marker = sha256hex(ENV_PASSWORD);
  if (db.getSetting('auth_env_marker') !== marker) {
    db.setSetting('auth_cred', hashPassword(ENV_PASSWORD));
    db.setSetting('auth_env_marker', marker);
  }
}

export function authEnabled() {
  return !!db.getSetting('auth_cred');
}

export function checkPassword(input) {
  return verifyHash(input, db.getSetting('auth_cred'));
}

export function setPassword(newPw) {
  db.setSetting('auth_cred', hashPassword(newPw));
}

let cachedSecret = null;
function getSecret() {
  if (cachedSecret) return cachedSecret;
  let s = db.getSetting('auth_secret');
  if (!s) {
    s = crypto.randomBytes(32).toString('hex');
    db.setSetting('auth_secret', s);
  }
  cachedSecret = s;
  return s;
}

// Key is bound to the stored credential, so changing the password rotates it
// and invalidates every existing session cookie.
function signingKey() {
  const cred = db.getSetting('auth_cred') || '';
  return crypto.createHmac('sha256', getSecret()).update(cred).digest();
}

export function issueToken() {
  const payload = String(Date.now() + SESSION_SECONDS * 1000);
  const sig = crypto.createHmac('sha256', signingKey()).update(payload).digest('hex');
  return `${Buffer.from(payload).toString('base64url')}.${sig}`;
}

export function verifyToken(token) {
  if (!token || !token.includes('.')) return false;
  const [p64, sig] = token.split('.');
  let payload;
  try { payload = Buffer.from(p64, 'base64url').toString('utf8'); } catch { return false; }
  const exp = Number(payload);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = crypto.createHmac('sha256', signingKey()).update(payload).digest('hex');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export function isAuthed(req) {
  if (!authEnabled()) return true;
  return verifyToken(parseCookies(req)[COOKIE]);
}

export function cookieHeader(req, token, maxAgeSec) {
  const https = req.headers['x-forwarded-proto'] === 'https' || req.socket?.encrypted;
  const parts = [`${COOKIE}=${token}`, 'HttpOnly', 'SameSite=Lax', 'Path=/', `Max-Age=${maxAgeSec}`];
  if (https) parts.push('Secure');
  return parts.join('; ');
}

// ---- Brute-force throttle (in-memory, per IP) ----------------------------
const attempts = new Map(); // ip -> { count, lockUntil }

export function loginThrottle(ip) {
  const rec = attempts.get(ip);
  if (rec && rec.lockUntil > Date.now()) {
    return { locked: true, retryAfter: Math.ceil((rec.lockUntil - Date.now()) / 1000) };
  }
  return { locked: false };
}

export function recordFail(ip) {
  const rec = attempts.get(ip) || { count: 0, lockUntil: 0 };
  rec.count += 1;
  if (rec.count >= 5) {
    rec.lockUntil = Date.now() + 60 * 1000;
    rec.count = 0;
  }
  attempts.set(ip, rec);
}

export function recordSuccess(ip) {
  attempts.delete(ip);
}
