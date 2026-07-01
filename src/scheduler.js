// Schedules recurring checks for every active monitor. Uses a self-rescheduling
// timer per monitor (instead of setInterval) so a slow check never overlaps the
// next one. Call sync() after any monitor change to reconcile the timers.
import { check } from './checker.js';
import * as db from './db.js';
import * as notifications from './notifications.js';

const timers = new Map(); // monitorId -> { monitor, timeout }
let pruneTimer = null;

async function runTick(entry) {
  const monitor = entry.monitor;
  let result;
  try {
    result = await check(monitor);
  } catch (err) {
    result = { status: db.STATUS.DOWN, ping: null, msg: err.message || 'Check error' };
  }

  // Detect a down<->up transition BEFORE recording the new heartbeat so we can
  // fire a notification only when the state actually changes.
  // No prior heartbeat → treat as "was up", so a monitor that's broken from its
  // very first check still alerts. After a restart `prev` is the real last state
  // from the DB, so we never double-alert.
  const prev = db.getLastHeartbeat(monitor.id);
  const prevDown = prev ? prev.status === db.STATUS.DOWN : false;
  const nowDown = result.status === db.STATUS.DOWN;
  const downSince = prevDown && !nowDown ? db.getDownSince(monitor.id) : null;

  db.addHeartbeat(monitor.id, result.status, result.ping, result.msg);

  if (prevDown !== nowDown) {
    if (nowDown) notifications.notifyDown(monitor, result).catch(() => {});
    else notifications.notifyRecovery(monitor, result, downSince ? Date.now() - downSince : null).catch(() => {});
  }

  // Reschedule only if this monitor is still managed by us.
  if (timers.get(monitor.id) === entry) {
    const intervalMs = Math.max(5, entry.monitor.interval || 60) * 1000;
    entry.timeout = setTimeout(() => runTick(entry), intervalMs);
  }
}

function scheduleMonitor(monitor, initialDelay) {
  const entry = { monitor, timeout: null };
  timers.set(monitor.id, entry);
  entry.timeout = setTimeout(() => runTick(entry), initialDelay);
}

// Reconcile running timers with the set of active monitors in the DB.
export function sync() {
  const active = db.listActiveMonitors();
  const activeIds = new Set(active.map((m) => m.id));

  // Drop timers for monitors that were deleted or paused.
  for (const [id, entry] of timers) {
    if (!activeIds.has(id)) {
      clearTimeout(entry.timeout);
      timers.delete(id);
    }
  }

  // Add timers for new monitors; refresh config for existing ones.
  let stagger = 0;
  for (const monitor of active) {
    const existing = timers.get(monitor.id);
    if (existing) {
      existing.monitor = monitor; // new interval/config applies next tick
    } else {
      // Stagger first runs slightly so we don't fire everything at once.
      scheduleMonitor(monitor, 200 + stagger);
      stagger += 150;
    }
  }
}

// Immediately run a one-off check (used by the "Test now" button) and persist it.
export async function runNow(monitorId) {
  const monitor = db.getMonitor(monitorId);
  if (!monitor) return null;
  const result = await check(monitor);
  db.addHeartbeat(monitor.id, result.status, result.ping, result.msg);
  return result;
}

export function start() {
  sync();
  // Prune old heartbeats hourly so the DB stays small.
  const RETENTION_DAYS = Number(process.env.RETENTION_DAYS || 30);
  db.pruneHeartbeats(RETENTION_DAYS);
  pruneTimer = setInterval(() => db.pruneHeartbeats(RETENTION_DAYS), 60 * 60 * 1000);
  pruneTimer.unref?.();
}

export function stop() {
  for (const entry of timers.values()) clearTimeout(entry.timeout);
  timers.clear();
  if (pruneTimer) clearInterval(pruneTimer);
}
