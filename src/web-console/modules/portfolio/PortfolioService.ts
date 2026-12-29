import { ElementReadError, READ_FAILURE_REASONS } from '../../../elements/base/ElementReadError.js';
import { contentLoadIssue, safeDescription } from '../../../security/contentRejection.js';
import { validateElementPayload } from './PortfolioElementValidation.js';
import type { PortfolioImportAcknowledgments } from './PortfolioImportAcknowledgment.js';
import type { PortfolioImportQuarantine } from './PortfolioImportQuarantine.js';
import { importPortfolio } from './PortfolioImporter.js';
import { parsePortfolioImport } from './PortfolioImportRequest.js';
import type { ReadPortfolioImportQuota } from './PortfolioImportQuota.js';
import type { CollectionReport } from '../../../elements/base/CollectionReport.js';
import type {
  ConsoleHandlerResult,
  ConsoleRequest,
} from '../../platform/ConsolePlatformTypes.js';
import { requireConsoleAuthentication } from '../../middleware/ConsoleAuthentication.js';
import { requireConsoleRequestContext } from '../../platform/ConsoleRequestContext.js';
import type { IPortfolioActivityEventSink } from './PortfolioActivityEvents.js';
import {
  canonicalizePortfolioElementName,
  isConsolePortfolioElementType,
  PortfolioElementAlreadyExistsError,
  PortfolioElementRequestValidationError,
  PortfolioElementVersionConflictError,
  PortfolioElementRenameUnsupportedError,
  type ConsolePortfolioElementDetailRecord,
  type ConsolePortfolioElementSummaryRecord,
  type ConsolePortfolioElementType,
  type IPortfolioElementStore,
} from '../../stores/IPortfolioElementStore.js';
import { type IUserIntegrationStore, type UserIntegrationProvider, type UserIntegrationRecord, isIntegrationConnected } from '../../stores/IUserIntegrationStore.js';
import {
  isPortfolioSyncJobConflictPolicy,
  isPortfolioSyncJobDirection,
  type IPortfolioSyncJobStore,
  PortfolioSyncAlreadyPendingError,
  type PortfolioSyncJobConflictPolicy,
  type PortfolioSyncJobDirection,
} from '../../stores/IPortfolioSyncJobStore.js';
import {
  DEFAULT_PORTFOLIO_EXPORT_LIMITS,
  PortfolioExportTooLargeError,
  readPortfolioExportElements,
  toListingFailureDtos,
  type PortfolioExportLimits,
  type PortfolioExportReadResult,
} from './PortfolioExportReader.js';
import {
  portfolioElementEtag,
  type PortfolioElementValidationIssueDto,
  type PortfolioExportFailureDto,
  serializePortfolioSyncJob,
  serializePortfolioElementDetail,
  serializePortfolioElementList,
  serializePortfolioExport,
  serializePortfolioSummary,
  type PortfolioElementFields,
} from './PortfolioDtos.js';

export { validateElementPayload } from './PortfolioElementValidation.js';

/** A rejected card contributes its reference and safe diagnostic, never its metadata. */
function summaryEvidence(report: CollectionReport<unknown>) {
  return {
    complete: report.complete,
    failures: report.failures.map(({ reference, error }) => ({
      reference, reason: safeDescription(error.failures[0]?.loadIssue) ?? READ_FAILURE_REASONS.storage,
    })),
  };
}

const PORTFOLIO_ELEMENT_FIELDS = new Set([
  'type',
  'name',
  'display_name',
  'description',
  'author',
  'category',
  'element_version',
  'version',
  'updated_at',
  'validation_status',
  'tags',
  'metadata',
  'content',
]);

