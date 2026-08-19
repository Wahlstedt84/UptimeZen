/* ===== UptimeZen dashboard client ===== */
'use strict';

const state = {
  data: null,
  refreshSeconds: 5,
  pollTimer: null,
  online: true,
  editingId: null,
  paused: false, // true while the login overlay is up
  authEnabled: false,
  detail: { id: null, range: '24h', timer: null, data: null },
};

const cardEls = new Map(); // monitorId -> dashboard card element
const sectionEls = new Map(); // group name -> { root, title, count, grid }
const rowEls = new Map(); // monitorId -> config list row element
let summaryRefs = null;

// Drag-and-drop "arrange mode" state
let arranging = false;
let draggedEl = null;
let draggedType = null;

const $ = (sel) => document.querySelector(sel);

// ---- DOM patch helpers (in-place updates → no flashing) -------------------

function setText(node, text) {
  // Mutate the existing text node in place rather than reassigning textContent
  // (which would replace the child node and churn the DOM on every update).
  const first = node.firstChild;
  if (first && first.nodeType === 3 && node.childNodes.length === 1) {
    if (first.data !== text) first.data = text;
  } else if (node.textContent !== text) {
    node.textContent = text;
  }
}
function setClass(node, cls) {
  if (node.className !== cls) node.className = cls;
}
function setAttr(node, name, val) {
  if ((node.getAttribute(name) || '') !== val) node.setAttribute(name, val);
}
function setAmbient(kind) {
  // Drives the full-screen ambient glow (see .ambient in styles.css).
  if (document.body.dataset.ambient !== kind) document.body.dataset.ambient = kind;
}

// ---- Formatting -----------------------------------------------------------

