import { get, post } from './api.js';
import { ConsoleDataList, button, element } from './console-data-list.js';
import { createVisiblePoller } from './polling.js';
import { gatewayPath, openTrace, remainingTime, updateCountdowns } from './gateway-actions.js';
import { formatTimestamp } from './operations-ui.js';

const mode = { key: 'mode', label: 'Mode' };
const decision = { key: 'decision', label: 'Decision' };
const status = { key: 'status', label: 'Status' };
const session = { key: 'session_id', label: 'Session ID' };
const correlation = { key: 'correlation_id', label: 'Correlation ID' };
const source = item => item.source === 'supervision_gateway' ? 'Supervision Gateway' : 'MCP-AQL';

function metric(label, value) {
  const card = element('div', 'gateway-metric');
  card.append(element('span', '', label), element('strong', '', String(value ?? '—')));
  return card;
}

function entitlementNotice(entitlement) {
  switch (entitlement.module_gateway) {
    case 'grace_read_only': {
      const since = entitlement.grace_started_at ? ' since ' + formatTimestamp(entitlement.grace_started_at) : '';
      const end = entitlement.grace_expires_at ? ' Grace ends ' + formatTimestamp(entitlement.grace_expires_at) + '.' : '';
      return 'Read-only grace period' + since + '.' + end + ' Renew the gateway subscription to resume supervision.';
    }
    case 'invalid': return 'The gateway entitlement is invalid. Check the entitlement configuration.';
    case 'not_configured': return 'The gateway entitlement is not configured.';
    case 'revoked': return 'The gateway entitlement has been revoked.';
    case 'disabled': return 'The gateway entitlement is disabled.';
    default: return '';
  }
}

function creditAlerts({ alerts, bundled_allowance: allowance, credits_used: used }) {
  const messages = new Map();
  function addThreshold(threshold, message) {
    messages.set(threshold, message || messages.get(threshold) || threshold + '% of bundled credits used.');
  }
  const percent = allowance ? used * 100 / allowance : 0;
  if (percent >= 80) addThreshold(percent >= 100 ? 100 : 80);
  for (const alert of alerts) {
    if (typeof alert === 'object') addThreshold(alert.threshold, alert.message);
    else if (typeof alert === 'number') addThreshold(alert);
    else if (/^\d+%?$/u.test(alert)) addThreshold(Number.parseInt(alert, 10));
    else messages.set(alert, alert);
  }
  return messages.values();
}

export function overview(data) {
  const { metering, entitlement } = data;
  const block = element('section', 'gateway-card');
  const stats = element('div', 'gateway-stats');
  stats.append(metric('Mode', data.mode), metric('Active sessions', data.active_sessions),
    metric('Active exchanges', data.active_exchanges), metric('Pending approvals', data.pending_confirmations),
    metric('Entitlement', entitlement.module_gateway.replaceAll('_', ' ')), metric('Retention', entitlement.retention));
  const badge = element('span', 'gateway-badge', data.ready ? 'Ready' : 'Not ready');
  badge.classList.toggle('gateway-warning', !data.ready);
  block.append(badge, stats);
  const notice = entitlementNotice(entitlement);
  if (notice) block.append(element('p', 'gateway-warning', notice));
  if (!metering.available) {
    block.append(element('p', '', 'Supervision Credit metering is currently unavailable.'));
    return block;
  }
  const { bundled_allowance: allowance, credits_used: used, remaining, deterministic_checks, period, over_limit_policy } = metering;
  const meter = element('progress');
  meter.setAttribute('aria-label', 'Bundled Supervision Credits used');
  meter.max = Math.max(1, allowance);
  meter.value = Math.min(meter.max, used);
  block.append(element('h3', '', 'Supervision Credits · ' + period),
    element('p', '', used + ' of ' + allowance + ' bundled credits used · ' + remaining + ' remaining'), meter,
    element('p', '', deterministic_checks + ' deterministic checks cost 0 credits · Over-limit policy · ' + over_limit_policy),
    element('p', '', metering.overage_credits + ' overage credits · ' + metering.overage_spend_cents + '¢ spent' +
      (metering.spend_cap_cents == null ? '' : ' of ' + metering.spend_cap_cents + '¢ cap')));
  for (const message of creditAlerts(metering)) block.append(element('p', 'gateway-warning', message));
  return block;
}

