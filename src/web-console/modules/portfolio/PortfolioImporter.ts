import { isEntitlementDeniedError } from '../../../billing/EntitlementDeniedError.js';
import { contentRejectionIssue } from '../../../security/contentRejection.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import type { ElementRequestFailureReason } from '../../../services/validation/ElementRequestValidationError.js';
import type { ElementStorageUsage } from '../../../storage/ElementStorageUsageReporter.js';
import { portfolioFilenameStem } from '../../../utils/portfolioName.js';
import { visitSequentially } from '../../../utils/visitSequentially.js';
import type { ConsoleHandlerResult } from '../../platform/ConsolePlatformTypes.js';
import {
  canonicalizePortfolioElementName,
  PortfolioElementAlreadyExistsError,
  PortfolioElementRenameUnsupportedError,
  PortfolioElementRequestValidationError,
  PortfolioElementUnreadableError,
  PortfolioElementVersionConflictError,
  type ConsolePortfolioElementCreateInput,
  type ConsolePortfolioElementDetailRecord,
  type ConsolePortfolioElementType,
  type IPortfolioElementStore,
  type PreparedPortfolioImport,
} from '../../stores/IPortfolioElementStore.js';
import { type PortfolioImportQuota, type ReadPortfolioImportQuota } from './PortfolioImportQuota.js';
import {
  parseImportElement, PORTFOLIO_IMPORT_MAX_ITEMS, validImportContent, type PortfolioImportRequest,
} from './PortfolioImportRequest.js';

import { validateElementPayload } from './PortfolioElementValidation.js';

const RENAME_PROBE_BUDGET = PORTFOLIO_IMPORT_MAX_ITEMS * 2;

export type PortfolioImportFailureReason = ElementRequestFailureReason
  | 'invalid_item_shape'
  | 'invalid_name'
  | 'missing_content'
  | 'invalid_metadata'
  | 'invalid_tags'
  | 'too_many_tags'
  | 'invalid_frontmatter'
  | 'invalid_memory_structure'
  | 'max_elements_reached'
  | 'max_storage_reached'
  | 'invalid_definition';

const REQUEST_FAILURE_REASONS: ReadonlySet<ElementRequestFailureReason> = new Set([
  'name_changes_on_load', 'content_too_large', 'metadata_too_large', 'system_owned_entry_field', 'security_content_rejected',
]);

type Outcome = 'created' | 'updated' | 'skipped' | 'renamed' | 'invalid';
type Limit = 'maxElements' | 'maxStorageBytes';

interface ItemOutcome {
  readonly index: number;
  readonly type?: ConsolePortfolioElementType;
  readonly outcome: Outcome;
  readonly code?: string;
  readonly reason?: PortfolioImportFailureReason;
  readonly limit?: Limit;
  readonly stage?: 'preflight' | 'storage';
  readonly renamed_to?: string;
}

interface PlannedWrite {
  readonly item: ItemOutcome;
  readonly prepared: PreparedPortfolioImport;
  readonly existing: ConsolePortfolioElementDetailRecord | null;
}

export async function importPortfolio(
  store: IPortfolioElementStore,
  userId: string,
  request: PortfolioImportRequest,
  now: Date,
  readQuota: ReadPortfolioImportQuota,
): Promise<ConsoleHandlerResult> {
  const quota = await readQuota(userId);
  const importer = new PortfolioImporter(store, userId, request, now, quota);
  try {
    return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: await importer.run() };
  } catch {
    importer.audit('failed');
    // Storage and validation exceptions may contain submitted data.
    throw new Error('Portfolio import could not be completed.');
  }
}

class PortfolioImporter {
  private readonly outcomes: ItemOutcome[] = [];
  private readonly writes: PlannedWrite[] = [];
  private readonly reserved = new Set<string>();
  private readonly found = new Map<string, ConsolePortfolioElementDetailRecord | null>();
  private readonly renameSuffixes = new Map<string, number>();
  private renameProbes = 0;
  private readonly delta = { elementCount: 0, storageBytes: 0 };