export class PortfolioService {
  constructor(
    private readonly store: IPortfolioElementStore,
    private readonly integrationStore: IUserIntegrationStore,
    private readonly syncJobStore: IPortfolioSyncJobStore,
    private readonly now: () => Date = () => new Date(),
    private readonly activityEventSink: IPortfolioActivityEventSink | null = null,
    private readonly exportLimits: PortfolioExportLimits = DEFAULT_PORTFOLIO_EXPORT_LIMITS,
    private readonly readImportQuota: ReadPortfolioImportQuota = () => Promise.resolve(null),
    private readonly importReview?: {
      readonly acknowledgments: PortfolioImportAcknowledgments;
      readonly quarantine: PortfolioImportQuarantine;
    },
  ) {}

  private async readExportElements(
    store: IPortfolioElementStore,
    userId: string,
    items: readonly ConsolePortfolioElementSummaryRecord[],
  ): Promise<PortfolioExportReadResult | 'too_large'> {
    try {
      return await readPortfolioExportElements(store, userId, items, this.exportLimits);
    } catch (error) {
      if (error instanceof PortfolioExportTooLargeError) return 'too_large';
      throw error;
    }
  }

  private async findBoundElement(
    userId: string,
    type: ConsolePortfolioElementType,
    canonicalName: string,
  ): Promise<{ readonly store: IPortfolioElementStore; readonly existing: ConsolePortfolioElementDetailRecord | null }> {
    const store = this.store.bindForOperation ? await this.store.bindForOperation(userId) : this.store;
    store.assertOperationBinding?.();
    const existing = await store.findByName(userId, type, canonicalName);
    store.assertOperationBinding?.();
    // Callers also check after awaiting this helper, before using the selected store or record.
    return { store, existing };
  }

  async getSummary(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const auth = requireConsoleAuthentication(req);
    const userId = auth.userId;
    const store = this.store.bindForOperation ? await this.store.bindForOperation(userId) : this.store;
    store.assertOperationBinding?.();
    const records = await store.summarizeByUser(userId);
    store.assertOperationBinding?.();
    return {
      status: 200,
      body: { ...serializePortfolioSummary(records.items), ...summaryEvidence(records) },
    };
  }