function esc(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
// Tooltip timestamps. toLocaleTimeString spins up the full Intl machinery on
// every call (~13 us), and updateBeats wants 42 of them per card per poll — a
// few hundred formats every few seconds for tooltips nobody is hovering. The
// same timestamps recur across polls, since the bars only shift when a new
// heartbeat lands, so memoising by ts skips nearly all of it. Deliberately calls
// the same method rather than a hoisted Intl.DateTimeFormat, so the strings stay
// byte-identical to what was rendered before.
const timeLabels = new Map();
function beatTime(ts) {
  let label = timeLabels.get(ts);
  if (label === undefined) {
    // Bounded — heartbeats age out of the 42-slot window and never return.
    if (timeLabels.size > 4000) timeLabels.clear();
    label = new Date(ts).toLocaleTimeString();
    timeLabels.set(ts, label);
  }
  return label;
}

function fmtPing(ms) {
  if (ms == null) return '—';
  return ms < 10 ? ms.toFixed(1) : Math.round(ms).toString();
}
function fmtUptime(pct) {
  if (pct == null) return '—';
  if (pct >= 99.995) return '100';
  return pct.toFixed(pct >= 99 ? 2 : 1);
}
function relTime(ts) {
  if (!ts) return 'never';
  const s = Math.round(Math.max(0, Date.now() - ts) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
function targetLabel(m) {
  return m.type === 'tcp' ? `${m.target}:${m.port ?? '?'}` : m.target;
}

function toast(msg, kind) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast ${kind || ''}`;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 2800);
}

async function api(path, options) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  let body = null;
  try { body = await res.json(); } catch { /* ignore */ }
  if (res.status === 401) showLogin(); // session missing/expired → re-auth
  if (!res.ok) {
    const err = new Error((body && body.error) || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

// ---- Render: top-level ----------------------------------------------------

function render(data) {
  state.data = data;
  state.refreshSeconds = data.config.refreshSeconds || 5;

  const title = data.config.title || 'UptimeZen';
  document.title = title;
  setText($('#appTitle'), title);

  updateSummary(data.summary);
  renderBanner(data.summary);
  // Freeze the grid while the user is dragging so polls don't fight the reorder.
  if (!arranging) renderGroups(data.monitors);

  $('#emptyState').hidden = data.monitors.length > 0;
  $('#groups').hidden = data.monitors.length === 0;
  setText($('#lastUpdated'), `Updated ${relTime(data.serverTime)}`);

  if (currentRoute().view === 'config') renderConfigList();
}

// ---- Render: summary tiles (built once, patched in place) -----------------

function ensureSummary() {
  if (summaryRefs) return;
  const defs = [
    { key: 'up', cls: 'up', label: 'Operational' },
    { key: 'down', cls: 'down', label: 'Down' },
    { key: 'degraded', cls: 'degraded', label: 'Degraded' },
    { key: 'paused', cls: 'paused', label: 'Paused / new' },
    { key: 'uptime', cls: '', label: 'Avg uptime', sub: 'last 24h' },
    { key: 'avg', cls: '', label: 'Avg response', sub: 'last 24h' },
  ];
  const wrap = $('#summary');
  wrap.textContent = '';
  summaryRefs = {};
  for (const d of defs) {
    const tile = document.createElement('div');
    tile.className = `stat ${d.cls}`;
    const v = document.createElement('div');
    v.className = 'stat-value';
    const l = document.createElement('div');
    l.className = 'stat-label';
    l.textContent = d.label;
    tile.append(v, l);
    if (d.sub) {
      const s = document.createElement('div');
      s.className = 'stat-sub';
      s.textContent = d.sub;
      tile.append(s);
    }
    wrap.append(tile);
    summaryRefs[d.key] = v;
  }
}

function updateSummary(s) {
  ensureSummary();
  setText(summaryRefs.up, String(s.up));
  setText(summaryRefs.down, String(s.down));
  setText(summaryRefs.degraded, String(s.degraded));
  setText(summaryRefs.paused, String(s.paused + s.pending));
  setText(summaryRefs.uptime, `${fmtUptime(s.uptime24h)}%`);
  setText(summaryRefs.avg, s.avgPing != null ? `${fmtPing(s.avgPing)} ms` : '—');
}

function renderBanner(s) {
  const banner = $('#statusBanner');
  const text = $('#bannerText');
  if (!state.online) {
    setClass(banner, 'status-banner bad');
    setText(text, 'Connection lost — retrying…');
    setAmbient('offline');
    return;
  }
  if (s.total === 0) {
    setClass(banner, 'status-banner');
    setText(text, 'No monitors configured');
    setAmbient('ok');
  } else if (s.down > 0) {
    setClass(banner, 'status-banner bad');
    setText(text, `${s.down} ${s.down === 1 ? 'monitor is' : 'monitors are'} down`);
    setAmbient('bad');
  } else if (s.degraded > 0) {
    setClass(banner, 'status-banner warn');
    setText(text, `${s.degraded} ${s.degraded === 1 ? 'monitor is' : 'monitors are'} degraded`);
    setAmbient('warn');
  } else {
    setClass(banner, 'status-banner ok');
    setText(text, 'All systems operational');
    setAmbient('ok');
  }
}

// ---- Render: monitor cards ------------------------------------------------

function ensureCard(id) {
  let el = cardEls.get(id);
  if (el) return el;

  el = document.createElement('div');
  el.className = 'card';
  el.dataset.id = id;
  el.innerHTML = `
    <div class="card-top">
      <span class="dot"></span>
      <div class="card-id">
        <div class="card-name"></div>
        <div class="card-target"></div>
      </div>
      <span class="type-badge"></span>
    </div>
    <div class="card-ping"><span class="ping-val"></span><span class="ping-unit">ms</span></div>
    <div class="card-msg"></div>
    <div class="beats"></div>
    <div class="card-foot">
      <div class="foot-stat js-uptime"><b></b><span>24h uptime</span></div>
      <div class="foot-stat"><b class="js-avg"></b><span>avg ms</span></div>
      <div class="foot-time"></div>
    </div>`;

  const beatsWrap = el.querySelector('.beats');
  const beats = [];
  for (let i = 0; i < 42; i++) {
    const b = document.createElement('div');
    b.className = 'beat pending';
    b.style.height = '18%';
    beatsWrap.append(b);
    beats.push(b);
  }

  el._refs = {
    dot: el.querySelector('.dot'),
    name: el.querySelector('.card-name'),
    target: el.querySelector('.card-target'),
    type: el.querySelector('.type-badge'),
    pingVal: el.querySelector('.ping-val'),
    pingUnit: el.querySelector('.ping-unit'),
    msg: el.querySelector('.card-msg'),
    uptimeStat: el.querySelector('.js-uptime'),
    uptimeVal: el.querySelector('.js-uptime b'),
    avgVal: el.querySelector('.js-avg'),
    time: el.querySelector('.foot-time'),
    beats,
  };
  cardEls.set(id, el);
  return el;
}

function scaleHeight(ping, maxPing) {
  if (ping == null || maxPing <= 0) return 60;
  return Math.round(35 + (ping / maxPing) * 65);
}

function updateBeats(beats, heartbeats) {
  const SLOTS = 42;
  const hb = heartbeats.slice(-SLOTS);
  const pings = hb.filter((b) => (b.status === 1 || b.status === 2) && b.ping != null).map((b) => b.ping);
  const maxPing = pings.length ? Math.max(...pings) : 0;
  const pad = SLOTS - hb.length;

  for (let i = 0; i < SLOTS; i++) {
    const bar = beats[i];
    let cls = 'pending';
    let height = 18;
    let title = '';
    if (i >= pad) {
      const b = hb[i - pad];
      const t = beatTime(b.ts);
      if (b.status === 0) { cls = 'down'; height = 100; title = `${t} — Down · ${b.msg || ''}`; }
      else if (b.status === 2) { cls = 'degraded'; height = scaleHeight(b.ping, maxPing); title = `${t} — ${fmtPing(b.ping)} ms`; }
      else if (b.status === 1) { cls = 'up'; height = scaleHeight(b.ping, maxPing); title = `${t} — ${fmtPing(b.ping)} ms`; }
      else { cls = 'pending'; height = 22; }
    }
    setClass(bar, `beat ${cls}`);
    const h = `${height}%`;
    if (bar.style.height !== h) bar.style.height = h;
    setAttr(bar, 'title', title);
  }
}

function updateCard(el, m) {
  const r = el._refs;
  setClass(el, `card ${m.status}`);
  setClass(r.dot, `dot ${m.status}`);
  setText(r.name, m.name);
  setAttr(r.name, 'title', m.name);
  const tl = targetLabel(m);
  setText(r.target, tl);
  setAttr(r.target, 'title', tl);
  setText(r.type, m.type);

  if (m.status === 'up' || m.status === 'degraded') {
    setText(r.pingVal, fmtPing(m.ping));
    r.pingUnit.hidden = false;
  } else {
    r.pingUnit.hidden = true;
    setText(r.pingVal, m.status === 'down' ? 'Offline' : m.status === 'paused' ? 'Paused' : '—');
  }

  setText(r.msg, m.message || '');
  setAttr(r.msg, 'title', m.message || '');
  updateBeats(r.beats, m.heartbeats);

  setText(r.uptimeVal, `${fmtUptime(m.uptime24h)}%`);
  const upCls = m.uptime24h == null ? '' : m.uptime24h >= 99.5 ? 'good' : m.uptime24h < 90 ? 'bad' : '';
  setClass(r.uptimeStat, `foot-stat ${upCls}`);
  setText(r.avgVal, m.avgPing24h != null ? fmtPing(m.avgPing24h) : '—');
  setText(r.time, m.status === 'paused' ? 'paused' : relTime(m.lastCheck));
}

function renderGroups(monitors) {
  const groupsEl = $('#groups');
  const order = [];
  const byGroup = new Map();
  for (const m of monitors) {
    const g = (m.group && m.group.trim()) || 'Monitors';
    if (!byGroup.has(g)) { byGroup.set(g, []); order.push(g); }
    byGroup.get(g).push(m);
  }
  const singleDefault = order.length === 1 && order[0] === 'Monitors';

  // Only move a node when its position actually changed — re-inserting a node
  // detaches/reattaches its whole subtree and restarts its CSS animation,
  // which is the "flash" that fires on every poll.
  const seen = new Set();
  order.forEach((g, gIdx) => {
    let section = sectionEls.get(g);
    if (!section) section = createSection(g);
    if (groupsEl.children[gIdx] !== section.root) {
      groupsEl.insertBefore(section.root, groupsEl.children[gIdx] || null);
    }
    section.title.hidden = singleDefault;
    setText(section.count, String(byGroup.get(g).length));

    byGroup.get(g).forEach((m, idx) => {
      const card = ensureCard(m.id);
      updateCard(card, m);
      if (section.grid.children[idx] !== card) {
        section.grid.insertBefore(card, section.grid.children[idx] || null);
      }
    });
    seen.add(g);
  });

  for (const [g, section] of sectionEls) {
    if (!seen.has(g)) { section.root.remove(); sectionEls.delete(g); }
  }
  const present = new Set(monitors.map((m) => m.id));
  for (const [id, el] of cardEls) {
    if (!present.has(id)) { el.remove(); cardEls.delete(id); }
  }
}

function createSection(name) {
  const root = document.createElement('section');
  root.dataset.group = name;
  const title = document.createElement('div');
  title.className = 'group-title';
  const label = document.createElement('span');
  label.textContent = name;
  const count = document.createElement('span');
  count.className = 'group-count';
  title.append(label, count);
  const grid = document.createElement('div');
  grid.className = 'grid';
  root.append(title, grid);
  const section = { root, title, count, grid };
  sectionEls.set(name, section);
  return section;
}

// ---- Config page: monitor list (keyed, in place) -------------------------

function createConfigRow(id) {
  const li = document.createElement('li');
  li.className = 'manage-item';
  li.dataset.id = id;
  li.innerHTML = `
    <span class="mi-dot"></span>
    <div class="mi-info"><div class="mi-name"></div><div class="mi-sub"></div></div>
    <div class="mi-actions">
      <button class="btn btn-sm" data-act="test" title="Run a check now">Test</button>
      <button class="btn btn-sm" data-act="toggle"></button>
      <button class="btn btn-sm" data-act="edit">Edit</button>
      <button class="btn btn-sm btn-danger" data-act="delete" title="Delete">✕</button>
    </div>`;
  li._refs = {
    dot: li.querySelector('.mi-dot'),
    name: li.querySelector('.mi-name'),
    sub: li.querySelector('.mi-sub'),
    toggle: li.querySelector('[data-act="toggle"]'),
  };
  return li;
}

function updateConfigRow(li, m) {
  const r = li._refs;
  setClass(r.dot, `mi-dot ${m.status}`);
  setText(r.name, m.name);
  setText(r.sub, `${m.type.toUpperCase()} · ${targetLabel(m)}`);
  setText(r.toggle, m.active ? 'Pause' : 'Resume');
}

function renderConfigList() {
  if (!state.data) return;
  setText($('#monCount'), String(state.data.monitors.length));
  const list = $('#manageList');
  const present = new Set();
  state.data.monitors.forEach((m, idx) => {
    let row = rowEls.get(m.id);
    if (!row) { row = createConfigRow(m.id); rowEls.set(m.id, row); }
    updateConfigRow(row, m);
    if (list.children[idx] !== row) list.insertBefore(row, list.children[idx] || null);
    present.add(m.id);
  });
  for (const [id, row] of rowEls) {
    if (!present.has(id)) { row.remove(); rowEls.delete(id); }
  }
  $('#listEmpty').hidden = state.data.monitors.length > 0;
}

// ---- Config form ----------------------------------------------------------

function applyTypeUI() {
  const type = $('#f_type').value;
  $('#portField').hidden = type !== 'tcp';
  $('#httpOptions').hidden = type !== 'http';
  const labels = {
    http: ['URL', 'Full URL including http:// or https://'],
    tcp: ['Host / IP', 'Hostname or IP address (no protocol)'],
    ping: ['Host / IP', 'Hostname or IP address to ping'],
  };
  setText($('#targetLabel'), labels[type][0]);
  setText($('#targetHint'), labels[type][1]);
}

function resetForm() {
  $('#monitorForm').reset();
  $('#monitorId').value = '';
  state.editingId = null;
  setText($('#submitBtn'), '+ Add monitor');
  setText($('#formHeading'), 'Add a monitor');
  $('#cancelEdit').hidden = true;
  $('#formError').hidden = true;
  $('#f_expected').value = '200-399';
  $('#f_interval').value = '60';
  $('#f_timeout').value = '10';
  $('#f_retries').value = '1';
  $('#f_notify').checked = true;
  applyTypeUI();
}

function fillForm(m) {
  state.editingId = m.id;
  $('#monitorId').value = m.id;
  $('#f_name').value = m.name;
  $('#f_type').value = m.type;
  $('#f_group').value = m.group || '';
  $('#f_target').value = m.target;
  $('#f_port').value = m.port || '';
  $('#f_interval').value = m.interval;
  $('#f_timeout').value = m.timeout;
  $('#f_method').value = m.method || 'GET';
  $('#f_expected').value = m.expectedStatus || '200-399';
  $('#f_keyword').value = m.keyword || '';
  $('#f_ignoreTls').checked = !!m.ignoreTls;
  $('#f_notify').checked = m.notify !== false;
  $('#f_retries').value = m.retries ?? 1;
  $('#f_degraded').value = m.degradedThreshold || '';
  applyTypeUI();
  setText($('#submitBtn'), 'Save changes');
  setText($('#formHeading'), `Edit: ${m.name}`);
  $('#cancelEdit').hidden = false;
  $('#formError').hidden = true;
  window.scrollTo({ top: 0, behavior: 'smooth' });
  $('#f_name').focus();
}

function formPayload() {
  return {
    name: $('#f_name').value,
    type: $('#f_type').value,
    group: $('#f_group').value,
    target: $('#f_target').value,
    port: $('#f_port').value,
    interval: $('#f_interval').value,
    timeout: $('#f_timeout').value,
    method: $('#f_method').value,
    expectedStatus: $('#f_expected').value,
    keyword: $('#f_keyword').value,
    ignoreTls: $('#f_ignoreTls').checked,
    notify: $('#f_notify').checked,
    retries: $('#f_retries').value,
    degradedThreshold: $('#f_degraded').value || null,
  };
}

async function submitForm(e) {
  e.preventDefault();
  $('#formError').hidden = true;
  const payload = formPayload();
  try {
    if (state.editingId) {
      await api(`/api/monitors/${state.editingId}`, { method: 'PUT', body: JSON.stringify(payload) });
      toast('Monitor updated', 'success');
    } else {
      await api('/api/monitors', { method: 'POST', body: JSON.stringify(payload) });
      toast('Monitor added', 'success');
    }
    resetForm();
    await poll();
    refreshGroupList();
  } catch (err) {
    const box = $('#formError');
    box.textContent = err.message;
    box.hidden = false;
  }
}

async function handleListClick(e) {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = Number(btn.closest('.manage-item').dataset.id);
  const act = btn.dataset.act;
  const monitor = state.data.monitors.find((m) => m.id === id);
  if (!monitor) return;

  try {
    if (act === 'edit') {
      fillForm(monitor);
    } else if (act === 'delete') {
      if (!confirm(`Delete "${monitor.name}"? This removes its history too.`)) return;
      await api(`/api/monitors/${id}`, { method: 'DELETE' });
      toast('Monitor deleted');
      if (state.editingId === id) resetForm();
      await poll();
    } else if (act === 'toggle') {
      await api(`/api/monitors/${id}/${monitor.active ? 'pause' : 'resume'}`, { method: 'POST' });
      await poll();
    } else if (act === 'test') {
      const original = btn.textContent;
      btn.textContent = '…';
      btn.disabled = true;
      try {
        const r = await api(`/api/monitors/${id}/check`, { method: 'POST' });
        const ok = r.status === 1 || r.status === 2;
        toast(`${monitor.name}: ${ok ? 'UP' : 'DOWN'} — ${r.msg}`, ok ? 'success' : 'error');
        await poll();
      } finally {
        btn.textContent = original;
        btn.disabled = false;
      }
    }
  } catch (err) {
    toast(err.message, 'error');
  }
}

function refreshGroupList() {
  if (!state.data) return;
  const groups = [...new Set(state.data.monitors.map((m) => m.group).filter(Boolean))];
  $('#groupList').innerHTML = groups.map((g) => `<option value="${esc(g)}"></option>`).join('');
}

async function loadSettingsForm() {
  try {
    const cfg = await api('/api/config');
    $('#s_title').value = cfg.title;
    $('#s_refresh').value = cfg.refreshSeconds;
  } catch { /* ignore */ }
}

async function saveSettings() {
  try {
    const cfg = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ title: $('#s_title').value, refreshSeconds: $('#s_refresh').value }),
    });
    state.refreshSeconds = cfg.refreshSeconds;
    toast('Dashboard settings saved', 'success');
    await poll();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---- Notification settings ------------------------------------------------

function applyNotifConfig(c) {
  $('#n_enabled').checked = !!c.enabled;
  $('#n_url').value = '';
  $('#n_hint').textContent = c.configured ? `Configured: ${c.hint}` : 'Not configured.';
  $('#n_remove').hidden = !c.configured;
}

async function loadNotificationSettings() {
  try {
    applyNotifConfig(await api('/api/notifications'));
  } catch { /* ignore */ }
}

async function saveNotificationSettings() {
  try {
    const body = { enabled: $('#n_enabled').checked };
    const url = $('#n_url').value.trim();
    if (url) body.url = url;
    applyNotifConfig(await api('/api/notifications', { method: 'PUT', body: JSON.stringify(body) }));
    toast('Notification settings saved', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function testNotification() {
  const url = $('#n_url').value.trim();
  $('#n_test').disabled = true;
  try {
    const r = await api('/api/notifications/test', { method: 'POST', body: JSON.stringify(url ? { url } : {}) });
    if (r.ok) toast('Test sent — check your Slack channel', 'success');
    else toast(`Test failed: ${r.error || 'unknown error'}`, 'error');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    $('#n_test').disabled = false;
  }
}

async function removeNotification() {
  try {
    applyNotifConfig(await api('/api/notifications', { method: 'PUT', body: JSON.stringify({ enabled: false, clear: true }) }));
    toast('Webhook removed');
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---- Monitor detail page --------------------------------------------------

const RANGE_MS = { '24h': 24 * 3600e3, '7d': 168 * 3600e3, '30d': 720 * 3600e3 };

function startDetail(id) {
  state.detail.id = id;
  state.detail.data = null;
  const m = state.data && state.data.monitors.find((x) => x.id === id);
  if (m) renderDetailHeader(m.status, m);
  for (const b of $('#d_ranges').children) b.classList.toggle('active', b.dataset.range === state.detail.range);
  $('#d_chart').innerHTML = '<div class="chart-empty">Loading…</div>';
  fetchDetail();
}

function stopDetail() {
  clearTimeout(state.detail.timer);
  state.detail.timer = null;
  state.detail.id = null;
}

async function fetchDetail() {
  const id = state.detail.id;
  if (id == null) return;
  try {
    const d = await api(`/api/monitors/${id}/detail?range=${state.detail.range}`);
    if (state.detail.id !== id) return; // navigated away mid-request
    state.detail.data = d;
    renderDetail(d);
  } catch (err) {
    if (/not found/i.test(err.message)) { toast('Monitor not found', 'error'); location.hash = ''; return; }
  } finally {
    if (state.detail.id === id) {
      clearTimeout(state.detail.timer);
      state.detail.timer = setTimeout(fetchDetail, (state.refreshSeconds || 5) * 1000);
    }
  }
}

function renderDetailHeader(status, m) {
  setClass($('#d_dot'), `dot ${status}`);
  setText($('#d_name'), m.name);
  setText($('#d_type'), m.type);
  setText($('#d_target'), targetLabel(m));
  setText($('#d_toggle'), m.active ? 'Pause' : 'Resume');
}

function pingOrStatus(d) {
  if (d.status === 'up' || d.status === 'degraded') return d.ping.current != null ? `${fmtPing(d.ping.current)} ms` : 'Up';
  if (d.status === 'down') return 'Down';
  if (d.status === 'paused') return 'Paused';
  return '—';
}

function upClass(p) {
  if (p == null) return '';
  return p >= 99.5 ? 'up' : p < 90 ? 'down' : 'degraded';
}

function renderDetail(d) {
  document.title = `${d.monitor.name} · UptimeZen`;
  renderDetailHeader(d.status, d.monitor);

  const tiles = [
    { cls: d.status, value: pingOrStatus(d), label: 'Current' },
    { cls: '', value: d.ping.avg != null ? `${fmtPing(d.ping.avg)} ms` : '—', label: 'Avg response', sub: d.range },
    { cls: '', value: d.ping.min != null ? `${fmtPing(d.ping.min)}–${fmtPing(d.ping.max)}` : '—', label: 'Min – Max ms', sub: d.range },
    { cls: upClass(d.uptime['24h']), value: `${fmtUptime(d.uptime['24h'])}%`, label: 'Uptime', sub: '24 hours' },
    { cls: upClass(d.uptime['7d']), value: `${fmtUptime(d.uptime['7d'])}%`, label: 'Uptime', sub: '7 days' },
    { cls: upClass(d.uptime['30d']), value: `${fmtUptime(d.uptime['30d'])}%`, label: 'Uptime', sub: '30 days' },
  ];
  $('#d_stats').innerHTML = tiles.map((t) => `
    <div class="stat ${t.cls}">
      <div class="stat-value">${esc(t.value)}</div>
      <div class="stat-label">${esc(t.label)}</div>
      ${t.sub ? `<div class="stat-sub">${esc(t.sub)}</div>` : ''}
    </div>`).join('');

  $('#d_chart').innerHTML = buildChart(d);
  renderIncidents(d.incidents);
}

function renderIncidents(incidents) {
  setText($('#d_incCount'), incidents.length ? `(${incidents.length})` : '');
  $('#d_incEmpty').hidden = incidents.length > 0;
  $('#d_incidents').innerHTML = incidents.map((i) => `
    <li class="incident">
      <div class="inc-main">
        <div class="inc-dur">Down for <b>${fmtDuration(i.durationMs)}</b>${i.ongoing ? '<span class="inc-ongoing">ongoing</span>' : ''}</div>
        <div class="inc-time">${fmtDateTime(i.start)} → ${i.ongoing ? 'now' : fmtDateTime(i.end)}</div>
        <div class="inc-reason">${esc(i.reason)}</div>
      </div>
    </li>`).join('');
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), rs = s % 60;
  if (m < 60) return rs ? `${m}m ${rs}s` : `${m}m`;
  const h = Math.floor(m / 60), rm = m % 60;
  if (h < 24) return rm ? `${h}h ${rm}m` : `${h}h`;
  const dd = Math.floor(h / 24), rh = h % 24;
  return rh ? `${dd}d ${rh}h` : `${dd}d`;
}

function fmtDateTime(ts) {
  return new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function niceCeil(v) {
  if (v <= 0) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / pow;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return step * pow;
}

function buildChart(d) {
  const valid = (d.chart || []).filter((b) => b.avg != null);
  if (!valid.length) return '<div class="chart-empty">No response-time data in this range yet.</div>';

  const W = 1000, H = 300, padL = 52, padR = 16, padT = 16, padB = 30;
  const plotW = W - padL - padR, plotH = H - padT - padB, baseY = padT + plotH;
  const tStart = d.serverTime - RANGE_MS[d.range];
  const tEnd = d.serverTime;
  let yMax = 0;
  for (const b of valid) yMax = Math.max(yMax, b.max ?? b.avg);
  yMax = niceCeil(yMax);

  const x = (ts) => padL + ((ts - tStart) / (tEnd - tStart)) * plotW;
  const y = (v) => padT + plotH - (Math.min(v, yMax) / yMax) * plotH;
  const xc = (b) => x(b.ts + d.bucketMs / 2);

  let bands = '';
  for (const b of (d.chart || [])) {
    if (b.down > 0) {
      const x0 = x(b.ts), x1 = x(b.ts + d.bucketMs);
      bands += `<rect x="${x0.toFixed(1)}" y="${padT}" width="${Math.max(1.2, x1 - x0).toFixed(1)}" height="${plotH}" fill="rgba(255,84,112,0.16)"/>`;
    }
  }

  let grid = '';
  const TICKS = 4;
  for (let i = 0; i <= TICKS; i++) {
    const val = (yMax / TICKS) * i;
    const yy = y(val);
    grid += `<line x1="${padL}" y1="${yy.toFixed(1)}" x2="${W - padR}" y2="${yy.toFixed(1)}" stroke="rgba(255,255,255,0.06)"/>`;
    grid += `<text x="${padL - 8}" y="${(yy + 4).toFixed(1)}" text-anchor="end" fill="#5b6883" font-size="12">${Math.round(val)}</text>`;
  }

  const fmtX = (ts) => d.range === '24h'
    ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
  let xlabels = '';
  for (const frac of [0, 0.5, 1]) {
    const ts = tStart + (tEnd - tStart) * frac;
    const anchor = frac === 0 ? 'start' : frac === 1 ? 'end' : 'middle';
    xlabels += `<text x="${x(ts).toFixed(1)}" y="${H - 8}" text-anchor="${anchor}" fill="#5b6883" font-size="12">${esc(fmtX(ts))}</text>`;
  }

  const maxLine = valid.map((b) => `${xc(b).toFixed(1)} ${y(b.max).toFixed(1)}`).join(' L');
  const minLineRev = valid.slice().reverse().map((b) => `${xc(b).toFixed(1)} ${y(b.min).toFixed(1)}`).join(' L');
  const band = `<path d="M${maxLine} L${minLineRev} Z" fill="rgba(46,230,166,0.10)"/>`;
  const avgPts = valid.map((b) => `${xc(b).toFixed(1)} ${y(b.avg).toFixed(1)}`).join(' L');
  const area = `<path d="M${xc(valid[0]).toFixed(1)} ${baseY} L${avgPts} L${xc(valid[valid.length - 1]).toFixed(1)} ${baseY} Z" fill="url(#azgrad)"/>`;
  const line = `<path d="M${avgPts}" fill="none" stroke="#2ee6a6" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;

  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Response time chart">
    <defs><linearGradient id="azgrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="rgba(46,230,166,0.28)"/>
      <stop offset="1" stop-color="rgba(46,230,166,0)"/>
    </linearGradient></defs>
    ${bands}${grid}${band}${area}${line}${xlabels}
  </svg>`;
}

// ---- Arrange: drag & drop reordering --------------------------------------

function setArrange(on) {
  arranging = on;
  document.body.classList.toggle('arranging', on);
  $('#arrangeBtn').classList.toggle('active', on);
  $('#arrangeBtn').setAttribute('title', on ? 'Done arranging' : 'Arrange monitors');
  for (const card of cardEls.values()) card.draggable = on;
  for (const section of sectionEls.values()) section.title.draggable = on;
  if (on) toast('Drag cards and group titles to reorder — click the arrange button again when done.');
  else poll(); // refresh from the saved order
}

// Read the current DOM order and persist it (card order, group membership, group order).
function persistOrder() {
  const groupsEl = $('#groups');
  const order = [];
  for (const section of groupsEl.children) {
    const grp = section.dataset.group === 'Monitors' ? null : section.dataset.group;
    const grid = section.querySelector('.grid');
    if (!grid) continue;
    for (const card of grid.children) order.push({ id: Number(card.dataset.id), group: grp });
  }
  api('/api/monitors/order', { method: 'PUT', body: JSON.stringify({ order }) })
    .catch((err) => toast(err.message, 'error'));
}

function onDragStart(e) {
  if (!arranging) { e.preventDefault(); return; }
  const card = e.target.closest('.card');
  const title = e.target.closest('.group-title');
  if (card) {
    draggedType = 'card';
    draggedEl = card;
  } else if (title) {
    draggedType = 'group';
    draggedEl = title.closest('section');
  } else {
    return;
  }
  draggedEl.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  try { e.dataTransfer.setData('text/plain', String(draggedEl.dataset.id || draggedEl.dataset.group || '')); } catch { /* Firefox needs setData */ }
}

function onDragOver(e) {
  if (!arranging || !draggedEl) return;
  const groupsEl = $('#groups');
  if (draggedType === 'card') {
    const overCard = e.target.closest('.card');
    const grid = (overCard && overCard.parentElement) || e.target.closest('.grid');
    if (!grid) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (overCard && overCard !== draggedEl) {
      const r = overCard.getBoundingClientRect();
      const before = e.clientX < r.left + r.width / 2;
      grid.insertBefore(draggedEl, before ? overCard : overCard.nextSibling);
    } else if (!overCard && grid !== draggedEl.parentElement) {
      grid.appendChild(draggedEl); // dropping into an empty/other group
    }
  } else if (draggedType === 'group') {
    const overSection = e.target.closest('section');
    if (!overSection || overSection === draggedEl || !groupsEl.contains(overSection)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const r = overSection.getBoundingClientRect();
    const before = e.clientY < r.top + r.height / 2;
    groupsEl.insertBefore(draggedEl, before ? overSection : overSection.nextSibling);
  }
}

function onDragEnd() {
  if (!draggedEl) return;
  draggedEl.classList.remove('dragging');
  draggedEl = null;
  draggedType = null;
  persistOrder();
}

// ---- Routing --------------------------------------------------------------

function currentRoute() {
  const h = location.hash;
  if (h === '#config') return { view: 'config' };
  const m = h.match(/^#monitor\/(\d+)$/);
  if (m) return { view: 'monitor', id: Number(m[1]) };
  return { view: 'dashboard' };
}

function applyRoute() {
  const r = currentRoute();
  $('#view-dashboard').hidden = r.view !== 'dashboard';
  $('#view-config').hidden = r.view !== 'config';
  $('#view-monitor').hidden = r.view !== 'monitor';
  $('#statusBanner').hidden = r.view !== 'dashboard';
  $('#fullscreenBtn').hidden = r.view !== 'dashboard';
  $('#configBtn').hidden = r.view !== 'dashboard';
  $('#arrangeBtn').hidden = r.view !== 'dashboard';
  $('#backBtn').hidden = r.view === 'dashboard';

  if (arranging && r.view !== 'dashboard') setArrange(false);
  if (r.view !== 'monitor') stopDetail();

  if (r.view === 'config') {
    renderConfigList();
    loadSettingsForm();
    refreshGroupList();
    loadNotificationSettings();
    $('#passwordCard').hidden = !state.authEnabled;
    window.scrollTo({ top: 0 });
  } else if (r.view === 'monitor') {
    if (state.detail.id !== r.id) { stopDetail(); startDetail(r.id); }
    window.scrollTo({ top: 0 });
  } else if (state.data) {
    document.title = state.data.config.title || 'UptimeZen';
  }
}

// ---- Polling --------------------------------------------------------------

// `prefetched` is the payload bootAuth already had in flight; every later tick
// passes nothing and fetches normally.
async function poll(prefetched) {
  if (state.paused) return;
  try {
    const data = prefetched || await api('/api/monitors');
    state.online = true;
    render(data);
  } catch (err) {
    if (err.status === 401) return; // showLogin already triggered; stop the loop
    state.online = false;
    if (state.data) renderBanner(state.data.summary);
  } finally {
    if (!state.paused) {
      clearTimeout(state.pollTimer);
      // Wrapped, not passed by reference: poll() now takes an argument, and a
      // bare reference is one refactor away from being handed something.
      state.pollTimer = setTimeout(() => poll(), (state.refreshSeconds || 5) * 1000);
    }
  }
}

// ---- Auth -----------------------------------------------------------------

function showLogin() {
  if (state.paused) return;
  state.paused = true;
  clearTimeout(state.pollTimer);
  stopDetail();
  $('#login').hidden = false;
  setTimeout(() => $('#loginPassword').focus(), 50);
}

function hideLogin() {
  state.paused = false;
  $('#login').hidden = true;
}

function startApp(prefetched) {
  applyRoute();
  poll(prefetched);
}

async function bootAuth() {
  // Start the first dashboard fetch alongside the auth probe rather than after
  // it — the two were serial, so a cold load paid two round trips before the
  // first paint. Raw fetch instead of api() on purpose: an unauthenticated 401
  // here must not trip api()'s global 401 handling before we even know whether
  // auth is enabled. A failure just yields null and poll() falls back.
  const prefetch = fetch('/api/monitors', { headers: { 'Content-Type': 'application/json' } })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);

  try {
    const s = await api('/api/auth/status');
    state.authEnabled = !!s.enabled;
    $('#logoutBtn').hidden = !s.enabled;
    if (s.enabled && !s.authenticated) { showLogin(); return; }
  } catch { /* status unreachable — fall through and let poll surface the error */ }
  startApp(await prefetch);
}

async function submitLogin(e) {
  e.preventDefault();
  $('#loginError').hidden = true;
  $('#loginBtn').disabled = true;
  try {
    await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ password: $('#loginPassword').value }) });
    $('#loginPassword').value = '';
    hideLogin();
    $('#logoutBtn').hidden = false;
    startApp();
  } catch (err) {
    const box = $('#loginError');
    box.textContent = err.message || 'Login failed';
    box.hidden = false;
  } finally {
    $('#loginBtn').disabled = false;
  }
}

async function logout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  showLogin();
}

async function submitPasswordChange(e) {
  e.preventDefault();
  const box = $('#pwError');
  box.hidden = true;
  const nw = $('#pw_new').value;
  if (nw.length < 6) { box.textContent = 'New password must be at least 6 characters'; box.hidden = false; return; }
  if (nw !== $('#pw_confirm').value) { box.textContent = 'New passwords do not match'; box.hidden = false; return; }
  $('#pwBtn').disabled = true;
  try {
    await api('/api/auth/password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword: $('#pw_current').value, newPassword: nw }),
    });
    $('#passwordForm').reset();
    toast('Password updated', 'success');
  } catch (err) {
    box.textContent = err.message || 'Could not update password';
    box.hidden = false;
  } finally {
    $('#pwBtn').disabled = false;
  }
}

// ---- Clock + idle kiosk ---------------------------------------------------

function tickClock() {
  const now = new Date();
  setText($('#clockTime'), now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  setText($('#clockDate'), now.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }));
  if (state.data) setText($('#lastUpdated'), `Updated ${relTime(state.data.serverTime)}`);
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.();
}

let idleTimer = null;
function resetIdle() {
  document.body.classList.remove('kiosk-idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => document.body.classList.add('kiosk-idle'), 6000);
}

// ---- Wiring ---------------------------------------------------------------

function init() {
  $('#configBtn').addEventListener('click', () => { location.hash = 'config'; });
  $('#backBtn').addEventListener('click', () => { location.hash = ''; });
  $('#fullscreenBtn').addEventListener('click', toggleFullscreen);
  $('#loginForm').addEventListener('submit', submitLogin);
  $('#logoutBtn').addEventListener('click', logout);
  $('#passwordForm').addEventListener('submit', submitPasswordChange);
  $('#n_save').addEventListener('click', saveNotificationSettings);
  $('#n_test').addEventListener('click', testNotification);
  $('#n_remove').addEventListener('click', removeNotification);
  $('#f_type').addEventListener('change', applyTypeUI);
  $('#monitorForm').addEventListener('submit', submitForm);
  $('#cancelEdit').addEventListener('click', resetForm);
  $('#manageList').addEventListener('click', handleListClick);
  $('#saveSettings').addEventListener('click', saveSettings);

  // Dashboard card → detail page (disabled while arranging)
  $('#groups').addEventListener('click', (e) => {
    if (arranging) return;
    const card = e.target.closest('.card');
    if (card && card.dataset.id) location.hash = `monitor/${card.dataset.id}`;
  });

  // Arrange mode + drag & drop
  $('#arrangeBtn').addEventListener('click', () => setArrange(!arranging));
  const groupsEl = $('#groups');
  groupsEl.addEventListener('dragstart', onDragStart);
  groupsEl.addEventListener('dragover', onDragOver);
  groupsEl.addEventListener('drop', (e) => e.preventDefault());
  groupsEl.addEventListener('dragend', onDragEnd);

  // Detail page: range tabs + actions
  $('#d_ranges').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-range]');
    if (!b) return;
    state.detail.range = b.dataset.range;
    for (const c of $('#d_ranges').children) c.classList.toggle('active', c === b);
    clearTimeout(state.detail.timer);
    fetchDetail();
  });
  $('#d_test').addEventListener('click', async () => {
    const id = state.detail.id;
    if (id == null) return;
    try {
      const r = await api(`/api/monitors/${id}/check`, { method: 'POST' });
      const ok = r.status === 1 || r.status === 2;
      toast(`${ok ? 'UP' : 'DOWN'} — ${r.msg}`, ok ? 'success' : 'error');
      fetchDetail();
      poll();
    } catch (err) { toast(err.message, 'error'); }
  });
  $('#d_toggle').addEventListener('click', async () => {
    const id = state.detail.id;
    if (id == null) return;
    const active = state.detail.data?.monitor.active;
    try {
      await api(`/api/monitors/${id}/${active ? 'pause' : 'resume'}`, { method: 'POST' });
      fetchDetail();
      poll();
    } catch (err) { toast(err.message, 'error'); }
  });
  $('#d_edit').addEventListener('click', () => {
    const id = state.detail.id;
    const full = state.data && state.data.monitors.find((x) => x.id === id);
    if (!full) return;
    location.hash = 'config';
    fillForm(full);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && currentRoute().view !== 'dashboard') location.hash = '';
  });
  ['mousemove', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, resetIdle));
  window.addEventListener('hashchange', applyRoute);

  resetForm();
  tickClock();
  setInterval(tickClock, 1000);
  resetIdle();
  bootAuth(); // decides whether to show login or start the app
}

document.addEventListener('DOMContentLoaded', init);
