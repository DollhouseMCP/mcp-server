/** Elevated audit views share list behavior but retain their own privacy projections. */
import { get, openStream } from './api.js';
import { ConsoleDataList, button, element } from './console-data-list.js';
import { bindGroupKeys } from './keyboard-nav.js';
import { formatTimestamp, responseDetail } from './operations-ui.js';

const EXPORT_RECORD_CAP = 10_000;
const when = { key: 'occurred_at', label: 'When', value: item => formatTimestamp(item.occurred_at) };
const actor = { key: 'actor', label: 'Actor', value: item => item.actor_sub ?? item.actor_user_id };
const operation = { key: 'operation', label: 'Operation' };
const result = { key: 'result', label: 'Result' };
const integrity = {
  key: 'integrity', label: 'Integrity',
  value: item => item.integrity?.status === 'not_available' ? 'not recorded' : item.integrity?.status,
  className: item => `audit-chip audit-chip--${cssToken(item.integrity?.status)}`,
};
const actorFilter = { key: 'actor', label: 'Actor or ID', maxLength: 320 };
const definitions = [
  {
    id: 'admin', label: 'Admin actions', empty: 'No administrative actions have been recorded.',
    columns: [when, actor, operation, { key: 'capability', label: 'Capability' },
      { key: 'target', label: 'Target', value: item => item.target_user_id ?? item.resource_id }, result, integrity],
    filterFacets: [operation, actorFilter, { ...result, options: ['approved', 'failed', 'replayed', 'rejected', 'conflict'] }],
    detail: adminDetail,
  },
  {
    id: 'approvals', label: 'Approvals', empty: 'No approval decisions have been recorded.',
    columns: [when, { key: 'tool_name', label: 'Tool' }, operation, result,
      { key: 'decision_source', label: 'Decided by' }, integrity,
      { key: 'model_integrity', label: 'Model alerts',
        value: item => item.model_integrity?.anomalies.join(', ') || '—',
        className: item => item.model_integrity?.anomalies.length ? 'audit-chip audit-chip--model' : '' }],
    filterFacets: [{ key: 'tool_name', label: 'Tool' }, operation, { key: 'decision_source', label: 'Source' },
      { key: 'session_id', label: 'Session ID' }, { key: 'correlation_id', label: 'Correlation ID' },
      { ...result, options: ['approved', 'denied', 'errored', 'allow', 'deny', 'ask', 'outage'] }],
    detail: approvalDetail,
  },
  {
    id: 'authentication', label: 'Authentication', empty: 'No authentication events have been recorded.',
    columns: [when, { key: 'event', label: 'Event' }, actor, result,
      { key: 'error_code', label: 'Error' }, { key: 'client_ip', label: 'Client' }],
    filterFacets: [{ key: 'event', label: 'Event' }, actorFilter, result],
    detail: authenticationDetail,
  },
];

let sections = [];

export function init(host, { hasRoute = () => false, gatewayLinked, viewCorrelated } = {}) {
  destroy();
  const nav = element('div', 'audit-nav');
  nav.setAttribute('role', 'tablist');
  nav.setAttribute('aria-label', 'Audit views');
  host.replaceChildren(element('h2', 'audit-title', 'Audit'),
    element('p', 'audit-sub', 'Read-only activity. Filters match exact values. Times are local.'), nav);
  for (const definition of definitions) {
    const path = `/admin/audit/${definition.id}`;
    if (!hasRoute('GET', path)) continue;
    const tab = button(definition.label, () => selectSection(definition.id));
    tab.className = 'audit-nav-item';
    tab.dataset.auditNav = definition.id;
    tab.setAttribute('role', 'tab');
    const panel = element('div');
    panel.className = 'audit-panel';
    panel.dataset.auditPanel = definition.id;
    panel.setAttribute('role', 'tabpanel');
    panel.id = `audit-${definition.id}`;
    panel.setAttribute('aria-label', definition.label);
    tab.setAttribute('aria-controls', panel.id);
    nav.append(tab);
    host.append(panel);
    const cleanup = definition.id === 'admin' && hasRoute('GET', `${path}/export`)
      ? mountExport(panel, `${path}/export`) : null;
    sections.push({ tab, panel, cleanup, list: new ConsoleDataList(panel, auditConfig(definition, path, gatewayLinked && viewCorrelated)) });
  }
  if (!sections.length) {
    nav.replaceWith(element('div', 'panel-placeholder', 'No audit records are available in this deployment.'));
    return;
  }
  globalThis.addEventListener?.('dh:correlate-audit', showCorrelated);
  bindGroupKeys(nav, '[data-audit-nav]');
  selectSection(sections[0].tab.dataset.auditNav);
}

