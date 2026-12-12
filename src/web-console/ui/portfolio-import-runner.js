import { importRequest, PORTFOLIO_TYPES } from './portfolio-import-source.js';
import { locateDiagnostic } from './portfolio-import-locations.js';
import { maskCredentialText } from './portfolio-import-secrets.js';

const OUTCOMES = new Set(['created', 'updated', 'skipped', 'renamed', 'quarantined', 'invalid']);
const MAX_RETRY_MS = 65_000;
const MAX_RETRIES = 2;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

const ISSUE_LABELS = {
  invalid_item_shape: 'malformed import item',
  invalid_name: 'invalid name',
  name_changes_on_load: 'name changes when loaded',
  missing_content: 'missing content',
  content_too_large: 'content too large',
  metadata_too_large: 'metadata too large',
  invalid_metadata: 'invalid metadata',
  invalid_tags: 'invalid tags',
  too_many_tags: 'too many tags',
  invalid_frontmatter: 'invalid title or description fields',
  missing_description: 'missing description',
  unicode_confusable: 'confusable Unicode',
  plausible_credential: 'possible credential',
  invalid_memory_structure: 'invalid memory structure',
  system_owned_entry_field: 'contains system-owned memory fields',
  security_content_rejected: 'blocked by security scan',
  max_elements_reached: 'element limit reached',
  max_storage_reached: 'storage limit reached',
  invalid_definition: 'invalid definition',
  too_large: 'over upload limits',
  unreadable: 'unreadable or unparseable',
  quota_exceeded: 'plan limit reached',
  write_not_entitled: 'writes blocked by plan',
  existing_definition_unreadable: 'could not read existing definition',
  conflict: 'conflict with existing definition',
};

const LEGACY_REASONS = {
  invalid_item: 'invalid_item_shape',
  quota_exceeded: 'quota_exceeded',
  write_not_entitled: 'write_not_entitled',
  existing_definition_unreadable: 'existing_definition_unreadable',
  conflict: 'conflict',
};

function rejectionReason({ reason, code }) {
  if (typeof reason === 'string' && reason !== 'invalid_definition' && Object.hasOwn(ISSUE_LABELS, reason)) return reason;
  return typeof code === 'string' && Object.hasOwn(LEGACY_REASONS, code) ? LEGACY_REASONS[code] : 'invalid_definition';
}

function counts() {
  return { created: 0, updated: 0, skipped: 0, renamed: 0, quarantined: 0, invalid: 0 };
}

function summarizeItems(summary, items, chunk, plan) {
  for (const item of items) {
    const { index, outcome, code } = item;
    const definition = chunk[index];
    const { type } = definition;
    summary.totals[outcome] += 1;
    if (Object.hasOwn(summary.byType, type)) summary.byType[type][outcome] += 1;
    if (outcome === 'invalid') summary.rejected.add(definition);
    if (outcome === 'created' || outcome === 'updated' || outcome === 'renamed') summary.readyDefinitions.add(definition);
    if (outcome === 'quarantined' || outcome === 'invalid') summarizeFinding(summary, item, definition, plan);
    if (outcome !== 'invalid') continue;
    if (code === 'quota_exceeded') summary.quotaRejected += 1;
    if (code === 'write_not_entitled') summary.writeDenied += 1;
  }
}

function summarizeFinding(summary, item, definition, plan) {
  const locations = plan.locations?.get(definition);
  const path = plan.paths.get(definition);
  const diagnostics = Array.isArray(item.diagnostics) ? item.diagnostics.map(value => ({
    ...locateDiagnostic(value, locations), fieldLine: value.line,
  })) : [];
  summary.issues.push({ label: ISSUE_LABELS[rejectionReason(item)], path });
  if (!diagnostics.length && item.outcome === 'invalid') {
    diagnostics.push(sourceDiagnostic(rejectionReason(item)));
  }
  if (!diagnostics.length) return;
  summary.findings.push({
    definition, path: path ?? maskCredentialText(definition.display_name ?? definition.name ?? 'Element'),
    outcome: item.outcome, diagnostics, acknowledgment: item.acknowledgment, trust: item.trust_acknowledgment, rename: item.rename_preview,
  });
}

function sourceDiagnostic(reason) {
  return { ruleId: reason, category: 'Import issue', fieldPath: 'item', detail: ISSUE_LABELS[reason],
    severity: 'error', disposition: 'blocked_structure' };
}

