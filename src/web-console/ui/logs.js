/**
 * The authenticated user's logs, oldest at the top of a virtual viewport.
 * History and live polls advance independently over the same server filters.
 * Text and category filters preview loaded matches while re-querying.
 */

import { get } from './api.js';
import { escapeHtml } from './ui-utils.js';

const BUFFER_SIZE = 10000;
const ROW_HEIGHT = 22;
const OVERSCAN = 5;
const SEARCH_DEBOUNCE_MS = 300;
const POLL_INTERVAL_MS = 2500;
const HISTORY_LIMIT = 100;
const POLL_LIMIT = 200;

// ── State ────────────────────────────────────────────────────────────────
const buffer = [];
let filteredIndices = null;
let paused = false;
let autoScroll = true;
let searchTimer = null;
let pages;
let pollTimer = null;
let lastPollFailed = false;
let panelActive = false;

// Selection state
const selectedIds = new Set();
let lastClickedIndex = -1; // for shift-click range select

// Sessions discovered in the user's logs (id → friendly label), accumulated as
// entries arrive so the Session dropdown lists every session we've seen.
const knownSessions = new Map();

// Filter state
let filterCategory = '';
let filterLevel = 'info';  // Default to info — excludes debug noise from view
let filterSource = '';
let filterMessage = '';
let filterCorrelationId = '';
let filterSessionId = '';

let toast = () => {};

// ── DOM references ─────────────────────────────────────────────────────
let host;
let viewport, scrollSpacer, jumpBtn, statusDot, statusText, entryCountEl;
let olderBtn, sinceInput, untilInput;
let sessionSelect, categorySelect, levelSelect, sourceInput, searchInput, pauseBtn, clearBtn;
let detailModal, copySelectedBtn, selectCountEl;
const rowPool = [];

// ── Entry point ────────────────────────────────────────────────────────────
export async function init(panelEl, ctx = {}) {
  host = panelEl;
  toast = ctx.toast || toast;

  buildDOM(host);
  bindEvents();
  panelActive = true;

  await reload();
  startPolling();

  // Poll only while the Logs tab is the active one and the page is visible.
  globalThis.addEventListener('dh:tab-activated', (e) => {
    panelActive = e.detail?.name === 'logs';
    if (panelActive) startPolling();
    else stopPolling();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && panelActive) startPolling();
    else stopPolling();
  });
  // Cross-link from the Sessions tab: filter to a specific session's logs.
  globalThis.addEventListener('dh:filter-logs-by-session', (e) => {
    const sid = e.detail?.sessionId;
    if (sid) refilter(sid);
  });

  requestAnimationFrame(() => {
    renderViewport();
    if (autoScroll) scrollToBottom();
  });
}