  /**
   * Portable full-portfolio export for data portability (#2241).
   * Intentionally read-only and never gated on paid billing status so users can
   * export in Active, Trialing, PastDue, GraceReadOnly, and FreeHosted states.
   * Fails closed (503) if the listing is incomplete or any element cannot be
   * read, so users never receive a silently truncated backup before account deletion.
   * Element reads run through a bounded worker pool and the bundle size is tracked
   * incrementally; exceeding the cap fails closed with 413 instead of buffering further.
   */
  async exportPortfolio(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const auth = requireConsoleAuthentication(req);
    const userId = auth.userId;
    const store = this.store.bindForOperation ? await this.store.bindForOperation(userId) : this.store;
    store.assertOperationBinding?.();
    const summaries = await store.listByUser(userId);
    store.assertOperationBinding?.();
    if (!summaries.complete || summaries.failures.length > 0) {
      return incompletePortfolioExport(toListingFailureDtos(summaries.failures));
    }
    const read = await this.readExportElements(store, userId, summaries.items);
    if (read === 'too_large') return portfolioExportTooLarge(this.exportLimits.maxBytes);
    if (read.failures.length > 0) return incompletePortfolioExport(read.failures);
    const details = read.details;
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      body: serializePortfolioExport(details, this.now()),
    };
  }

  async importPortfolio(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const { userId } = requireConsoleAuthentication(req);
    const request = parsePortfolioImport(req.body);
    if ('status' in request) return request;
    const store = this.store.bindForOperation ? await this.store.bindForOperation(userId) : this.store;
    store.assertOperationBinding?.();
    // Hosted portfolio storage uses the authenticated user UUID as its tenant ID.
    const consent = this.importReview && { ...this.importReview, workspace: userId };
    return importPortfolio(store, userId, request, this.now(), this.readImportQuota, consent);
  }

  async reviewQuarantine(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const { userId } = requireConsoleAuthentication(req);
    if (!this.importReview) return notFound();
    return {
      status: 200, headers: { 'Cache-Control': 'no-store' },
      body: { records: await this.importReview.quarantine.list(userId) },
    };
  }

  async handleQuarantinedItem(req: ConsoleRequest, action: 'read' | 'discard' | 'promote'): Promise<ConsoleHandlerResult> {
    const { userId } = requireConsoleAuthentication(req);
    const digest = req.params.digest;
    const quarantine = this.importReview?.quarantine;
    if (!quarantine || typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) return notFound();
    if (action === 'discard') {
      await quarantine.discard(userId, digest);
      return { status: 204, body: null };
    }
    const definition = await quarantine.read(userId, digest);
    if (!definition) return notFound();
    if (action === 'read') {
      return { status: 200, headers: { 'Cache-Control': 'no-store' }, body: { definition } };
    }
    return this.promoteQuarantinedItem(req, userId);
  }

  private async promoteQuarantinedItem(req: ConsoleRequest, userId: string): Promise<ConsoleHandlerResult> {
    const request = parsePortfolioImport(req.body);
    if ('status' in request) return request;
    if (request.items.length !== 1 || request.portable) return invalidRequest('Provide one edited definition for review.');
    const store = this.store.bindForOperation ? await this.store.bindForOperation(userId) : this.store;
    store.assertOperationBinding?.();
    return importPortfolio(store, userId, { ...request, cleanOnly: true }, this.now(), this.readImportQuota);
  }

  async listElements(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const auth = requireConsoleAuthentication(req);
    const userId = auth.userId;
    const type = optionalPortfolioType(req.query.type);
    if (type.kind === 'invalid') return invalidRequest('type query parameter must be a supported portfolio element type.');
    const tag = optionalSingleString(req.query.tag);
    const fields = parseFields(req.query.fields);
    if (fields.kind === 'invalid') return invalidRequest('fields query parameter contains unsupported portfolio fields.');
    const store = this.store.bindForOperation ? await this.store.bindForOperation(userId) : this.store;
    store.assertOperationBinding?.();
    const records = await store.summarizeByUser(userId, {
      type: type.value,
      tag: tag ?? undefined,
    });
    store.assertOperationBinding?.();
    return {
      status: 200,
      body: { ...serializePortfolioElementList(records.items, fields.value), ...summaryEvidence(records) },
    };
  }

  async getElement(
    req: ConsoleRequest,
    type: string,
    name: string,
  ): Promise<ConsoleHandlerResult> {
    const auth = requireConsoleAuthentication(req);
    const userId = auth.userId;
    if (!isConsolePortfolioElementType(type)) {
      return invalidRequest('type path parameter must be a supported portfolio element type.');
    }
    if (name.trim() === '') {
      return invalidRequest('name path parameter is required.');
    }
    const fields = parseFields(req.query.fields);
    if (fields.kind === 'invalid') return invalidRequest('fields query parameter contains unsupported portfolio fields.');
    const store = this.store.bindForOperation ? await this.store.bindForOperation(userId) : this.store;
    store.assertOperationBinding?.();
    let record;
    try {
      record = await store.findByName(userId, type, canonicalizePortfolioElementName(name));
    } catch (error) {
      store.assertOperationBinding?.();
      const evidence = error instanceof ElementReadError ? error.failures : [{reference: name, loadIssue: contentLoadIssue(error)}];
      if (!evidence.some(item => safeDescription(item.loadIssue))) throw error;
      const failures = evidence.map(({reference, loadIssue}) => ({
        reference, reason: safeDescription(loadIssue) ?? READ_FAILURE_REASONS.storage,
      }));
      const detail = failures.map(item => (item.reference ?? 'collection') + ': ' + item.reason).join('\n');
      return { status: 503, body: { type: 'about:blank', title: 'Portfolio incomplete', status: 503, detail, failures } };
    }
    store.assertOperationBinding?.();
    if (!record) {
      return {
        status: 404,
        body: {
          type: 'about:blank',
          title: 'Not found',
          status: 404,
          code: 'portfolio_element_not_found',
          detail: 'Portfolio element was not found.',
        },
      };
    }
    return {
      status: 200,
      body: serializePortfolioElementDetail(record, fields.value),
      headers: { ETag: portfolioElementEtag(record) },
    };
  }

  async createElement(
    req: ConsoleRequest,
    type: string,
  ): Promise<ConsoleHandlerResult> {
    const auth = requireConsoleAuthentication(req);
    const userId = auth.userId;
    if (!isConsolePortfolioElementType(type)) {
      return invalidRequest('type path parameter must be a supported portfolio element type.');
    }
    const parsed = parseElementBody(req.body, { requireName: true, requireContent: false });
    if (parsed.kind === 'problem') return parsed.result;
    const issues = validateElementPayload(type, parsed.value);
    if (issues.length > 0) return validationFailed(issues);
    try {
      const store = this.store.bindForOperation ? await this.store.bindForOperation(userId) : this.store;
      store.assertOperationBinding?.();
      const record = await store.create({ writeIntent: 'authoring',
        userId,
        type,
        name: parsed.value.name ?? '',
        displayName: parsed.value.displayName ?? null,
        metadata: parsed.value.metadata ?? {},
        content: parsed.value.content ?? '',
        tags: parsed.value.tags ?? [],
        now: this.now(),
      });
      store.assertOperationBinding?.();
      return {
        status: 201,
        body: serializePortfolioElementDetail(record, null),
        headers: { ETag: portfolioElementEtag(record) },
      };
    } catch (error) {
      if (error instanceof PortfolioElementRequestValidationError) return requestValidationFailed(error);
      if (error instanceof PortfolioElementAlreadyExistsError) {
        return problem(409, 'portfolio_element_exists', 'Conflict', 'Portfolio element already exists.');
      }
      throw error;
    }
  }

  async updateElement(
    req: ConsoleRequest,
    type: string,
    name: string,
  ): Promise<ConsoleHandlerResult> {
    const auth = requireConsoleAuthentication(req);
    const userId = auth.userId;
    const path = parseElementPath(type, name);
    if (path.kind === 'problem') return path.result;
    const { store, existing } = await this.findBoundElement(userId, path.type, path.canonicalName);
    store.assertOperationBinding?.();
    if (!existing) return notFound();
    const precondition = requireCurrentElementEtag(req, existing);
    if (precondition.kind === 'problem') return precondition.result;
    const parsed = parseElementBody(req.body, { requireName: false, requireContent: false });
    if (parsed.kind === 'problem') return parsed.result;
    if (!parsed.value.hasMutationField) {
      return validationFailed([issue('', 'empty_patch', 'At least one editable field is required.')]);
    }
    let displayName = existing.displayName;
    if (parsed.value.displayName !== undefined) displayName = parsed.value.displayName;
    const candidate = {
      name: existing.name,
      displayName,
      metadata: parsed.value.metadata ?? existing.metadata,
      content: parsed.value.content ?? existing.content,
      tags: parsed.value.tags ?? existing.tags,
    };
    const issues = validateElementPayload(path.type, candidate);
    if (issues.length > 0) return validationFailed(issues);
    try {
      const updated = await store.update({ writeIntent: 'authoring',
        userId,
        type: path.type,
        canonicalName: path.canonicalName,
        expectedVersion: precondition.version,
        expectedContentHash: precondition.contentHash,
        displayName: parsed.value.displayName,
        metadata: parsed.value.metadata,
        content: parsed.value.content,
        tags: parsed.value.tags,
        now: this.now(),
      });
      if (!updated) {
        store.assertOperationBinding?.();
        return notFound();
      }
      const publish = () => {
        store.assertOperationBinding?.();
        return Promise.resolve({
          status: 200,
          body: serializePortfolioElementDetail(updated, null),
          headers: { ETag: portfolioElementEtag(updated) },
        });
      };
      return store.completeUpdatePublication
        ? await store.completeUpdatePublication(updated, publish) : await publish();
    } catch (error) {
      return portfolioUpdateFailure(error);
    }
  }

  // Console deletion is an intentional HARD delete, mirroring the canonical `delete_element`
  // semantics the manager-backed store delegates to — there is deliberately no recycle bin.
  // The metadata-only activity event below is the forensic trail of what was removed
  // (it records the contentHash, never the content).
  async deleteElement(
    req: ConsoleRequest,
    type: string,
    name: string,
  ): Promise<ConsoleHandlerResult> {
    const auth = requireConsoleAuthentication(req);
    const userId = auth.userId;
    const path = parseElementPath(type, name);
    if (path.kind === 'problem') return path.result;
    const { store, existing } = await this.findBoundElement(userId, path.type, path.canonicalName);
    store.assertOperationBinding?.();
    if (!existing) return notFound();
    const precondition = requireCurrentElementEtag(req, existing);
    if (precondition.kind === 'problem') return precondition.result;
    try {
      const deleted = await store.delete({
        userId,
        type: path.type,
        canonicalName: path.canonicalName,
        expectedVersion: precondition.version,
        expectedContentHash: precondition.contentHash,
        now: this.now(),
      });
      store.assertOperationBinding?.();
      if (!deleted) return notFound();
      await this.activityEventSink?.recordElementDeleted({
        type: 'console.portfolio.element.deleted.v1',
        userId,
        consoleSessionId: auth.sessionIdHash.toString('hex'),
        elementType: deleted.type,
        canonicalName: deleted.canonicalName,
        contentHash: deleted.contentHash ?? null,
        correlationId: requireConsoleRequestContext(req).correlationId,
        occurredAt: this.now(),
      });
      store.assertOperationBinding?.();
      return {
        status: 200,
        body: {
          deleted: true,
          type: deleted.type,
          name: deleted.name,
          version: deleted.version,
          deleted_at: deleted.updatedAt.toISOString(),
        },
      };
    } catch (error) {
      if (error instanceof PortfolioElementVersionConflictError) {
        return problem(412, 'precondition_failed', 'Precondition failed', 'Portfolio element changed before the delete completed.');
      }
      throw error;
    }
  }

  async validateElement(
    req: ConsoleRequest,
    type: string,
    name: string,
  ): Promise<ConsoleHandlerResult> {
    const auth = requireConsoleAuthentication(req);
    const userId = auth.userId;
    const path = parseElementPath(type, name);
    if (path.kind === 'problem') return path.result;
    const { store, existing } = await this.findBoundElement(userId, path.type, path.canonicalName);
    store.assertOperationBinding?.();
    const parsed = parseElementBody(req.body, { requireName: false, requireContent: false });
    if (parsed.kind === 'problem') return parsed.result;
    let displayName = existing?.displayName ?? null;
    if (parsed.value.displayName !== undefined) displayName = parsed.value.displayName;
    const candidate = {
      name,
      displayName,
      metadata: parsed.value.metadata ?? existing?.metadata ?? {},
      content: parsed.value.content ?? existing?.content ?? '',
      tags: parsed.value.tags ?? existing?.tags ?? [],
    };
    const issues = validateElementPayload(path.type, candidate);
    return {
      status: 200,
      body: {
        valid: issues.length === 0,
        issues,
      },
    };
  }

  async renderElement(
    req: ConsoleRequest,
    type: string,
    name: string,
  ): Promise<ConsoleHandlerResult> {
    const auth = requireConsoleAuthentication(req);
    const userId = auth.userId;
    const path = parseElementPath(type, name);
    if (path.kind === 'problem') return path.result;
    const { store, existing } = await this.findBoundElement(userId, path.type, path.canonicalName);
    store.assertOperationBinding?.();
    if (!existing) return notFound();
    const parsed = parseElementBody(req.body, { requireName: false, requireContent: false });
    if (parsed.kind === 'problem') return parsed.result;
    const content = parsed.value.content ?? existing.content;
    let displayName = existing.displayName;
    if (parsed.value.displayName !== undefined) displayName = parsed.value.displayName;
    const issues = validateElementPayload(existing.type, {
      name: existing.name,
      displayName,
      metadata: parsed.value.metadata ?? existing.metadata,
      content,
      tags: parsed.value.tags ?? existing.tags,
    });
    if (issues.length > 0) return validationFailed(issues);
    return {
      status: 200,
      body: {
        type: existing.type,
        name: existing.name,
        preview: content,
      },
    };
  }

  async startSync(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const auth = requireConsoleAuthentication(req);
    const parsed = parseSyncBody(req.body);
    if (parsed.kind === 'problem') return parsed.result;
    const integration = await this.integrationStore.findByProvider(auth.userId, parsed.value.provider as UserIntegrationProvider);
    if (!isIntegrationConnected(integration)) {
      return problem(409, 'integration_required', 'Conflict', 'A connected GitHub integration is required for portfolio sync.');
    }
    if (!syncDirectionAllowed(integration, parsed.value.direction)) {
      return problem(
        409,
        'integration_permission_required',
        'Conflict',
        'The connected GitHub integration does not grant the requested portfolio sync direction.',
      );
    }
    let record;
    try {
      record = await this.syncJobStore.create({
        userId: auth.userId,
        integrationId: integration.id,
        direction: parsed.value.direction,
        conflictPolicy: parsed.value.conflictPolicy,
        createdAt: this.now(),
      });
    } catch (error) {
      if (error instanceof PortfolioSyncAlreadyPendingError) {
        return problem(409, 'sync_already_pending', 'Conflict', 'A portfolio sync job is already queued or running.');
      }
      throw error;
    }
    return {
      status: 202,
      body: serializePortfolioSyncJob(record),
    };
  }

  async getSyncJob(req: ConsoleRequest, jobId: string): Promise<ConsoleHandlerResult> {
    const auth = requireConsoleAuthentication(req);
    if (!looksLikeUuid(jobId)) return invalidRequest('job_id path parameter must be a UUID.');
    const record = await this.syncJobStore.findById(auth.userId, jobId);
    if (!record) {
      return problem(404, 'portfolio_sync_job_not_found', 'Not found', 'Portfolio sync job was not found.');
    }
    return {
      status: 200,
      body: serializePortfolioSyncJob(record),
    };
  }
}