function ledgerConfig(ctx) {
  const path = gatewayPath + '/ledger';
  return {
    label: 'Supervision Gateway ledger', empty: 'No supervised actions yet.', drawer: true,
    columns: [
      { key: 'created_at', label: 'When', value: item => formatTimestamp(item.created_at ?? item.timestamp) },
      { key: 'effect_id', label: 'Effect ID' }, { key: 'tool_name', label: 'Action', value: item =>
        item.tool_name ?? item.tool ?? item.action_summary ?? item.action ?? item.summary },
      mode, decision, status, session, correlation,
    ],
    sortableFields: ['created_at', 'effect_id', 'mode', 'decision', 'status', 'session_id', 'correlation_id'],
    filterFacets: [status, decision, { ...mode, options: ['off', 'observe', 'enforce'] }, session, correlation,
      { key: 'since', label: 'From', type: 'datetime-local' }, { key: 'until', label: 'Through', type: 'datetime-local' }],
    async fetchPage({ page, limit, sortBy, sortDir, q, filters, signal }) {
      const query = new URLSearchParams({ page, page_size: limit, sort_by: sortBy, sort_dir: sortDir, ...filters });
      if (q) query.set('q', q);
      const { status: code, body } = await get(path + '?' + query, { signal });
      if (code !== 200 || !body?.items) throw new Error('The ledger could not be loaded. Check your filters or retry.');
      return { items: body.items, page: { next_cursor: body.page < body.total_pages ? String(body.page + 1) : null } };
    },
    async renderDetail(item, signal, highlight) {
      const result = await get(path + '/' + encodeURIComponent(item.effect_id), { signal });
      if (result.status !== 200 || !result.body?.effect_id) throw new Error('This effect is unavailable.');
      const record = result.body;
      const detail = element('div', 'gateway-trace');
      detail.append(element('h3', '', record.effect_id),
        button('Open Deep Trace in Gateway Console', () => openTrace({ effect_id: record.effect_id }, ctx.toast)));
      if (ctx.hasRoute('GET', '/admin/audit/approvals')) {
        for (const { key, label } of [session, correlation]) {
          const value = record[key] ?? item[key];
          if (value) detail.append(button('Gatekeeper audit by ' + label, () => ctx.viewCorrelated('audit', { [key]: value })));
        }
      }
      const pre = element('pre');
      pre.append(highlight(JSON.stringify(record, null, 2)));
      detail.append(pre);
      return detail;
    },
  };
}

function approvalActions(item, ctx, refresh) {
  const actions = element('div', 'gateway-actions');
  const timer = element('time', '', remainingTime(item.expires_at));
  timer.dataset.expiresAt = item.expires_at;
  actions.append(timer);
  const controls = [];
  async function submit(action) {
    for (const control of controls) control.disabled = true;
    try {
      const gateway = item.source === 'supervision_gateway';
      const sessionId = encodeURIComponent(item.session_id);
      const id = encodeURIComponent(gateway ? item.approval_id.slice('gateway-'.length) : item.approval_id);
      const result = gateway
        ? await post(gatewayPath + '/approvals/' + id + '/decision', { body: { session_id: item.session_id, decision: action } })
        : await post('/me/sessions/' + sessionId + '/approvals/' + id + '/' + action, { body: {} });
      if (result.status === 409) ctx.toast('This request expired or was already decided.', 'warn');
      else if (result.status === 200) ctx.toast('Decision recorded.', 'success');
      else throw new Error('Approval update failed');
      refresh();
    } catch {
      ctx.toast('Could not update the request. Refresh and try again.', 'error');
      for (const control of controls) control.disabled = false;
    }
  }
  for (const action of ['approve', 'deny']) {
    if (action === 'approve' && !item.allowed_scopes.includes('once')) continue;
    const control = button(action === 'approve' ? 'Approve' : 'Deny', () => submit(action));
    control.dataset.approvalAction = action;
    control.disabled = Date.parse(item.expires_at) <= Date.now();
    controls.push(control);
    actions.append(control);
  }
  return actions;
}