// ── DOM construction ─────────────────────────────────────────────────────
function buildDOM(container) {
  container.innerHTML = `
    <div class="log-viewer">
      <div class="log-controls">
        <div class="log-filter-group">
          <label for="log-session">Session</label>
          <select id="log-session" class="log-session-select" title="Filter by session">
            <option value="">All sessions</option>
          </select>
        </div>
        <div class="log-filter-group">
          <label for="log-category">Cat</label>
          <select id="log-category">
            <option value="">All</option>
            <option value="application">application</option>
            <option value="security">security</option>
            <option value="performance">performance</option>
            <option value="telemetry">telemetry</option>
          </select>
        </div>
        <div class="log-filter-group">
          <label for="log-level">Level</label>
          <select id="log-level">
            <option value="">All</option>
            <option value="debug">debug</option>
            <option value="info" selected>info</option>
            <option value="warn">warn</option>
            <option value="error">error</option>
          </select>
        </div>
        <div class="log-filter-group">
          <label for="log-source">Source</label>
          <input type="text" id="log-source" maxlength="120" class="log-search" placeholder="source filter...">
        </div>
        <div class="log-filter-group">
          <label for="log-search">Search</label>
          <input type="search" id="log-search" maxlength="200" class="log-search" placeholder="message search...">
        </div>
        <div class="log-filter-group">
          <label for="log-since">After</label>
          <input type="datetime-local" id="log-since" step="1">
        </div>
        <div class="log-filter-group">
          <label for="log-until">Before</label>
          <input type="datetime-local" id="log-until" step="1">
        </div>
      </div>
      <div class="log-status-bar">
        <span class="log-status-indicator">
          <span class="log-status-dot" id="log-status-dot"></span>
          <span id="log-status-text">connecting...</span>
        </span>
        <button class="log-action-btn" id="log-pause-btn">Pause</button>
        <button class="log-action-btn" id="log-clear-btn">Clear</button>
        <button class="log-action-btn" id="log-copy-selected-btn" style="display:none">Copy Selected (<span id="log-select-count">0</span>)</button>
        <button class="log-action-btn" id="log-deselect-btn" style="display:none">Deselect All</button>
        <span class="log-entry-count" id="log-entry-count" role="status"></span>
        <button type="button" class="log-action-btn" id="log-older-btn" aria-controls="log-viewport" disabled>Load older logs</button>
      </div>
      <div class="log-trace-banner" id="log-trace-banner" style="display:none">
        <span class="log-trace-banner-icon">&#x1f517;</span>
        <span>Tracing request: <code id="log-trace-id"></code></span>
        <span id="log-trace-count"></span>
        <button class="log-trace-clear" id="log-trace-clear">&#x2715; Clear trace</button>
      </div>
      <div class="log-viewport" id="log-viewport">
        <div class="log-scroll-spacer" id="log-scroll-spacer"></div>
      </div>
      <button class="log-jump-bottom" id="log-jump-bottom">Jump to bottom</button>
    </div>

    <div class="log-detail-modal" id="log-detail-modal" hidden>
      <div class="log-detail-backdrop" id="log-detail-backdrop"></div>
      <div class="log-detail-card">
        <div class="log-detail-card-header">
          <span class="log-detail-card-title" id="log-detail-title">Log Entry</span>
          <div class="log-detail-card-actions">
            <button class="log-action-btn" id="log-detail-copy-text">Copy Text</button>
            <button class="log-action-btn" id="log-detail-copy-json">Copy JSON</button>
            <button class="log-detail-close" id="log-detail-close">&#x2715;</button>
          </div>
        </div>
        <div class="log-detail-card-body" id="log-detail-body"></div>
      </div>
    </div>
  `;

  viewport = container.querySelector('#log-viewport');
  scrollSpacer = container.querySelector('#log-scroll-spacer');
  jumpBtn = container.querySelector('#log-jump-bottom');
  statusDot = container.querySelector('#log-status-dot');
  statusText = container.querySelector('#log-status-text');
  entryCountEl = container.querySelector('#log-entry-count');
  olderBtn = container.querySelector('#log-older-btn');
  sinceInput = container.querySelector('#log-since');
  untilInput = container.querySelector('#log-until');
  sessionSelect = container.querySelector('#log-session');
  categorySelect = container.querySelector('#log-category');
  levelSelect = container.querySelector('#log-level');
  if (levelSelect && filterLevel) levelSelect.value = filterLevel;  // Sync dropdown with default
  sourceInput = container.querySelector('#log-source');
  searchInput = container.querySelector('#log-search');
  pauseBtn = container.querySelector('#log-pause-btn');
  clearBtn = container.querySelector('#log-clear-btn');
  detailModal = container.querySelector('#log-detail-modal');
  copySelectedBtn = container.querySelector('#log-copy-selected-btn');
  selectCountEl = container.querySelector('#log-select-count');
}

