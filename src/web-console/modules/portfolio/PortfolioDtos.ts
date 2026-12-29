import type {
  ConsolePortfolioElementSummaryRecord,
  ConsolePortfolioElementDetailRecord,
  ConsolePortfolioElementType,
  ConsolePortfolioValidationStatus,
} from '../../stores/IPortfolioElementStore.js';
import { CONSOLE_PORTFOLIO_ELEMENT_TYPES } from '../../stores/IPortfolioElementStore.js';
import type { PortfolioSyncJobRecord } from '../../stores/IPortfolioSyncJobStore.js';

export interface PortfolioSummaryDto {
  readonly total_elements: number;
  readonly counts_by_type: Readonly<Record<ConsolePortfolioElementType, number>>;
  readonly updated_at: string | null;
}

export interface PortfolioElementSummaryDto {
  readonly type: ConsolePortfolioElementType;
  readonly name: string;
  readonly display_name: string | null;
  readonly description?: string;
  readonly author?: string;
  readonly category?: string;
  readonly element_version?: string;
  readonly version: number;
  readonly updated_at: string;
  readonly validation_status: ConsolePortfolioValidationStatus;
  readonly tags: readonly string[];
}

export interface PortfolioElementDetailDto extends PortfolioElementSummaryDto {
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly content: string;
}

export interface PortfolioElementValidationIssueDto {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface PortfolioElementValidationDto {
  readonly valid: boolean;
  readonly issues: readonly PortfolioElementValidationIssueDto[];
}

export interface PortfolioElementRenderDto {
  readonly type: ConsolePortfolioElementType;
  readonly name: string;
  readonly preview: string;
}

export interface PortfolioElementDeleteDto {
  readonly deleted: true;
  readonly type: ConsolePortfolioElementType;
  readonly name: string;
  readonly version: number;
  readonly deleted_at: string;
}

export interface PortfolioElementListDto {
  readonly complete?: boolean;
  readonly elements: readonly Partial<PortfolioElementSummaryDto>[];
}

export interface PortfolioExportDto {
  readonly format: 'dollhouse.portfolio.export.v1';
  readonly exported_at: string;
  readonly total_elements: number;
  readonly counts_by_type: Readonly<Record<ConsolePortfolioElementType, number>>;
  readonly elements: readonly PortfolioElementDetailDto[];
}

/** Fixed client-safe failure reasons; raw storage error text is never exposed. */
export const PORTFOLIO_EXPORT_FAILURE_REASONS = [
  'read_failed',
  'not_found',
  'invalid_content',
  'storage_unavailable',
] as const;

export type PortfolioExportFailureReason = typeof PORTFOLIO_EXPORT_FAILURE_REASONS[number];

export interface PortfolioExportFailureDto {
  readonly reference?: string;
  readonly name?: string;
  readonly reason: PortfolioExportFailureReason;
  readonly details?: readonly string[];
}

export interface PortfolioSyncJobDto {
  readonly job_id: string;
  readonly status: PortfolioSyncJobRecord['status'];
  readonly direction: PortfolioSyncJobRecord['direction'];
  readonly conflict_policy: PortfolioSyncJobRecord['conflictPolicy'];
  readonly status_url: string;
  readonly created_at: string;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly result_summary: Readonly<Record<string, unknown>> | null;
  readonly error_code: string | null;
}

export type PortfolioElementFields = ReadonlySet<string> | null;

export function serializePortfolioSummary(
  records: readonly ConsolePortfolioElementSummaryRecord[],
): PortfolioSummaryDto {
  const counts = Object.fromEntries(
    CONSOLE_PORTFOLIO_ELEMENT_TYPES.map(type => [type, 0]),
  ) as Record<ConsolePortfolioElementType, number>;
  let updatedAt: Date | null = null;
  for (const record of records) {
    counts[record.type] += 1;
    if (!updatedAt || record.updatedAt > updatedAt) updatedAt = record.updatedAt;
  }
  return {
    total_elements: records.length,
    counts_by_type: counts,
    updated_at: updatedAt?.toISOString() ?? null,
  };
}

export function serializePortfolioElementList(
  records: readonly ConsolePortfolioElementSummaryRecord[],
  fields: PortfolioElementFields,
): PortfolioElementListDto {
  return {
    elements: records.map(record => applyFields(serializePortfolioElementSummary(record), fields)),
  };
}

export function serializePortfolioElementSummary(
  record: ConsolePortfolioElementSummaryRecord,
): PortfolioElementSummaryDto {
  return {
    type: record.type,
    name: record.name,
    display_name: record.displayName,
    ...(record.description === undefined ? {} : { description: record.description }),
    ...(record.author ? { author: record.author } : {}),
    ...(record.category ? { category: record.category } : {}),
    ...(record.elementVersion ? { element_version: record.elementVersion } : {}),
    version: record.version,
    updated_at: record.updatedAt.toISOString(),
    validation_status: record.validationStatus,
    tags: [...record.tags],
  };
}

export function serializePortfolioElementDetail(
  record: ConsolePortfolioElementDetailRecord,
  fields: PortfolioElementFields,
): Partial<PortfolioElementDetailDto> {
  return applyFields({
    ...serializePortfolioElementSummary(record),
    metadata: record.metadata,
    content: record.content,
  }, fields);
}

export function serializePortfolioExport(
  records: readonly ConsolePortfolioElementDetailRecord[],
  exportedAt: Date,
): PortfolioExportDto {
  const counts = Object.fromEntries(
    CONSOLE_PORTFOLIO_ELEMENT_TYPES.map(type => [type, 0]),
  ) as Record<ConsolePortfolioElementType, number>;
  const elements: PortfolioElementDetailDto[] = [];
  for (const record of records) {
    counts[record.type] += 1;
    elements.push({
      ...serializePortfolioElementSummary(record),
      metadata: record.metadata,
      content: record.content,
    });
  }
  return {
    format: 'dollhouse.portfolio.export.v1',
    exported_at: exportedAt.toISOString(),
    total_elements: elements.length,
    counts_by_type: counts,
    elements,
  };
}

export function portfolioElementEtag(record: ConsolePortfolioElementSummaryRecord): string {
  if (record.contentHash) return `"sha256:${record.contentHash}"`;
  return `W/"portfolio:${record.type}:${record.canonicalName}:v${record.version}"`;
}

export function serializePortfolioSyncJob(record: PortfolioSyncJobRecord): PortfolioSyncJobDto {
  return {
    job_id: record.id,
    status: record.status,
    direction: record.direction,
    conflict_policy: record.conflictPolicy,
    status_url: `/api/v1/me/portfolio/sync/${record.id}`,
    created_at: record.createdAt.toISOString(),
    started_at: record.startedAt?.toISOString() ?? null,
    completed_at: record.completedAt?.toISOString() ?? null,
    result_summary: record.resultSummary,
    error_code: record.operationalErrorCode,
  };
}

function applyFields<T extends object>(
  dto: T,
  fields: PortfolioElementFields,
): Partial<T> {
  if (!fields) return dto;
  const projected: Partial<T> = {};
  for (const [key, value] of Object.entries(dto)) {
    if (fields.has(key)) {
      projected[key as keyof T] = value as T[keyof T];
    }
  }
  return projected;
}
