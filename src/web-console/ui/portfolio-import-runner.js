import { importRequest, PORTFOLIO_TYPES } from './portfolio-import-source.js';

const OUTCOMES = new Set(['created', 'updated', 'skipped', 'renamed', 'invalid']);
const MAX_RETRY_MS = 65_000;
const MAX_RETRIES = 2;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function counts() {
  return { created: 0, updated: 0, skipped: 0, renamed: 0, invalid: 0 };
}

function summarizeItems(summary, items, chunk) {
  for (const { index, outcome, code } of items) {
    const type = chunk[index]?.type;
    summary.totals[outcome] += 1;
    if (Object.hasOwn(summary.byType, type)) summary.byType[type][outcome] += 1;
    if (code === 'quota_exceeded') summary.quotaRejected += 1;
    if (code === 'write_not_entitled') summary.writeDenied += 1;
  }
}

function newSummary(issues) {
  const totals = counts();
  const byType = Object.fromEntries(Array.from(PORTFOLIO_TYPES, type => [type, counts()]));
  let oversized = 0;
  for (const { type, reason } of issues) {
    totals.invalid += 1;
    if (Object.hasOwn(byType, type)) byType[type].invalid += 1;
    if (reason === 'too_large') oversized += 1;
  }
  return {
    totals, byType, oversized, unreadable: issues.length - oversized, quotaRejected: 0, writeDenied: 0,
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
 * }} ImportTransport
 */

/**
 * @param {ReturnType<import('./portfolio-import-source.js').chunkPortfolio>} plan
 * @param {'dry_run' | 'commit'} mode
 * @param {'skip' | 'overwrite' | 'rename'} onConflict
 * @param {ImportTransport} transport
 */
export async function runPortfolioImport(plan, mode, onConflict, transport) {
  const { send, progress = () => {}, wait = pause } = transport;
  const summary = newSummary(plan.issues);
  const totalChunks = plan.chunks.length;

  async function runChunk(index) {
    if (index === totalChunks) return;
    const chunk = plan.chunks[index];
    const position = `${index + 1} of ${totalChunks}`;
    progress(`Chunk ${position}…`);
    const body = importRequest(chunk, plan.exportedAt, mode, onConflict);
    const key = crypto.randomUUID();
    const response = await requestWithRetry(send, body, key, seconds => {
      progress(`Chunk ${position} rate limited. Retrying in ${seconds} seconds…`);
    }, wait).catch(() => null);
    const failure = chunkFailure(response, chunk.length);
    if (failure) {
      summary.failure = failureMessage(mode, position, response?.status, failure, summary.completed, totalChunks);
      return;
    }
    summarizeItems(summary, response.body.items, chunk);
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

/** @param {ReturnType<typeof counts>} totals */
export function outcomeText(totals) {
  return `${totals.created} new, ${totals.updated} updated, ${totals.skipped} skipped, ${totals.renamed} renamed, ${totals.invalid} invalid`;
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
  const otherInvalid = summary.totals.invalid - summary.oversized - summary.unreadable - summary.quotaRejected - summary.writeDenied;
  if (otherInvalid > 0) messages.push(`Validation failures or conflicts blocked ${otherInvalid} of the selected elements. Check the source definitions and preview again.`);
  return messages;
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