function bindEvents() {
  viewport.addEventListener('scroll', onScroll);
  jumpBtn.addEventListener('click', () => {
    autoScroll = true;
    scrollToBottom();
    jumpBtn.classList.remove('visible');
  });

  pauseBtn.addEventListener('click', () => {
    paused = !paused;
    pauseBtn.textContent = paused ? 'Resume' : 'Pause';
    pauseBtn.classList.toggle('active', paused);
    setStatus(paused ? 'paused' : 'live');
    if (!paused) scheduleRender();
  });

  clearBtn.addEventListener('click', () => {
    // Keep the live boundary but invalidate pending requests and old pages.
    resetPages(pages.tail);
    pages.cleared = true;
    clearEntries();
  });
  olderBtn.addEventListener('click', () => {
    if (pages.expired) reload().catch(markPollFailed);
    else loadOlder().catch(markPollFailed);
  });
  sinceInput.addEventListener('change', () => { reload().catch(markPollFailed); });
  untilInput.addEventListener('change', () => { reload().catch(markPollFailed); });
  if (!viewport.hasAttribute('tabindex')) viewport.tabIndex = 0;
  viewport.addEventListener('keydown', onHistoryKey, true);

  // Copy selected
  copySelectedBtn.addEventListener('click', copySelectedEntries);
  host.querySelector('#log-deselect-btn').addEventListener('click', () => {
    selectedIds.clear();
    updateSelectionUI();
    renderViewport();
  });

  // Detail modal
  host.querySelector('#log-detail-close').addEventListener('click', closeDetailModal);
  host.querySelector('#log-detail-backdrop').addEventListener('click', closeDetailModal);
  host.querySelector('#log-detail-copy-text').addEventListener('click', () => copyDetailAs('text'));
  host.querySelector('#log-detail-copy-json').addEventListener('click', () => copyDetailAs('json'));

  // Keyboard: Escape closes modal
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && detailModal && !detailModal.hidden) {
      closeDetailModal();
    }
  });

  // Category and text can preview local matches. All filters re-query the server.
  sessionSelect.addEventListener('change', () => { filterSessionId = sessionSelect.value; reload().catch(markPollFailed); });
  // Refresh the "active / Xm ago" recency right before the menu opens.
  sessionSelect.addEventListener('mousedown', () => rebuildSessionOptions());
  sessionSelect.addEventListener('focus', () => rebuildSessionOptions());
  categorySelect.addEventListener('change', () => { filterCategory = categorySelect.value; applyFilters(); });
  levelSelect.addEventListener('change', () => { filterLevel = levelSelect.value; reload().catch(markPollFailed); });
  sourceInput.addEventListener('input', () => { filterSource = sourceInput.value; applyFiltersDebounced(); });
  searchInput.addEventListener('input', () => { filterMessage = searchInput.value; applyFiltersDebounced(); });
  host.querySelector('#log-trace-clear').addEventListener('click', clearTraceFilter);
}

/* ── Public hooks ─────────────────────────────────────────────────────────── */

// Scope the view to one session. Also exposed for the Sessions tab to drive
// (when wired); the in-tab Session dropdown calls reload() directly.
export function refilter(sessionId) {
  filterSessionId = sessionId || '';
  reload().catch(markPollFailed);
}

function setTraceFilter(correlationId) {
  filterCorrelationId = correlationId;
  const banner = host.querySelector('#log-trace-banner');
  host.querySelector('#log-trace-id').textContent = correlationId;
  banner.style.display = '';
  reload().catch(markPollFailed);
}

function clearTraceFilter() {
  filterCorrelationId = '';
  host.querySelector('#log-trace-banner').style.display = 'none';
  reload().catch(markPollFailed);
}

// ── Session discovery ──────────────────────────────────────────────────────
// Session IDs are long and opaque (e.g. "web-console:Idhv…tTaEE"); show a short
// friendly label while keeping the full id as the option value.
function sessionLabel(id) {
  const colon = id.indexOf(':');
  if (colon !== -1) {
    const prefix = id.slice(0, colon);
    const rest = id.slice(colon + 1);
    return `${prefix} · …${rest.slice(-6)}`;
  }
  return '…' + id.slice(-8);
}

// A session is "active" if it has produced a log within this window; older than
// that, we show how long ago it was last seen so stale sessions are obvious.
const SESSION_ACTIVE_WINDOW_MS = 90_000;