  constructor(
    private readonly store: IPortfolioElementStore,
    private readonly userId: string,
    private readonly request: PortfolioImportRequest,
    private readonly now: Date,
    private readonly quota: PortfolioImportQuota | null,
  ) {}

  async run() {
    await visitSequentially(this.request.items.entries(), ([index, value]) => this.plan(index, value));
    if (this.request.mode === 'commit') {
      this.delta.elementCount = 0;
      this.delta.storageBytes = 0;
      await visitSequentially(this.writes.values(), write => this.commit(write));
    }
    const totals = countOutcomes(this.outcomes);
    this.audit(totals.invalid > 0 ? 'partial' : 'completed');
    return {
      mode: this.request.mode,
      onConflict: this.request.onConflict,
      totals,
      quota: {
        basis: this.request.mode === 'dry_run' ? 'estimated' : 'actual',
        before: this.quota?.usage ?? null,
        delta: this.delta,
        after: this.quota ? this.projectUsage(0, 0) : null,
        limits: { maxElements: this.quota?.maxElements ?? null, maxStorageBytes: this.quota?.maxStorageBytes ?? null },
      },
      items: this.outcomes,
    };
  }

  audit(outcome: 'completed' | 'partial' | 'failed'): void {
    const types: Partial<Record<ConsolePortfolioElementType, number>> = {};
    for (const item of this.outcomes) {
      if (item.type) types[item.type] = (types[item.type] ?? 0) + 1;
    }
    SecurityMonitor.logSecurityEvent({
      type: 'PORTFOLIO_IMPORT_PROCESSED',
      severity: 'LOW',
      source: 'web-console.portfolio-import',
      details: 'Portfolio import processed',
      additionalData: {
        mode: this.request.mode, outcome, total: this.request.items.length, totals: countOutcomes(this.outcomes), types,
      },
    });
  }

  private async plan(index: number, value: unknown): Promise<void> {
    const element = parseImportElement(value, this.request.portable);
    if (typeof element === 'string') {
      this.outcomes.push({ index, outcome: 'invalid', code: 'invalid_item', reason: element });
      return;
    }
    const item = { index, type: element.type };
    const reason = definitionFailureReason(element, this.request.portable);
    if (reason) {
      this.outcomes.push({ ...item, outcome: 'invalid', code: 'invalid_definition', reason });
      return;
    }
    try {
      const input = { ...element, userId: this.userId, now: this.now };
      await this.planWrite(item, input);
    } catch (error) {
      this.outcomes.push(itemFailure(item, error));
    }
  }

  private async planWrite(item: Pick<ItemOutcome, 'index' | 'type'>, input: ConsolePortfolioElementCreateInput): Promise<void> {
    const name = input.displayName ?? input.name;
    const existing = await this.lookup(input.type, name);
    const reserved = this.reserved.has(nameKey(input.type, name));
    if (!existing && !reserved) {
      await this.prepare({ ...item, outcome: 'created' }, input, null);
    } else if (this.request.onConflict === 'rename') {
      const renamed = await this.rename(input.type, name);
      await this.prepare({ ...item, outcome: 'renamed', renamed_to: renamed },
        { ...input, name: renamed, displayName: renamed }, null);
    } else if (existing && !reserved && this.request.onConflict === 'overwrite') {
      await this.prepare({ ...item, outcome: 'updated' }, input, existing);
    } else {
      this.outcomes.push({ ...item, outcome: 'skipped', code: reserved ? 'duplicate_item' : 'already_exists' });
    }
  }

  private async lookup(type: ConsolePortfolioElementType, name: string): Promise<ConsolePortfolioElementDetailRecord | null> {
    const key = nameKey(type, name);
    if (!this.found.has(key)) this.found.set(key, await this.readExisting(type, name));
    return this.found.get(key) ?? null;
  }