interface ParsedElementBody {
  readonly name?: string;
  readonly displayName?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly content?: string;
  readonly tags?: readonly string[];
  readonly hasMutationField: boolean;
}

interface ParsedSyncBody {
  readonly provider: 'github';
  readonly direction: PortfolioSyncJobDirection;
  readonly conflictPolicy: PortfolioSyncJobConflictPolicy;
}

function optionalPortfolioType(value: unknown):
  | { readonly kind: 'valid'; readonly value: ConsolePortfolioElementType | undefined }
  | { readonly kind: 'invalid' } {
  if (value === undefined) return { kind: 'valid', value: undefined };
  if (typeof value === 'string' && isConsolePortfolioElementType(value)) return { kind: 'valid', value };
  return { kind: 'invalid' };
}

function optionalSingleString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function parseFields(value: unknown):
  | { readonly kind: 'valid'; readonly value: PortfolioElementFields }
  | { readonly kind: 'invalid' } {
  if (value === undefined) return { kind: 'valid', value: null };
  if (typeof value !== 'string') return { kind: 'invalid' };
  const names = value.split(',').map(item => item.trim()).filter(Boolean);
  if (names.length === 0) return { kind: 'valid', value: null };
  const fields = new Set<string>();
  for (const name of names) {
    if (!PORTFOLIO_ELEMENT_FIELDS.has(name)) return { kind: 'invalid' };
    fields.add(name);
  }
  return { kind: 'valid', value: fields };
}

