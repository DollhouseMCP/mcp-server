import { canonicalizePortfolioName as canonicalizePortfolioElementName } from '../../utils/portfolioName.js';
import type { CollectionReport } from '../../elements/base/CollectionReport.js';
import { elementDescription } from '../../storage/elementDescription.js';
import {
  ConsoleStoreValidationError,
  assertDisplayString,
  assertUuid,
  cloneDate,
} from './ConsoleStoreValidation.js';

export type ConsolePortfolioElementType =
  | 'personas'
  | 'skills'
  | 'templates'
  | 'agents'
  | 'memories'
  | 'ensembles';

export type ConsolePortfolioValidationStatus = 'valid' | 'invalid' | 'unknown';

export interface ConsolePortfolioElementSummaryRecord {
  readonly userId: string;
  readonly type: ConsolePortfolioElementType;
  readonly name: string;
  readonly canonicalName: string;
  readonly displayName: string | null;
  readonly description?: string;
  readonly author?: string;
  readonly category?: string;
  /** Authored version for display, independent of the numeric revision below. */
  readonly elementVersion?: string;
  /**
   * Legacy mirror-store revision retained only for older in-memory tests and
   * DTO compatibility. Manager-backed portfolio concurrency is defined by
   * contentHash/ETag, not this integer.
   */
  readonly version: number;
  readonly contentHash?: string;
  readonly updatedAt: Date;
  readonly validationStatus: ConsolePortfolioValidationStatus;
  readonly tags: readonly string[];
}

// Local comparison evidence only. Never serialize this as part of a portfolio.
export const impreciseMemory = Symbol('impreciseMemory');

export interface ConsolePortfolioElementDetailRecord extends ConsolePortfolioElementSummaryRecord {
  readonly [impreciseMemory]?: true;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly content: string;
  /** Exact persisted bytes when supplied by a manager-backed store. */
  readonly storageBytes?: number;
}

export interface ConsolePortfolioListFilters {
  readonly type?: ConsolePortfolioElementType;
  readonly tag?: string;
}

export interface IPortfolioElementStore {
  /** Trusted internal caller composition; never an input/request supplied store. */
  bindForOperation?(userId: string): Promise<IPortfolioElementStore>;
  assertOperationBinding?(): void;
  /** Indexed discovery for browsing and counts. Does not validate definition bodies. */
  summarizeByUser(
    userId: string,
    filters?: ConsolePortfolioListFilters,
  ): Promise<CollectionReport<ConsolePortfolioElementSummaryRecord>>;
  /** Validated discovery for consumers such as integration status, sync and export. */
  listByUser(
    userId: string,
    filters?: ConsolePortfolioListFilters,
  ): Promise<CollectionReport<ConsolePortfolioElementSummaryRecord>>;
  findByName(
    userId: string,
    type: ConsolePortfolioElementType,
    canonicalName: string,
  ): Promise<ConsolePortfolioElementDetailRecord | null>;
  create(input: ConsolePortfolioElementCreateInput): Promise<ConsolePortfolioElementDetailRecord>;
  update(input: ConsolePortfolioElementUpdateInput): Promise<ConsolePortfolioElementDetailRecord | null>;
  findImportTarget?(userId: string, type: ConsolePortfolioElementType, name: string): Promise<ConsolePortfolioElementDetailRecord | null>;
  prepareImport?(
    input: ConsolePortfolioElementCreateInput,
    existing: ConsolePortfolioElementDetailRecord | null,
    portable: boolean,
  ): Promise<PreparedPortfolioImport>;
  /** Internal manager-backed completion seam; never a client-supplied receipt. */
  completeUpdatePublication?<T>(record: ConsolePortfolioElementDetailRecord, publish: () => Promise<T>): Promise<T>;
  delete(input: ConsolePortfolioElementDeleteInput): Promise<ConsolePortfolioElementDetailRecord | null>;
}

export interface PreparedPortfolioImport {
  readonly storageBytes: number;
  publish(): Promise<ConsolePortfolioElementDetailRecord | null>;
}

export interface ConsolePortfolioElementCreateInput {
  readonly importDates?: import('../../storage/IStorageLayer.js').ImportDates;
  readonly writeIntent?: 'authoring' | 'replication' | 'import';
  readonly userId: string;
  readonly type: ConsolePortfolioElementType;
  readonly name: string;
  readonly displayName: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly content: string;
  readonly tags: readonly string[];
  readonly now: Date;
}

export interface ConsolePortfolioElementUpdateInput {
  readonly writeIntent?: 'authoring' | 'replication';
  readonly userId: string;
  readonly type: ConsolePortfolioElementType;
  readonly canonicalName: string;
  /** Legacy mirror-store precondition; ignored by manager-backed stores when contentHash is supplied. */
  readonly expectedVersion: number;
  readonly expectedContentHash?: string;
  readonly displayName?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly content?: string;
  readonly tags?: readonly string[];
  readonly now: Date;
}

export interface ConsolePortfolioElementDeleteInput {
  readonly userId: string;
  readonly type: ConsolePortfolioElementType;
  readonly canonicalName: string;
  /** Legacy mirror-store precondition; ignored by manager-backed stores when contentHash is supplied. */
  readonly expectedVersion: number;
  readonly expectedContentHash?: string;
  readonly now: Date;
}

/** Raw bytes were read successfully, but could not be decoded as an element. */
export class PortfolioElementUnreadableError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'Portfolio element could not be decoded.', { cause });
    this.name = 'PortfolioElementUnreadableError';
  }
}

export { ElementRequestValidationError as PortfolioElementRequestValidationError } from '../../services/validation/ElementRequestValidationError.js';

export class PortfolioElementAlreadyExistsError extends Error {
  constructor(message = 'portfolio element already exists') {
    super(message);
    this.name = 'PortfolioElementAlreadyExistsError';
  }
}