  private async readExisting(type: ConsolePortfolioElementType, name: string): Promise<ConsolePortfolioElementDetailRecord | null> {
    const canonicalName = canonicalizePortfolioElementName(name);
    const record = this.store.findImportTarget
      ? await this.store.findImportTarget(this.userId, type, canonicalName)
      : await this.store.findByName(this.userId, type, canonicalName);
    this.store.assertOperationBinding?.();
    return record;
  }

  private async rename(type: ConsolePortfolioElementType, name: string): Promise<string> {
    const base = name.slice(0, 185).trimEnd();
    const key = nameKey(type, base);
    let suffix = this.renameSuffixes.get(key) ?? 2;
    while (this.renameProbes < RENAME_PROBE_BUDGET) {
      this.renameProbes += 1;
      const candidate = `${base}-import-${suffix++}`;
      if (this.reserved.has(nameKey(type, candidate)) || await this.readExisting(type, candidate)) continue;
      this.renameSuffixes.set(key, suffix);
      return candidate;
    }
    throw new PortfolioElementAlreadyExistsError();
  }

  private async prepare(item: ItemOutcome, input: ConsolePortfolioElementCreateInput,
    existing: ConsolePortfolioElementDetailRecord | null): Promise<void> {
    const prepared = this.store.prepareImport
      ? await this.store.prepareImport(input, existing, this.request.portable)
      : prepareStoreWrite(this.store, input, existing);
    this.store.assertOperationBinding?.();
    const elements = existing ? 0 : 1;
    const bytes = prepared.storageBytes - (existing ? storedBytes(existing) : 0);
    const limit = this.quotaLimit(elements, bytes);
    if (limit) {
      this.outcomes.push(quotaFailure(item, limit, 'preflight'));
      return;
    }
    this.reserved.add(nameKey(input.type, input.displayName ?? input.name));
    this.writes.push({ item, prepared, existing });
    this.outcomes.push(item);
    this.addUsage(elements, bytes);
  }

  private async commit(write: PlannedWrite): Promise<void> {
    try {
      this.store.assertOperationBinding?.();
      const record = await write.prepared.publish();
      this.store.assertOperationBinding?.();
      if (!record) throw new PortfolioElementVersionConflictError();
      this.addUsage(write.existing ? 0 : 1, storedBytes(record) - (write.existing ? storedBytes(write.existing) : 0));
    } catch (error) {
      this.outcomes[write.item.index] = itemFailure(write.item, error);
    }
  }

  private quotaLimit(elements: number, bytes: number): Limit | null {
    if (!this.quota) return null;
    const projected = this.projectUsage(elements, bytes);
    if (elements > 0 && this.quota.maxElements !== null && projected.elementCount > this.quota.maxElements) return 'maxElements';
    if (bytes > 0 && projected.storageBytes > this.quota.maxStorageBytes) return 'maxStorageBytes';
    return null;
  }

  private projectUsage(elements: number, bytes: number): ElementStorageUsage {
    return {
      elementCount: Math.max(0, (this.quota?.usage.elementCount ?? 0) + this.delta.elementCount + elements),
      storageBytes: Math.max(0, (this.quota?.usage.storageBytes ?? 0) + this.delta.storageBytes + bytes),
    };
  }

  private addUsage(elements: number, bytes: number): void {
    this.delta.elementCount += elements;
    this.delta.storageBytes += bytes;
  }
}

function prepareStoreWrite(store: IPortfolioElementStore, input: ConsolePortfolioElementCreateInput,
  existing: ConsolePortfolioElementDetailRecord | null): PreparedPortfolioImport {
  return {
    storageBytes: storedBytes(input),
    publish: () => existing ? store.update({
      ...input, canonicalName: existing.canonicalName, expectedVersion: existing.version,
      expectedContentHash: existing.contentHash,
    }) : store.create(input),
  };
}

function storedBytes(record: Pick<ConsolePortfolioElementDetailRecord, 'metadata' | 'content' | 'storageBytes'>): number {
  return record.storageBytes ?? Buffer.byteLength(record.content, 'utf8') +
    Buffer.byteLength(JSON.stringify(record.metadata), 'utf8');
}