function invalidRequest(detail: string): ConsoleHandlerResult {
  return problem(400, 'invalid_request', 'Invalid request', detail);
}

function formatFailureCountLabel(count: number): string {
  if (count === 1) return '1 element';
  if (count > 1) return `${count} elements`;
  return 'one or more elements';
}

function portfolioExportTooLarge(maxBytes: number): ConsoleHandlerResult {
  return {
    status: 413,
    headers: { 'Cache-Control': 'no-store' },
    body: {
      type: 'about:blank',
      title: 'Portfolio export too large',
      status: 413,
      code: 'portfolio_export_too_large',
      detail: `Portfolio export exceeds the maximum export size of ${maxBytes} bytes. Export fewer elements or contact support.`,
    },
  };
}

function incompletePortfolioExport(
  failures: readonly PortfolioExportFailureDto[],
): ConsoleHandlerResult {
  const countLabel = formatFailureCountLabel(failures.length);
  return {
    status: 503,
    headers: { 'Cache-Control': 'no-store' },
    body: {
      type: 'about:blank',
      title: 'Portfolio export incomplete',
      status: 503,
      code: 'portfolio_export_incomplete',
      detail: `Portfolio export could not be completed because ${countLabel} could not be read. Resolve unreadable elements or retry before deleting your account.`,
      failures,
    },
  };
}