function showCorrelated(event) {
  const approvals = sections.find(section => section.tab.dataset.auditNav === 'approvals');
  if (!approvals) return;
  approvals.list.applyFilters(event.detail);
  selectSection('approvals');
}

export function destroy() {
  globalThis.removeEventListener?.('dh:correlate-audit', showCorrelated);
  for (const section of sections) {
    section.list.destroy();
    section.cleanup?.();
  }
  sections = [];
}

function selectSection(id) {
  for (const { tab, panel, list } of sections) {
    const active = id === tab.dataset.auditNav;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    panel.hidden = !active;
    if (active) list.activate();
  }
}

function auditConfig(definition, path, viewCorrelated) {
  return {
    ...definition,
    selectable: true,
    sortableFields: definition.columns.map(column => column.key).filter(key => !['integrity', 'model_integrity'].includes(key)),
    filterFacets: [...definition.filterFacets,
      { key: 'from', label: 'From', type: 'datetime-local' }, { key: 'to', label: 'Through', type: 'datetime-local' }],
    async fetchPage({ signal, filters, q, cursor, ...paging }) {
      const query = new URLSearchParams({ ...paging, ...filters });
      if (q) query.set('q', q);
      if (cursor) query.set('cursor', cursor);
      const response = await get(`${path}?${query}`, { signal });
      if (response.status !== 200 || !Array.isArray(response.body?.items)) {
        throw new Error(elevationHint(response) ?? responseDetail(response, 'These records could not be loaded.'));
      }
      return response.body;
    },
    async renderDetail(item, signal, highlight) {
      // Authentication exposes only the list projection. Other details must
      // still pass the stricter five-minute elevation check.
      if (definition.id === 'authentication') return definition.detail(item, highlight);
      const response = await get(`${path}/${encodeURIComponent(item.id)}`, { signal });
      if (response.status !== 200 || !response.body) {
        throw new Error(elevationHint(response) ?? responseDetail(response, 'This record could not be opened.'));
      }
      const detail = definition.detail(response.body, highlight);
      if (definition.id === 'approvals' && viewCorrelated) {
        for (const key of ['session_id', 'correlation_id']) {
          const value = response.body[key];
          if (value) detail.append(button('Gateway ledger by ' + key.replace('_', ' '),
            () => viewCorrelated('gateway', { [key]: value })));
        }
      }
      return detail;
    },
  };
}

function mountExport(panel, exportPath) {
  const container = element('div', 'audit-export');
  panel.append(container);
  const exportRun = { state: 'idle', count: 0, message: '', href: null, capped: false };
  let exportStream = null;

  function resetExportDownload() {
    if (exportRun.href) URL.revokeObjectURL(exportRun.href);
    exportRun.href = null;
  }

  function finishExport(records, { capped = false } = {}) {
    exportStream = null;
    resetExportDownload();
    exportRun.capped = capped;
    exportRun.state = 'ready';
    exportRun.href = URL.createObjectURL(
      new Blob([JSON.stringify(records, null, 2)], { type: 'application/json' }),
    );
    render();
  }

  /**
   * A finite export, not a subscription: records accumulate until the server
   * sends `end`, and the stream is never reopened on its own.
   */
  function startExport() {
    if (exportStream) return;
    const records = [];
    resetExportDownload();
    exportRun.state = 'running';
    exportRun.count = 0;
    exportRun.message = '';
    exportRun.capped = false;
    render();

    exportStream = openStream(exportPath, {
      onEvent(frame) {
        if (frame.event === 'end') {
          finishExport(records);
          return;
        }
        if (frame.event !== 'update') return;
        try {
          records.push(JSON.parse(frame.data));
        } catch {
          return;
        }
        exportRun.count = records.length;
        if (records.length >= EXPORT_RECORD_CAP) {
          // Stopping from inside the stream's own callback is safe: stop() only
          // aborts the controller, and openStream suppresses onError once the
          // signal is aborted, so nothing re-enters this handler.
          exportStream?.stop();
          finishExport(records, { capped: true });
          return;
        }
        renderExportStatus();
      },
      onError(error) {
        exportStream = null;
        exportRun.state = 'error';
        exportRun.message = /\b401\b/.test(String(error?.message))
          ? 'The export needs a more recent sign-in. Confirm your identity, then try again.'
          : 'The export stopped before it finished. No file was produced.';
        render();
      },
    });
  }

  function cancelExport() {
    if (!exportStream) return;
    exportStream.stop();
    exportStream = null;
    exportRun.state = 'cancelled';
    render();
  }

  /** Progress ticks every record; repainting the whole panel would fight the DOM. */
  function renderExportStatus() {
    const status = container?.querySelector('[data-audit-export-status]');
    if (status) status.textContent = exportProgressText();
  }

  function exportProgressText() {
    if (exportRun.state === 'running') return `Exporting… ${exportRun.count} records`;
    if (exportRun.state === 'cancelled') return `Cancelled after ${exportRun.count} records.`;
    if (exportRun.state === 'ready') {
      return exportRun.capped
        ? `Stopped at the ${EXPORT_RECORD_CAP.toLocaleString()} record limit. This file is incomplete.`
        : `${exportRun.count.toLocaleString()} records ready to download.`;
    }
    return exportRun.message;
  }

  function render() {
    const running = exportRun.state === 'running';
    const control = running ? button('Cancel export', cancelExport) : button('Export all records', startExport);
    control.setAttribute(running ? 'data-audit-export-cancel' : 'data-audit-export', '');
    container.replaceChildren(control);
    if (exportRun.href) {
      const link = element('a', 'btn btn-primary', 'Download');
      link.href = exportRun.href;
      link.download = 'admin-audit-export.json';
      container.append(link);
    }
    const status = element('span', 'audit-export-status', exportProgressText());
    status.classList.toggle('audit-export-status--error', exportRun.state === 'error');
    status.setAttribute('role', 'status');
    status.dataset.auditExportStatus = '';
    container.append(status);
  }

  render();
  return () => {
    exportStream?.stop();
    resetExportDownload();
    container.remove();
  };
}

