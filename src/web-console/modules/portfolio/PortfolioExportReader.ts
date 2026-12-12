import { ElementReadError } from '../../../elements/base/ElementReadError.js';
import type { CollectionFailure } from '../../../elements/base/CollectionReport.js';
import { logger } from '../../../utils/logger.js';
import {
  PortfolioElementUnreadableError,
  type ConsolePortfolioElementDetailRecord,
  type ConsolePortfolioElementSummaryRecord,
  type IPortfolioElementStore,
} from '../../stores/IPortfolioElementStore.js';
import type { PortfolioExportFailureDto, PortfolioExportFailureReason } from './PortfolioDtos.js';

/** Default maximum number of element reads in flight during one export. */
export const PORTFOLIO_EXPORT_READ_CONCURRENCY = 4;
/** Default maximum estimated size of one export bundle (32 MiB). */
export const PORTFOLIO_EXPORT_MAX_BYTES = 32 * 1024 * 1024;
// Per-element allowance for JSON keys, quoting, and the timestamp/version fields.
const ELEMENT_OVERHEAD_BYTES = 256;
const UNAVAILABLE_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN',
]);

export interface PortfolioExportLimits {
  readonly maxBytes: number;
  readonly concurrency: number;
}

export const DEFAULT_PORTFOLIO_EXPORT_LIMITS: PortfolioExportLimits = {
  maxBytes: PORTFOLIO_EXPORT_MAX_BYTES,
  concurrency: PORTFOLIO_EXPORT_READ_CONCURRENCY,
};

/** Raised (fail closed) when the bundle would exceed the export size cap; mapped to HTTP 413. */
export class PortfolioExportTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super('Portfolio export exceeds the maximum export size.');
    this.name = 'PortfolioExportTooLargeError';
  }
}

export interface PortfolioExportReadResult {
  readonly details: readonly ConsolePortfolioElementDetailRecord[];
  readonly failures: readonly PortfolioExportFailureDto[];
}

export function estimatePortfolioExportElementBytes(detail: ConsolePortfolioElementDetailRecord): number {
  const text = [detail.name, detail.displayName ?? '', ...detail.tags, JSON.stringify(detail.metadata ?? {})].join('');
  return Buffer.byteLength(detail.content, 'utf8') + Buffer.byteLength(text, 'utf8') + ELEMENT_OVERHEAD_BYTES;
}

/**
 * Maps any storage error to a fixed client-safe reason code. The raw error
 * (which can carry file paths or SQL text) is never returned to the client.
 */
export function classifyPortfolioExportFailure(error: unknown): PortfolioExportFailureReason {
  if (error instanceof PortfolioElementUnreadableError) return 'invalid_content';
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && (UNAVAILABLE_ERROR_CODES.has(code) || /^(08|57P)/.test(code))) {
    return 'storage_unavailable';
  }
  if (error instanceof ElementReadError) {
    if (error.kind === 'absent') return 'not_found';
    return error.kind === 'unreadable' ? 'invalid_content' : 'read_failed';
  }
  return 'read_failed';
}

function logExportFailure(reference: string | undefined, reason: PortfolioExportFailureReason, error: unknown): void {
  logger.warn('[PortfolioExport] element could not be exported', {
    reference,
    reason,
    errorName: error instanceof Error ? error.name : typeof error,
    errorDetail: error instanceof Error ? error.message : String(error),
  });
}

function exportFailure(
  reference: string | undefined,
  name: string | undefined,
  reason: PortfolioExportFailureReason,
  error: unknown,
): PortfolioExportFailureDto {
  logExportFailure(reference, reason, error);
  return { reference, name, reason };
}

/** Converts incomplete-listing failures into safe DTOs (raw messages are logged, never returned). */
export function toListingFailureDtos(failures: readonly CollectionFailure[]): PortfolioExportFailureDto[] {
  return failures.map(failure => exportFailure(
    failure.reference,
    failure.elementName,
    classifyPortfolioExportFailure(failure.error),
    failure.error,
  ));
}

type ReadOutcome =
  | { readonly kind: 'ok'; readonly detail: ConsolePortfolioElementDetailRecord }
  | { readonly kind: 'failure'; readonly failure: PortfolioExportFailureDto };

async function readElement(
  store: IPortfolioElementStore,
  userId: string,
  summary: ConsolePortfolioElementSummaryRecord,
): Promise<ReadOutcome> {
  const reference = `${summary.type}/${summary.canonicalName}`;
  try {
    const detail = await store.findByName(userId, summary.type, summary.canonicalName);
    store.assertOperationBinding?.();
    if (!detail) {
      const missing = new Error('Element disappeared during export.');
      return { kind: 'failure', failure: exportFailure(reference, summary.name, 'not_found', missing) };
    }
    return { kind: 'ok', detail };
  } catch (error) {
    return {
      kind: 'failure',
      failure: exportFailure(reference, summary.name, classifyPortfolioExportFailure(error), error),
    };
  }
}

/**
 * Reads every element with a fixed-size worker pool (never more than
 * `limits.concurrency` reads in flight) and tracks the estimated bundle size as
 * each element lands. Throws PortfolioExportTooLargeError as soon as the cap is
 * crossed so a huge portfolio cannot accumulate unbounded in memory.
 */
export async function readPortfolioExportElements(
  store: IPortfolioElementStore,
  userId: string,
  summaries: readonly ConsolePortfolioElementSummaryRecord[],
  limits: PortfolioExportLimits,
): Promise<PortfolioExportReadResult> {
  const slots: Array<ReadOutcome | undefined> = new Array(summaries.length);
  let nextIndex = 0;
  let totalBytes = 0;
  let aborted = false;

  const worker = async (): Promise<void> => {
    if (aborted || nextIndex >= summaries.length) {
      return;
    }
    const index = nextIndex++;
    const outcome = await readElement(store, userId, summaries[index]);
    if (outcome.kind === 'ok') {
      totalBytes += estimatePortfolioExportElementBytes(outcome.detail);
      if (totalBytes > limits.maxBytes) {
        aborted = true;
        throw new PortfolioExportTooLargeError(limits.maxBytes);
      }
    }
    slots[index] = outcome;
    return worker();
  };

  const poolSize = Math.max(1, Math.min(limits.concurrency, summaries.length));
  await Promise.all(Array.from({ length: poolSize }, worker));

  const details: ConsolePortfolioElementDetailRecord[] = [];
  const failures: PortfolioExportFailureDto[] = [];
  for (const outcome of slots) {
    if (outcome?.kind === 'ok') details.push(outcome.detail);
    else if (outcome) failures.push(outcome.failure);
  }
  return { details, failures };
}