function parseElementPath(type: string, name: string):
  | { readonly kind: 'valid'; readonly type: ConsolePortfolioElementType; readonly canonicalName: string }
  | { readonly kind: 'problem'; readonly result: ConsoleHandlerResult } {
  if (!isConsolePortfolioElementType(type)) {
    return { kind: 'problem', result: invalidRequest('type path parameter must be a supported portfolio element type.') };
  }
  if (name.trim() === '') {
    return { kind: 'problem', result: invalidRequest('name path parameter is required.') };
  }
  return { kind: 'valid', type, canonicalName: canonicalizePortfolioElementName(name) };
}

function parseElementBody(
  body: unknown,
  options: { readonly requireName: boolean; readonly requireContent: boolean },
):
  | { readonly kind: 'valid'; readonly value: ParsedElementBody }
  | { readonly kind: 'problem'; readonly result: ConsoleHandlerResult } {
  if (!isRecord(body)) return { kind: 'problem', result: invalidRequest('Request body must be a JSON object.') };
  const parsed: ParsedElementBody = {
    name: stringValue(body.name),
    displayName: optionalNullableString(body.display_name),
    metadata: Object.hasOwn(body, 'metadata') ? recordValue(body.metadata) : undefined,
    content: stringValue(body.content),
    tags: Object.hasOwn(body, 'tags') ? stringArrayValue(body.tags) : undefined,
    hasMutationField: ['display_name', 'metadata', 'content', 'tags'].some(field => Object.hasOwn(body, field)),
  };
  if (options.requireName && !parsed.name) {
    return { kind: 'problem', result: validationFailed([issue('name', 'required', 'name is required.')]) };
  }
  if (options.requireContent && parsed.content === undefined) {
    return { kind: 'problem', result: validationFailed([issue('content', 'required', 'content is required.')]) };
  }
  if (Object.hasOwn(body, 'metadata') && !parsed.metadata) {
    return { kind: 'problem', result: validationFailed([issue('metadata', 'invalid_type', 'metadata must be a JSON object.')]) };
  }
  if (Object.hasOwn(body, 'tags') && !parsed.tags) {
    return { kind: 'problem', result: validationFailed([issue('tags', 'invalid_type', 'tags must be an array of strings.')]) };
  }
  return { kind: 'valid', value: parsed };
}