/**
 * The list and detail routes sit on different elevation tiers, so a step-up
 * failure here is expected rather than exceptional. The shell drives the actual
 * re-authentication; this only explains why the record did not open.
 */
function elevationHint(response) {
  const code = response?.body?.code ?? response?.body?.type;
  if (response?.status === 401 && typeof code === 'string' && code.includes('step_up')) {
    return 'This record needs a more recent sign-in. Confirm your identity, then try again.';
  }
  return null;
}

/** Reduce a server-supplied value to something safe to use as a class suffix. */
function cssToken(value) {
  return String(value ?? '').replaceAll(/[^a-zA-Z0-9_-]/g, '') || 'unknown';
}

function detailBlock(fields, highlight, note) {
  const section = element('section', 'audit-detail');
  const grid = element('dl', 'audit-detail-grid');
  for (const [label, value] of fields) {
    const pair = element('div');
    const description = element('dd');
    description.append(highlight(value || '—'));
    pair.append(element('dt', '', label), description);
    grid.append(pair);
  }
  section.append(grid);
  if (note) {
    const paragraph = element('p', 'audit-detail-note');
    paragraph.append(highlight(note));
    section.append(paragraph);
  }
  return section;
}

function adminDetail(record, highlight) {
  const section = detailBlock([
    ['Occurred', when.value(record)], ['Actor', actor.value(record)], ['Actor ID', record.actor_user_id],
    ['Actor role', record.actor_capability_role ?? record.actor_role], ['Capability', record.capability],
    ['Operation', record.operation], ['Endpoint', record.endpoint], ['Result', record.result],
    ['Error', record.error_code], ['Target user', record.target_user_id],
    ['Resource', [record.resource_kind, record.resource_id].filter(Boolean).join(' ')],
    ['Correlation', record.correlation_id], ['Client', record.client_ip], ['Integrity', integrity.value(record)],
  ], highlight, record.integrity?.reason);
  for (const [label, data] of [['Arguments', record.args_redacted], ['Result detail', record.result_detail_redacted]]) {
    if (!data || !Object.keys(data).length) continue;
    const block = element('section', 'audit-payload');
    const pre = element('pre');
    pre.append(highlight(JSON.stringify(data, null, 2)));
    block.append(element('h4', '', label), pre);
    section.append(block);
  }
  return section;
}

function approvalDetail(record, highlight) {
  const report = record.model_integrity;
  return detailBlock([
    ...(report ? [['Model alerts', report.anomalies.join(', ')], ['Provider', report.provider],
      ['Requests observed', String(report.reqs)]] : []),
    ['Occurred', when.value(record)], ['Session', record.session_id], ['Tool', record.tool_name],
    ['Operation', record.operation], ['Result', record.result], ['Decided by', record.decision_source],
    ['Account correlation', record.account_correlation_id], ['Correlation', record.correlation_id],
    ['Integrity', integrity.value(record)],
  ], highlight, record.integrity?.status === 'not_available' ? 'Chain verification is unavailable for this record.' : '');
}

function authenticationDetail(record, highlight) {
  return detailBlock([
    ['Occurred', when.value(record)], ['Event', record.event], ['Actor', actor.value(record)],
    ['Actor ID', record.actor_user_id], ['Capability', record.capability], ['Result', record.result],
    ['Error', record.error_code], ['Client', record.client_ip], ['User agent', record.user_agent],
    ['Correlation', record.correlation_id],
  ], highlight);
}