function nameKey(type: ConsolePortfolioElementType, name: string): string {
  // The filename stem gives selector-equivalent aliases one reservation.
  return `${type}/${portfolioFilenameStem(canonicalizePortfolioElementName(name))}`;
}

function countOutcomes(items: readonly ItemOutcome[]): Record<Outcome, number> {
  const totals = { created: 0, updated: 0, skipped: 0, renamed: 0, invalid: 0 };
  for (const item of items) totals[item.outcome] += 1;
  return totals;
}

function payloadFailureReason({ path, code }: ReturnType<typeof validateElementPayload>[number]): PortfolioImportFailureReason {
  switch (path) {
    case 'name':
    case 'display_name': return 'invalid_name';
    case 'content': return code === 'too_large' ? 'content_too_large' : 'missing_content';
    case 'metadata': return code === 'too_large' ? 'metadata_too_large' : 'invalid_metadata';
    case 'tags': return code === 'too_many' ? 'too_many_tags' : 'invalid_tags';
    default: return path.startsWith('tags.') ? 'invalid_tags' : 'invalid_definition';
  }
}

function definitionFailureReason(
  element: Exclude<ReturnType<typeof parseImportElement>, string>, portable: boolean,
): PortfolioImportFailureReason | undefined {
  const [issue] = validateElementPayload(element.type, element);
  if (issue) return payloadFailureReason(issue);
  if (validImportContent(element, portable)) return undefined;
  return element.type === 'memories' ? 'invalid_memory_structure' : 'invalid_frontmatter';
}

function requestFailureReason(error: PortfolioElementRequestValidationError): PortfolioImportFailureReason {
  const { reason } = error.issues.find(issue => issue.reason && REQUEST_FAILURE_REASONS.has(issue.reason)) ?? {};
  return reason ?? 'invalid_definition';
}

function quotaFailure(item: Pick<ItemOutcome, 'index' | 'type'>, limit: Limit, stage: ItemOutcome['stage']): ItemOutcome {
  const reason = limit === 'maxElements' ? 'max_elements_reached' : 'max_storage_reached';
  return { index: item.index, type: item.type, outcome: 'invalid', code: 'quota_exceeded', reason, limit, stage };
}

function itemFailure(item: Pick<ItemOutcome, 'index' | 'type'>, error: unknown): ItemOutcome {
  const base = { index: item.index, type: item.type, outcome: 'invalid' as const, reason: 'invalid_definition' as const };
  if (isEntitlementDeniedError(error)) {
    const detail = error.decision.payload.error;
    if (detail.limit !== null && detail.resource === 'elements') return quotaFailure(item, 'maxElements', 'storage');
    if (detail.limit !== null && detail.resource === 'storage_bytes') return quotaFailure(item, 'maxStorageBytes', 'storage');
    return { ...base, code: 'write_not_entitled' };
  }
  if (error instanceof PortfolioElementRequestValidationError) {
    return { ...base, code: 'invalid_definition', reason: requestFailureReason(error) };
  }
  const rejection = contentRejectionIssue(error);
  if (rejection) return { ...base, code: 'invalid_definition', reason: rejection.reason ?? 'security_content_rejected' };
  if (error instanceof PortfolioElementUnreadableError) return { ...base, code: 'existing_definition_unreadable' };
  if (isImportConflict(error)) return { ...base, code: 'conflict' };
  throw error;
}

function isImportConflict(error: unknown): boolean {
  return error instanceof PortfolioElementAlreadyExistsError ||
    error instanceof PortfolioElementVersionConflictError ||
    error instanceof PortfolioElementRenameUnsupportedError ||
    (error instanceof Error && ['EEXIST', 'ECONTENTCONFLICT', 'EHEADCONFLICT', 'ESTALE', 'ENOENT']
      .includes((error as NodeJS.ErrnoException).code ?? ''));
}