function parseSyncBody(body: unknown):
  | { readonly kind: 'valid'; readonly value: ParsedSyncBody }
  | { readonly kind: 'problem'; readonly result: ConsoleHandlerResult } {
  if (!isRecord(body)) return { kind: 'problem', result: invalidRequest('Request body must be a JSON object.') };
  if (body.provider !== 'github') {
    return { kind: 'problem', result: validationFailed([issue('provider', 'unsupported', 'provider must be github.')]) };
  }
  if (typeof body.direction !== 'string' || !isPortfolioSyncJobDirection(body.direction)) {
    return {
      kind: 'problem',
      result: validationFailed([issue('direction', 'unsupported', 'direction must be pull, push, or bidirectional.')]),
    };
  }
  const conflictPolicy = typeof body.conflict_policy === 'string' ? body.conflict_policy : 'fail';
  if (!isPortfolioSyncJobConflictPolicy(conflictPolicy)) {
    return {
      kind: 'problem',
      result: validationFailed([issue('conflict_policy', 'unsupported', 'conflict_policy must be fail, prefer_local, or prefer_remote.')]),
    };
  }
  return {
    kind: 'valid',
    value: {
      provider: body.provider,
      direction: body.direction,
      conflictPolicy,
    },
  };
}

function requireCurrentElementEtag(
  req: ConsoleRequest,
  record: ConsolePortfolioElementSummaryRecord,
):
  | { readonly kind: 'valid'; readonly version: number; readonly contentHash?: string }
  | { readonly kind: 'problem'; readonly result: ConsoleHandlerResult } {
  const value = singleHeader(req.headers['if-match']);
  if (!value) {
    return {
      kind: 'problem',
      result: problem(428, 'precondition_required', 'Precondition required', 'If-Match is required for portfolio mutations.'),
    };
  }
  const current = portfolioElementEtag(record);
  if (value !== current) {
    return {
      kind: 'problem',
      result: problem(412, 'precondition_failed', 'Precondition failed', 'If-Match does not match the current portfolio element ETag.'),
    };
  }
  return { kind: 'valid', version: record.version, contentHash: record.contentHash };
}