function newSummary(issues) {
  const totals = counts();
  const byType = Object.fromEntries(Array.from(PORTFOLIO_TYPES, type => [type, counts()]));
  totals.invalid = issues.length;
  let oversized = 0;
  for (const { type, reason } of issues) {
    if (Object.hasOwn(byType, type)) byType[type].invalid += 1;
    if (reason === 'too_large') oversized += 1;
  }
  return {
    totals, byType, oversized, unreadable: issues.length - oversized, quotaRejected: 0, writeDenied: 0,
    rejected: new Set(), readyDefinitions: new Set(),
    findings: issues.map(issue => issue.diagnostics?.length ? issue : { ...issue, diagnostics: [sourceDiagnostic(issue.reason)] }),
    issues: issues.map(({ reason, path }) => ({ label: ISSUE_LABELS[reason], path })),
    before: null, limits: null, delta: { elementCount: 0, storageBytes: 0 }, completed: 0, failure: null,
  };
}

function safeUsage(usage) {
  return Number.isSafeInteger(usage?.elementCount) && Number.isSafeInteger(usage?.storageBytes);
}

function addQuota(summary, quota) {
  if (!safeUsage(quota?.delta)) return;
  summary.delta.elementCount += quota.delta.elementCount;
  summary.delta.storageBytes += quota.delta.storageBytes;
  if (summary.before === null && safeUsage(quota.before)) summary.before = quota.before;
  if (quota.limits) summary.limits = quota.limits;
}

function retryDelay(header) {
  const value = header?.trim();
  if (!value) return 1000;
  if (/^\d+$/u.test(value)) return Math.min(Number.MAX_SAFE_INTEGER, Math.max(1000, Number(value) * 1000));
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(1000, date - Date.now()) : 1000;
}

async function requestWithRetry(send, body, key, onWait, wait, remaining = MAX_RETRIES) {
  const result = await send(body, key);
  if (result.status !== 429) return result;
  const delay = retryDelay(result.headers?.get('retry-after'));
  if (remaining === 0 || delay > MAX_RETRY_MS) return result;
  onWait(Math.ceil(delay / 1000));
  await wait(delay);
  return requestWithRetry(send, body, key, onWait, wait, remaining - 1);
}

function validOutcomes(items, count) {
  if (!Array.isArray(items) || items.length !== count) return false;
  const seen = new Set();
  for (const item of items) {
    if (!Number.isInteger(item?.index) || item.index < 0 || item.index >= count ||
        seen.has(item.index) || !OUTCOMES.has(item.outcome)) return false;
    seen.add(item.index);
  }
  return true;
}

function statusFailure(status, headers) {
  switch (status) {
    case 401: return 'The session has expired. Sign in again and retry.';
    case 402: return 'Your plan does not allow this import. Check Billing for quota or read-only grace status.';
    case 403: return 'The request was denied. Check that your session and CSRF credentials are current.';
    case 404: return 'Portfolio import is unavailable on this server.';
    case 413: return 'The server rejected the chunk size. Try a smaller selection or remove oversized definitions.';
    case 429: return `The server is rate limiting imports. Try again in ${Math.ceil(retryDelay(headers?.get('retry-after')) / 1000)} seconds.`;
    case 503: return 'The server is temporarily unavailable.';
    default: return 'The server could not confirm this chunk.';
  }
}

/**
 * @typedef {{status: number, body?: any, headers?: {get: (key: string) => string | null}}} ImportResponse
 * @typedef {{
 *   send: (body: ReturnType<typeof importRequest>, key: string) => Promise<ImportResponse>,
 *   progress?: (message: string) => void,
 *   wait?: (ms: number) => Promise<void>,
 *   choices?: Map<object, { required: boolean, selected: boolean, fields: object }>,
 * }} ImportTransport
 */

/**
 * @param {ReturnType<import('./portfolio-import-source.js').chunkPortfolio>} plan
 * @param {'dry_run' | 'commit'} mode
 * @param {'skip' | 'overwrite' | 'rename'} onConflict
 * @param {ImportTransport} transport
 */
export async function runPortfolioImport(plan, mode, onConflict, transport) {
  const { send, progress = () => {}, wait = pause, choices } = transport;
  const summary = newSummary(plan.issues);
  const chunks = mode === 'commit' && choices
    ? plan.chunks.map(chunk => chunk.filter(definition => isSelected(choices.get(definition)))).filter(chunk => chunk.length)
    : plan.chunks;
  const totalChunks = chunks.length;

  async function runChunk(index) {
    if (index === totalChunks) return;
    const chunk = chunks[index];
    const position = `${index + 1} of ${totalChunks}`;
    progress(`Chunk ${position}…`);
    const payload = mode === 'commit' && choices
      ? chunk.map(definition => applyChoices(definition, choices.get(definition)))
      : chunk;
    const exportedAt = plan.localDefinitions?.get(chunk[0]) ? null : plan.exportedAt;
    const body = importRequest(payload, exportedAt, mode, onConflict);
    const key = crypto.randomUUID();
    const response = await requestWithRetry(send, body, key, seconds => {
      progress(`Chunk ${position} rate limited. Retrying in ${seconds} seconds…`);
    }, wait).catch(() => null);
    const failure = chunkFailure(response, chunk.length);
    if (failure) {
      summary.failure = failureMessage(mode, position, response?.status, failure, summary.completed, totalChunks);
      return;
    }
    summarizeItems(summary, response.body.items, chunk, plan);
    addQuota(summary, response.body.quota);
    summary.completed += 1;
    return runChunk(index + 1);
  }

  await runChunk(0);
  return summary;
}