// Both approval feeds are complete snapshots. Search and page the combined
// snapshot, leaving the separately paginated ledger on the server.
function approvalsConfig(ctx, read, refresh) {
  return {
    label: 'Pending approvals', empty: 'No requests waiting for approval.', pageSize: 10,
    columns: [{ key: 'requested_at', label: 'Requested', value: item => formatTimestamp(item.requested_at) },
      { key: 'source', label: 'Source', value: source, className: () => 'gateway-badge' },
      { key: 'tool_name', label: 'Tool' }, { key: 'reason', label: 'Summary' }, session],
    sortableFields: ['requested_at', 'source', 'tool_name', 'session_id'],
    filterFacets: [{ key: 'source', label: 'Source', options: ['MCP-AQL', 'Supervision Gateway'] }, session],
    fetchPage({ filters, q, page, limit, sortBy, sortDir }) {
      const rows = read().filter(item => (!filters.source || source(item) === filters.source)
        && (!filters.session_id || item.session_id === filters.session_id)
        && [item.tool_name, item.reason, source(item), item.session_id].join(' ').toLowerCase().includes(q.toLowerCase()));
      rows.sort((a, b) => String(a[sortBy]).localeCompare(String(b[sortBy])) * (sortDir === 'asc' ? 1 : -1));
      return { items: rows.slice((page - 1) * limit, page * limit), page: { next_cursor: rows.length > page * limit } };
    },
    renderAction: item => approvalActions(item, ctx, refresh),
    renderDetail(item) {
      return element('pre', '', JSON.stringify(item.tool_input_detail ?? item.tool_input_digest, null, 2));
    },
  };
}

export function init(host, ctx) {
  const summary = element('div');
  const notice = element('p', 'gateway-warning');
  notice.setAttribute('role', 'status');
  const approvals = element('section', 'gateway-queue');
  const ledger = element('section', 'gateway-ledger');
  host.replaceChildren(element('h2', 'audit-title', 'Supervision Gateway'), summary,
    element('h3', '', 'Approvals'), notice, approvals, element('h3', '', 'Audit ledger'), ledger);
  const list = new ConsoleDataList(ledger, ledgerConfig(ctx));
  let snapshot;
  const queue = new ConsoleDataList(approvals, approvalsConfig(ctx, () => snapshot ?? [], () => poller.refresh()));
  async function readStatus(signal) {
    const result = await get(gatewayPath + '/status', { signal });
    if (signal.aborted) return;
    if (result.status !== 200 || !result.body?.linked) throw new Error('Gateway status unavailable');
    summary.replaceChildren(overview(result.body));
  }
  async function readQueue(signal) {
    const result = await get(gatewayPath + '/approvals', { signal });
    if (signal.aborted) return;
    if (result.status !== 200 || !result.body?.approvals) throw new Error('Approval queue unavailable');
    notice.textContent = result.body.gateway_unavailable ? 'Gateway approvals are temporarily unavailable.' : '';
    if (JSON.stringify(snapshot) !== JSON.stringify(result.body.approvals)) {
      snapshot = result.body.approvals;
      queue.go(queue.page);
    }
  }
  const poller = createVisiblePoller(async signal => {
    const [health, pending] = await Promise.allSettled([readStatus(signal), readQueue(signal)]);
    if (signal.aborted) return;
    if (health.status === 'rejected') summary.replaceChildren(element('p', 'gateway-warning', 'Gateway status unavailable. Retrying…'));
    if (pending.status === 'rejected') notice.textContent = 'Could not refresh approvals. Retrying…';
  });
  let timer;
  function visibility() {
    clearInterval(timer);
    if (host.hidden || document.hidden) {
      poller.stop();
    } else {
      poller.start();
      timer = setInterval(() => updateCountdowns(approvals), 1000);
    }
  }
  function correlate(event) {
    list.applyFilters(event.detail);
    ledger.scrollIntoView?.({ block: 'nearest' });
  }
  globalThis.addEventListener('dh:correlate-gateway', correlate);
  globalThis.addEventListener('dh:tab-activated', visibility);
  document.addEventListener('visibilitychange', visibility);
  list.activate();
  queue.activate();
  visibility();
  return () => {
    clearInterval(timer);
    poller.stop();
    list.destroy();
    queue.destroy();
    globalThis.removeEventListener('dh:correlate-gateway', correlate);
    globalThis.removeEventListener('dh:tab-activated', visibility);
    document.removeEventListener('visibilitychange', visibility);
  };
}