function validationFailed(issues: readonly PortfolioElementValidationIssueDto[]): ConsoleHandlerResult {
  return {
    status: 422,
    body: {
      type: 'about:blank',
      title: 'Validation failed',
      status: 422,
      code: 'validation_failed',
      detail: 'The request failed validation; see issues.',
      issues,
    },
  };
}

function notFound(): ConsoleHandlerResult {
  return {
    status: 404,
    body: {
      type: 'about:blank',
      title: 'Not found',
      status: 404,
      code: 'portfolio_element_not_found',
      detail: 'Portfolio element was not found.',
    },
  };
}

function problem(status: number, code: string, title: string, detail: string): ConsoleHandlerResult {
  return {
    status,
    body: {
      type: 'about:blank',
      title,
      status,
      code,
      detail,
    },
  };
}

function issue(path: string, code: string, message: string): PortfolioElementValidationIssueDto {
  return { path, code, message };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalNullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' ? value : undefined;
}

function recordValue(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return isRecord(value) ? value : undefined;
}

function stringArrayValue(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? value : undefined;
}

function singleHeader(value: string | readonly string[] | undefined): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length === 1) return value[0] ?? null;
  return null;
}

function syncDirectionAllowed(
  integration: UserIntegrationRecord,
  direction: PortfolioSyncJobDirection,
): boolean {
  const contents = integrationContentsPermission(integration);
  if (direction === 'pull') return contents === 'read' || contents === 'write';
  return contents === 'write';
}

function integrationContentsPermission(integration: UserIntegrationRecord): 'none' | 'read' | 'write' {
  const rawPermissions = integration.authorizedPermissions.permissions;
  const contents = isRecord(rawPermissions) ? rawPermissions.contents : null;
  if (contents === 'read' || contents === 'write') return contents;
  return 'none';
}

function looksLikeUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

function requestValidationFailed(error: PortfolioElementRequestValidationError): ConsoleHandlerResult {
  return validationFailed(error.issues.map(({path, message}) => issue(
    ['name', 'content', 'tags', 'metadata'].includes(path) || path.startsWith('metadata.') || path.startsWith('content.') ? path : `metadata.${path}`,
    'request_validation', message)));
}

function portfolioUpdateFailure(error: unknown): ConsoleHandlerResult {
  if (error instanceof PortfolioElementRequestValidationError) return requestValidationFailed(error);
  if (error instanceof PortfolioElementRenameUnsupportedError) {
    return problem(422, 'portfolio_rename_unsupported', 'Rename not supported', error.message);
  }
  if (error instanceof PortfolioElementVersionConflictError) {
    return problem(412, 'precondition_failed', 'Precondition failed', 'Portfolio element changed before the write completed.');
  }
  throw error;
}