function failureMessage(mode, position, status, reason, completed, totalChunks) {
  const code = status && status !== 200 ? ` (HTTP ${status})` : '';
  const prefix = `${mode === 'dry_run' ? 'Preview' : 'Import'} stopped on chunk ${position}${code}. ${reason}`;
  if (mode === 'dry_run') return `${prefix} Nothing was changed in your portfolio.`;
  return `${prefix} ${completed} of ${totalChunks} chunks confirmed. Check your portfolio before retrying.`;
}

function chunkFailure(response, count) {
  if (!response) return 'The connection failed.';
  if (response.status !== 200) return statusFailure(response.status, response.headers);
  if (!validOutcomes(response.body?.items, count)) return 'The server returned an incomplete report.';
  return null;
}

function isSelected(choice) {
  return !choice?.required || choice.selected;
}

function applyChoices(definition, choice) {
  return choice?.selected ? { ...definition, ...choice.fields } : definition;
}

/** @param {ReturnType<typeof counts>} totals */
export function outcomeText(totals) {
  return `${totals.created} new, ${totals.updated} updated, ${totals.skipped} skipped, ${totals.renamed} renamed, ${totals.quarantined} quarantined, ${totals.invalid} invalid`;
}

function quotaLine(delta, before, limit, label) {
  const signed = `${delta > 0 ? '+' : ''}${delta.toLocaleString()} ${label}`;
  if (!Number.isSafeInteger(before)) return signed;
  const after = Math.max(0, before + delta).toLocaleString();
  const cap = Number.isSafeInteger(limit) ? ` of ${limit.toLocaleString()}` : '';
  return `${signed} (${after}${cap} total)`;
}

/** @param {ReturnType<typeof newSummary>} summary */
export function quotaText(summary) {
  const { before, delta, limits } = summary;
  return [
    quotaLine(delta.elementCount, before?.elementCount, limits?.maxElements, 'elements'),
    quotaLine(delta.storageBytes, before?.storageBytes, limits?.maxStorageBytes, 'storage bytes'),
  ].join(' · ');
}

/** @param {ReturnType<typeof newSummary>} summary */
export function importIssueMessages(summary) {
  const messages = [];
  if (summary.oversized) messages.push(`${summary.oversized} of the selected definitions exceeded the upload limits. Split or trim them and preview again.`);
  if (summary.unreadable) messages.push(`Could not read or parse ${summary.unreadable} of the selected files. Check their format and try again.`);
  if (summary.quotaRejected) messages.push(`A plan limit blocked ${summary.quotaRejected} of the selected elements. Check Billing or free up capacity.`);
  if (summary.writeDenied) messages.push(`Your current plan blocked writes for ${summary.writeDenied} of the selected elements. Check Billing.`);
  return messages;
}

/** @param {ReturnType<typeof newSummary>} summary */
export function validationIssueText(summary) {
  const grouped = new Map();
  for (const { label } of summary.issues) grouped.set(label, (grouped.get(label) ?? 0) + 1);
  const reasons = [...grouped].sort((left, right) => right[1] - left[1]);
  const summaryParts = reasons.map(([label, count]) => `${count.toLocaleString()} ${label}`).join(', ');
  return `Validation issues: ${summaryParts}`;
}

function exceedsLimit(before, delta, limit) {
  return Number.isSafeInteger(limit) && delta > 0 && before + delta > limit;
}

/** @param {ReturnType<typeof newSummary>} summary */
export function projectedQuotaWarning({ before, delta, limits }) {
  if (!before || !limits) return '';
  const overElements = exceedsLimit(before.elementCount, delta.elementCount, limits.maxElements);
  const overStorage = exceedsLimit(before.storageBytes, delta.storageBytes, limits.maxStorageBytes);
  return overElements || overStorage
    ? 'The combined preview exceeds your plan limits. Some elements may be refused. Check Billing or reduce your selection.'
    : '';
}