// Record sessions seen in these entries and track each one's most-recent log
// timestamp (its activity recency). Returns true if a NEW session appeared.
function noteSessions(entries) {
  let grew = false;
  for (const entry of entries) {
    const sid = entry.session_id;
    if (!sid) continue;
    const existing = knownSessions.get(sid);
    if (!existing) {
      knownSessions.set(sid, { label: sessionLabel(sid), lastTs: entry.ts || null });
      grew = true;
    } else if (entry.ts && (!existing.lastTs || entry.ts > existing.lastTs)) {
      existing.lastTs = entry.ts;
    }
  }
  return grew;
}

// Human "last active" suffix for a session, from its newest log timestamp.
function sessionRecency(lastTs) {
  if (!lastTs) return '';
  const age = Date.now() - new Date(lastTs).getTime();
  if (age < 0 || age < SESSION_ACTIVE_WINDOW_MS) return 'active';
  const m = Math.floor(age / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

// Rebuild the Session dropdown from every session we've seen, preserving the
// current selection (and keeping it selectable even if it has no entries yet).
// Each option is annotated with activity recency ("active" / "12m ago") so
// stale sessions are distinguishable — recomputed each time the menu opens.
function rebuildSessionOptions() {
  if (!sessionSelect) return;
  const ids = [...knownSessions.keys()].sort((a, b) =>
    knownSessions.get(a).label.localeCompare(knownSessions.get(b).label));
  if (filterSessionId && !knownSessions.has(filterSessionId)) ids.unshift(filterSessionId);
  let html = '<option value="">All sessions</option>';
  for (const id of ids) {
    const meta = knownSessions.get(id);
    const label = meta?.label || sessionLabel(id);
    const recency = sessionRecency(meta?.lastTs);
    const text = recency ? `${label} — ${recency}` : label;
    html += `<option value="${escapeHtml(id)}">${escapeHtml(text)}</option>`;
  }
  sessionSelect.innerHTML = html;
  sessionSelect.value = filterSessionId;
}

// ── Fetching & polling ─────────────────────────────────────────────────────
function buildQuery(extra = {}) {
  const params = new URLSearchParams();
  // Server-side filters scope the query so history isn't capped to the buffer.
  if (filterLevel) params.set('level', filterLevel);
  if (filterCategory) params.set('category', filterCategory);
  if (filterSource) params.set('source', filterSource.trim());
  if (filterMessage) params.set('message', filterMessage.trim());
  if (sinceInput.value) params.set('since', new Date(sinceInput.value).toISOString());
  if (untilInput.value) params.set('until', new Date(untilInput.value).toISOString());
  if (filterCorrelationId) params.set('correlation_id', filterCorrelationId);
  if (filterSessionId) params.set('session_id', filterSessionId);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  }
  const qs = params.toString();
  return '/me/logs' + (qs ? '?' + qs : '');
}

// Each reset creates a new request generation. A stale poll or history
// response must never change the rows, cursors or status of a later query.
function resetPages(tail = null) {
  clearTimeout(searchTimer);
  searchTimer = null;
  pages = { tail, older: null, loading: false, polling: false, expired: false, cleared: false };
  return pages;
}

function clearEntries() {
  buffer.length = 0;
  filteredIndices = null;
  selectedIds.clear();
  lastClickedIndex = -1;
  autoScroll = true;
  jumpBtn.classList.remove('visible');
  updateSelectionUI();
  updateEntryCount();
  renderViewport();
}

async function fetchPage(state, cursor, limit) {
  const res = await get(buildQuery({ cursor, limit })).catch(() => null);
  if (res?.status === 200 && Array.isArray(res.body?.items)) return res.body;
  if (cursor && res?.status === 400) state.expired = true;
  return null;
}

async function reload() {
  const state = resetPages();
  state.loading = true;
  setStatus('reconnecting');
  updateEntryCount();
  const body = await fetchPage(state, null, HISTORY_LIMIT);
  if (state !== pages) return;
  state.loading = false;
  clearEntries();
  if (!body) {
    markPollFailed();
    updateEntryCount();
    return;
  }
  lastPollFailed = false;
  state.older = body.page?.next_cursor;
  state.tail = body.page?.tail_cursor;
  const entries = body.items.slice().reverse();
  buffer.push(...entries);
  noteSessions(entries);
  rebuildSessionOptions();
  updateEntryCount();
  setStatus(paused ? 'paused' : 'live');
  requestAnimationFrame(() => {
    renderViewport();
    if (autoScroll) scrollToBottom();
  });
}

function startPolling() {
  if (pollTimer || !panelActive) return;
  pollTimer = setInterval(() => { poll().catch(markPollFailed); }, POLL_INTERVAL_MS);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function markPollFailed() {
  setStatus('disconnected');
  lastPollFailed = true;
}

// Page Up at the start of the list continues into the previous page.
function onHistoryKey(event) {
  if (event.key !== 'PageUp' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (viewport.scrollTop > 0 || !pages.older || pages.expired) return;
  event.preventDefault();
  event.stopPropagation();
  loadOlder(true).catch(markPollFailed);
}

async function loadOlder(moveFocus = false) {
  const state = pages;
  if (!state.older || state.loading) return;
  state.loading = true;
  updateEntryCount();
  const body = await fetchPage(state, state.older, HISTORY_LIMIT);
  if (state !== pages) return;
  state.loading = false;
  if (!body) {
    updateEntryCount();
    toast('Could not load older logs. Please retry.');
    return;
  }
  state.older = body.page?.next_cursor;
  prependHistory(body.items.slice().reverse(), moveFocus);
}

function prependHistory(entries, moveFocus) {
  // Preserve even a partially visible row. Use the position at response
  // time so scrolling while the request was pending also works.
  const top = viewport.scrollTop + entries.length * ROW_HEIGHT;
  buffer.unshift(...entries);
  if (lastClickedIndex >= 0) lastClickedIndex += entries.length;
  if (noteSessions(entries)) rebuildSessionOptions();
  scrollSpacer.style.height = (buffer.length * ROW_HEIGHT) + 'px';
  const navigate = moveFocus && viewport.contains(document.activeElement) && entries.length > 0;
  viewport.scrollTop = navigate ? Math.max(0, top - viewport.clientHeight) : top;
  updateEntryCount();
  onScroll();
  if (navigate) viewport.querySelector(`[data-visible-index="${entries.length - 1}"]`)?.focus();
}

function applyFreshEntries(fresh) {
  buffer.push(...fresh);
  if (noteSessions(fresh)) rebuildSessionOptions();
  if (fresh.length || buffer.length === 0) {
    updateEntryCount();
    renderViewport();
    if (autoScroll) scrollToBottom();
  }
}

// Automatic tailing stays bounded. Only refresh the live window when
// nothing is being inspected. Manual history walks have no client cutoff.
function followingTail() {
  return autoScroll && !selectedIds.size && !activeDetailEntry && !viewport.contains(document.activeElement);
}

async function poll() {
  const state = pages;
  if (paused || state.polling || state.loading || state.expired || searchTimer !== null) return;
  if (document.visibilityState !== 'visible') return;
  const refresh = buffer.length >= BUFFER_SIZE;
  if (refresh && !followingTail()) {
    setStatus('browsing');
    return;
  }
  state.polling = true;
  const body = await fetchPage(state, refresh ? null : state.tail, POLL_LIMIT);
  if (state !== pages) return;
  state.polling = false;
  if (paused) return;
  if (!body) {
    markPollFailed();
    updateEntryCount();
    return;
  }
  if (lastPollFailed || refresh) setStatus('live');
  lastPollFailed = false;
  acceptPoll(state, body, refresh);
}

function acceptPoll(state, body, refresh) {
  if (refresh) {
    if (!followingTail() || state.loading || body.items[0]?.id === buffer.at(-1)?.id) return;
    clearEntries();
  }
  if (refresh || !state.tail) state.older = body.page?.next_cursor;
  state.tail = body.page?.tail_cursor ?? state.tail;
  applyFreshEntries(body.items.slice().reverse());
}

// ── Filtering ────────────────────────────────────────────────────────────
const LEVEL_PRIORITY = { debug: 0, info: 1, warn: 2, error: 3 };

function matchesFilters(entry) {
  if (filterSessionId && entry.session_id !== filterSessionId) return false;
  if (filterCorrelationId && entry.correlation_id !== filterCorrelationId) return false;
  if (filterCategory && entry.category !== filterCategory) return false;
  if (filterLevel && (LEVEL_PRIORITY[entry.level] || 0) < (LEVEL_PRIORITY[filterLevel] || 0)) return false;
  if (filterSource && !(entry.source || '').toLowerCase().includes(filterSource.trim().toLowerCase())) return false;
  if (filterMessage && !(entry.message || '').toLowerCase().includes(filterMessage.trim().toLowerCase())) return false;
  return true;
}

function applyFilters() {
  clearTimeout(searchTimer);
  searchTimer = null;
  const hasFilter = filterCategory || filterLevel || filterSource || filterMessage || filterCorrelationId || filterSessionId;
  if (hasFilter) {
    filteredIndices = [];
    for (let i = 0; i < buffer.length; i++) {
      if (matchesFilters(buffer[i])) filteredIndices.push(i);
    }
  } else {
    filteredIndices = null;
  }
  // Preview local matches while the server searches all retained history.
  renderViewport();
  reload().catch(markPollFailed);
}

function applyFiltersDebounced() {
  resetPages().loading = true;
  updateEntryCount();
  searchTimer = setTimeout(applyFilters, SEARCH_DEBOUNCE_MS);
}

// ── Virtual scroll rendering ─────────────────────────────────────────────
function getVisibleCount() {
  return filteredIndices === null ? buffer.length : filteredIndices.length;
}

function getEntry(visibleIndex) {
  const bufferIndex = filteredIndices === null ? visibleIndex : filteredIndices[visibleIndex];
  return buffer[bufferIndex];
}

function renderViewport() {
  if (!viewport) return;
  const totalItems = getVisibleCount();
  scrollSpacer.style.height = (totalItems * ROW_HEIGHT) + 'px';

  const scrollTop = viewport.scrollTop;
  let viewHeight = viewport.clientHeight;
  if (viewHeight === 0) viewHeight = 600;

  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const endIdx = Math.min(totalItems, Math.ceil((scrollTop + viewHeight) / ROW_HEIGHT) + OVERSCAN);
  const needed = endIdx - startIdx;

  while (rowPool.length < needed) {
    const row = document.createElement('div');
    row.className = 'log-entry';
    row.addEventListener('click', onRowClick);
    scrollSpacer.appendChild(row);
    rowPool.push(row);
  }

  for (let i = 0; i < rowPool.length; i++) {
    const row = rowPool[i];
    if (i < needed) {
      const visIdx = startIdx + i;
      const entry = getEntry(visIdx);
      if (entry) {
        updateRow(row, entry, visIdx);
        row.style.display = '';
      } else {
        row.style.display = 'none';
      }
    } else {
      row.style.display = 'none';
    }
  }
}

function updateRow(row, entry, visibleIndex) {
  const isSelected = selectedIds.has(entry.id);
  row.style.top = (visibleIndex * ROW_HEIGHT) + 'px';
  row.style.height = ROW_HEIGHT + 'px';
  row.dataset.entryId = entry.id;
  row.dataset.visibleIndex = visibleIndex;
  row.className = 'log-entry level-' + escapeHtml(entry.level) + (isSelected ? ' selected' : '');
  row.innerHTML = renderCompactEntry(entry, isSelected);
}

function renderCompactEntry(entry, isSelected) {
  const time = formatTime(entry.ts);
  const src = escapeHtml(entry.source || '').slice(0, 30);
  const msg = escapeHtml(entry.message || '').slice(0, 300);
  const checkbox = '<span class="log-checkbox' + (isSelected ? ' checked' : '') + '"></span>';
  const corrBadge = entry.correlation_id
    ? '<span class="log-corr-badge" title="Click to trace this request" data-correlation-id="' + escapeHtml(entry.correlation_id) + '">' + escapeHtml(entry.correlation_id.slice(-8)) + '</span>'
    : '<span class="log-corr-badge empty"></span>';
  return checkbox +
    '<span class="log-time">' + time + '</span>' +
    '<span class="log-level ' + escapeHtml(entry.level) + '">' + escapeHtml(entry.level) + '</span>' +
    '<span class="log-category">' + escapeHtml(entry.category) + '</span>' +
    corrBadge +
    '<span class="log-source">' + src + '</span>' +
    '<span class="log-message">' + msg + '</span>';
}

// ── Detail modal ─────────────────────────────────────────────────────────
let activeDetailEntry = null;

function openDetailModal(entry) {
  activeDetailEntry = entry;
  const title = host.querySelector('#log-detail-title');
  const body = host.querySelector('#log-detail-body');

  title.textContent = (entry.level || '').toUpperCase() + ' — ' + (entry.source || 'unknown');

  let html = '';
  html += detailField('Timestamp', escapeHtml(entry.ts));
  html += detailField('ID', escapeHtml(entry.id));
  html += detailField('Category', escapeHtml(entry.category));
  html += detailField('Level', '<span class="log-level ' + escapeHtml(entry.level) + '">' + escapeHtml(entry.level) + '</span>');
  html += detailField('Source', escapeHtml(entry.source || ''));
  html += detailField('Message', escapeHtml(entry.message || ''));

  if (entry.session_id) {
    html += detailField('Session ID', escapeHtml(entry.session_id));
  }
  if (entry.correlation_id) {
    html += detailField('Correlation ID',
      '<a href="#" class="log-trace-link" data-correlation-id="' + escapeHtml(entry.correlation_id) + '">' +
      '&#x1f517; ' + escapeHtml(entry.correlation_id) + '</a>');
  }

  body.innerHTML = html;
  detailModal.hidden = false;

  // Bind trace link click in modal
  const traceLink = body.querySelector('.log-trace-link');
  if (traceLink) {
    traceLink.addEventListener('click', (e) => {
      e.preventDefault();
      const corrId = traceLink.dataset.correlationId;
      if (corrId) {
        closeDetailModal();
        setTraceFilter(corrId);
      }
    });
  }
}

function closeDetailModal() {
  detailModal.hidden = true;
  activeDetailEntry = null;
}

function detailField(label, value) {
  return '<div class="log-detail-field">' +
    '<span class="log-detail-field-label">' + label + '</span>' +
    '<span class="log-detail-field-value">' + value + '</span>' +
    '</div>';
}

function copyDetailAs(format) {
  if (!activeDetailEntry) return;
  const text = format === 'json'
    ? JSON.stringify(activeDetailEntry, null, 2)
    : formatEntryAsText(activeDetailEntry);
  copyToClipboard(text);
}

// ── Selection & copy ─────────────────────────────────────────────────────
function handleTraceClick(e) {
  const clickedTrace = e.target.closest('.log-corr-badge');
  if (!clickedTrace) return false;
  e.stopPropagation();
  const corrId = clickedTrace.dataset.correlationId;
  if (corrId) {
    if (filterCorrelationId === corrId) clearTraceFilter();
    else setTraceFilter(corrId);
  }
  return true;
}

function handleSelectionClick(e, entryId, visIdx) {
  const clickedCheckbox = e.target.closest('.log-checkbox');

  if (e.shiftKey && lastClickedIndex >= 0) {
    const start = Math.min(lastClickedIndex, visIdx);
    const end = Math.max(lastClickedIndex, visIdx);
    for (let i = start; i <= end; i++) {
      const entry = getEntry(i);
      if (entry) selectedIds.add(entry.id);
    }
  } else if (clickedCheckbox || e.ctrlKey || e.metaKey) {
    if (selectedIds.has(entryId)) selectedIds.delete(entryId);
    else selectedIds.add(entryId);
  } else {
    const entry = buffer.find(en => en.id === entryId);
    if (entry) openDetailModal(entry);
    return;
  }
  lastClickedIndex = visIdx;
  updateSelectionUI();
  renderViewport();
}

function onRowClick(e) {
  const row = e.currentTarget;
  const entryId = row.dataset.entryId;
  const visIdx = Number.parseInt(row.dataset.visibleIndex, 10);
  if (!entryId) return;
  if (handleTraceClick(e)) return;
  handleSelectionClick(e, entryId, visIdx);
}

function updateSelectionUI() {
  const count = selectedIds.size;
  copySelectedBtn.style.display = count > 0 ? '' : 'none';
  host.querySelector('#log-deselect-btn').style.display = count > 0 ? '' : 'none';
  selectCountEl.textContent = String(count);
}

function copySelectedEntries() {
  if (selectedIds.size === 0) return;
  const entries = buffer.filter(e => selectedIds.has(e.id));
  entries.sort((a, b) => (a.ts || '').localeCompare(b.ts || ''));
  const text = entries.map(formatEntryAsText).join('\n\n');
  copyToClipboard(text);
}

// ── Scroll & status ──────────────────────────────────────────────────────
function onScroll() {
  const atBottom = viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - ROW_HEIGHT * 2;
  autoScroll = atBottom;
  jumpBtn.classList.toggle('visible', !atBottom && getVisibleCount() > 0);
  renderViewport();
}

function scheduleRender() {
  requestAnimationFrame(() => {
    updateEntryCount();
    renderViewport();
    if (autoScroll) scrollToBottom();
  });
}

// ── Helpers ──────────────────────────────────────────────────────────────
function scrollToBottom() {
  viewport.scrollTop = viewport.scrollHeight;
}

// The status dot doubles as the poll health indicator: live (green),
// reconnecting (amber, in-flight), disconnected (red), paused (idle).
function setStatus(status) {
  if (!statusDot) return;
  const STATUS_DOT_CLASS = { live: 'connected', disconnected: 'disconnected', reconnecting: 'reconnecting' };
  const dotClass = STATUS_DOT_CLASS[status] || '';
  statusDot.className = 'log-status-dot ' + dotClass;
  statusText.textContent = status;
}

function updateEntryCount() {
  const loaded = getVisibleCount();
  entryCountEl.textContent = loaded + ' loaded · ' + historyStatus();
  olderBtn.disabled = pages.loading || (!pages.older && !pages.expired);
  olderBtn.textContent = pages.expired ? 'Reload logs' : 'Load older logs';
  if (filterCorrelationId) host.querySelector('#log-trace-count').textContent = '(' + loaded + ' entries)';
}

function historyStatus() {
  if (pages.expired) return 'History expired';
  if (pages.loading) return 'Loading…';
  if (pages.older) return 'More available';
  if (pages.cleared) return 'History cleared';
  if (lastPollFailed && !buffer.length) return 'Disconnected';
  return 'End of history';
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }) +
    '.' + String(d.getMilliseconds()).padStart(3, '0');
}

function formatEntryAsText(entry) {
  let text = '[' + entry.ts + '] ' +
    (entry.level || '').toUpperCase() + ' [' + entry.category + '] ' +
    (entry.source || '') + ': ' +
    (entry.message || '');
  if (entry.session_id) text += '\n  sessionId: ' + entry.session_id;
  if (entry.correlation_id) text += '\n  correlationId: ' + entry.correlation_id;
  return text;
}

function copyToClipboard(text) {
  navigator.clipboard.writeText(text).then(() => {
    const prev = statusText.textContent;
    statusText.textContent = 'Copied!';
    setTimeout(() => { statusText.textContent = prev; }, 1500);
  }).catch(() => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy'); // NOSONAR — intentional fallback for browsers without navigator.clipboard support
    ta.remove();
  });
}