export class PortfolioElementRenameUnsupportedError extends Error {
  constructor() {
    super('Renaming portfolio elements is not supported.');
    this.name = 'PortfolioElementRenameUnsupportedError';
  }
}

export class PortfolioElementVersionConflictError extends Error {
  constructor(message = 'portfolio element version conflict') {
    super(message);
    this.name = 'PortfolioElementVersionConflictError';
  }
}

export const CONSOLE_PORTFOLIO_ELEMENT_TYPES = [
  'personas',
  'skills',
  'templates',
  'agents',
  'memories',
  'ensembles',
] as const satisfies readonly ConsolePortfolioElementType[];

export const PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES = 1_048_576;
export const PORTFOLIO_ELEMENT_METADATA_MAX_BYTES = 65_536;
export const PORTFOLIO_ELEMENT_TAGS_MAX = 50;

export function isConsolePortfolioElementType(value: string): value is ConsolePortfolioElementType {
  return CONSOLE_PORTFOLIO_ELEMENT_TYPES.includes(value as ConsolePortfolioElementType);
}

export { canonicalizePortfolioName as canonicalizePortfolioElementName } from '../../utils/portfolioName.js';

export function validatePortfolioElementSummaryRecord(record: ConsolePortfolioElementSummaryRecord): void {
  assertUuid(record.userId, 'userId');
  if (!isConsolePortfolioElementType(record.type)) {
    throw new ConsoleStoreValidationError(`unsupported portfolio element type '${record.type}'`);
  }
  assertDisplayString(record.name, 'name', 200);
  assertDisplayString(record.canonicalName, 'canonicalName', 200);
  if (canonicalizePortfolioElementName(record.name) !== record.canonicalName) {
    throw new ConsoleStoreValidationError('canonicalName must match canonicalized name');
  }
  if (record.displayName !== null) assertDisplayString(record.displayName, 'displayName', 200);
  if (!Number.isSafeInteger(record.version) || record.version < 1) {
    throw new ConsoleStoreValidationError('version must be a positive safe integer');
  }
  if (record.contentHash !== undefined && !/^[a-f0-9]{64}$/u.test(record.contentHash)) {
    throw new ConsoleStoreValidationError('contentHash must be a lowercase SHA-256 hex digest');
  }
  if (!['valid', 'invalid', 'unknown'].includes(record.validationStatus)) {
    throw new ConsoleStoreValidationError(`unsupported validation status '${record.validationStatus}'`);
  }
  validatePortfolioElementTags(record.tags);
}

/** Validate the effective raw value before response projections can filter it. */
export function validatePortfolioElementTags(tags: unknown): void {
  if (!Array.isArray(tags)) {
    throw new ConsoleStoreValidationError('tags must be an array of strings');
  }
  if (tags.length > PORTFOLIO_ELEMENT_TAGS_MAX) {
    throw new ConsoleStoreValidationError(`tags must contain at most ${PORTFOLIO_ELEMENT_TAGS_MAX} entries`);
  }
  for (const tag of tags) {
    assertDisplayString(tag, 'tag', 80);
  }
}

export function validatePortfolioElementDetailRecord(record: ConsolePortfolioElementDetailRecord): void {
  validatePortfolioElementSummaryRecord(record);
  if (typeof record.metadata !== 'object' || Array.isArray(record.metadata)) {
    throw new ConsoleStoreValidationError('metadata must be a JSON object');
  }
  let serializedMetadata: string;
  try {
    serializedMetadata = JSON.stringify(record.metadata);
  } catch {
    throw new ConsoleStoreValidationError('metadata must be JSON-serializable');
  }
  if (Buffer.byteLength(serializedMetadata, 'utf8') > PORTFOLIO_ELEMENT_METADATA_MAX_BYTES) {
    throw new ConsoleStoreValidationError(`metadata must be at most ${PORTFOLIO_ELEMENT_METADATA_MAX_BYTES} bytes`);
  }
  if (typeof record.content !== 'string') {
    throw new ConsoleStoreValidationError('content must be a string');
  }
  if (Buffer.byteLength(record.content, 'utf8') > PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES) {
    throw new ConsoleStoreValidationError('content must be at most 1 MiB');
  }
}

export function clonePortfolioElementSummaryRecord(
  record: ConsolePortfolioElementSummaryRecord,
): ConsolePortfolioElementSummaryRecord {
  return {
    ...record,
    updatedAt: cloneDate(record.updatedAt) ?? new Date(record.updatedAt),
    tags: [...record.tags],
  };
}

/** Select only card text, never arbitrary metadata or a fallback from private content. */
export function portfolioCardFields(source: {
  readonly description?: unknown;
  readonly metadata?: unknown;
  readonly author?: unknown;
  readonly category?: unknown;
  readonly version?: unknown;
}, type: ConsolePortfolioElementType, fallbackDescription?: string) {
  const text = (value: unknown) => typeof value === 'string' ? value.trim().replaceAll(/\s+/gu, ' ') : '';
  return {
    description: text(elementDescription(source, type === 'memories')) || text(fallbackDescription),
    author: text(source.author),
    category: text(source.category),
    elementVersion: text(source.version),
  };
}

export function clonePortfolioElementDetailRecord(
  record: ConsolePortfolioElementDetailRecord,
): ConsolePortfolioElementDetailRecord {
  return {
    ...clonePortfolioElementSummaryRecord(record),
    ...(record[impreciseMemory] ? {[impreciseMemory]: true as const} : {}),
    metadata: structuredClone(record.metadata) as Record<string, unknown>,
    content: record.content,
    ...(record.storageBytes === undefined ? {} : { storageBytes: record.storageBytes }),
  };
}
