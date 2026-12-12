import {
  canonicalizePortfolioElementName,
  PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES,
  PORTFOLIO_ELEMENT_METADATA_MAX_BYTES,
  PORTFOLIO_ELEMENT_TAGS_MAX,
  type ConsolePortfolioElementType,
} from '../../stores/IPortfolioElementStore.js';
import { isValidDisplayString } from '../../stores/ConsoleStoreValidation.js';
import type { PortfolioElementValidationIssueDto } from './PortfolioDtos.js';

/**
 * Pre-write payload validation mirroring the store record contract
 * (validatePortfolioElementSummaryRecord), so contract violations 422 BEFORE
 * anything persists. Exported so the collection install path applies the same
 * caps as the direct create/update routes.
 */
export function validateElementPayload(type: ConsolePortfolioElementType, input: {
  readonly name?: string;
  readonly displayName?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly content?: string;
  readonly tags?: readonly string[];
}): readonly PortfolioElementValidationIssueDto[] {
  const issues: PortfolioElementValidationIssueDto[] = [];
  if (!input.name || input.name.trim() === '') issues.push(issue('name', 'required', 'name is required.'));
  if (input.name && canonicalizePortfolioElementName(input.name) === '') issues.push(issue('name', 'invalid', 'name must have a canonical form.'));
  if (input.name && input.name.trim() !== '' && !isValidDisplayString(input.name, 200)) {
    issues.push(issue('name', 'invalid', 'name must be a printable string of at most 200 characters.'));
  }
  if (input.displayName?.trim() === '') {
    issues.push(issue('display_name', 'invalid', 'display_name must be non-empty when provided.'));
  } else if (input.displayName != null && !isValidDisplayString(input.displayName, 200)) {
    issues.push(issue('display_name', 'invalid', 'display_name must be a printable string of at most 200 characters.'));
  }
  issues.push(
    ...validateMetadataPayload(input.metadata),
    ...validateContentPayload(type, input.content, input.metadata),
  );
  if (input.content !== undefined && Buffer.byteLength(input.content, 'utf8') > PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES) {
    issues.push(issue('content', 'too_large', 'content must be at most 1 MiB.'));
  }
  issues.push(...validateTagsPayload(input.tags ?? []));
  return issues;
}

function validateContentPayload(
  type: ConsolePortfolioElementType,
  content: string | undefined,
  metadata: Readonly<Record<string, unknown>> | undefined,
): readonly PortfolioElementValidationIssueDto[] {
  const hasContent = typeof content === 'string' && content.trim() !== '';
  if ((type === 'templates' || type === 'memories') && !hasContent) {
    return [issue('content', 'required', 'content is required.')];
  }
  if ((type === 'personas' || type === 'skills') && !hasContent && !hasInstructions(metadata)) {
    return [issue('content', 'required', 'content or metadata.instructions is required.')];
  }
  if (type === 'agents' && !hasContent && !hasInstructions(metadata) && metadata?.goal === undefined) {
    return [issue('content', 'required', 'content, metadata.instructions, or metadata.goal is required.')];
  }
  if (type === 'ensembles' && !hasContent && !hasInstructions(metadata) && !hasEnsembleElements(metadata)) {
    return [issue('content', 'required', 'content, metadata.instructions, or metadata.elements is required.')];
  }
  return [];
}

function hasInstructions(metadata: Readonly<Record<string, unknown>> | undefined): boolean {
  return typeof metadata?.instructions === 'string' && metadata.instructions.trim() !== '';
}

function hasEnsembleElements(metadata: Readonly<Record<string, unknown>> | undefined): boolean {
  return Array.isArray(metadata?.elements) && metadata.elements.length > 0;
}

function validateMetadataPayload(metadata: Readonly<Record<string, unknown>> | undefined): readonly PortfolioElementValidationIssueDto[] {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return [issue('metadata', 'invalid_type', 'metadata must be a JSON object.')];
  const metadataBytes = serializedJsonByteLength(metadata);
  if (metadataBytes === null) return [issue('metadata', 'invalid', 'metadata must be JSON-serializable.')];
  if (metadataBytes > PORTFOLIO_ELEMENT_METADATA_MAX_BYTES) {
    return [issue('metadata', 'too_large', `metadata must be at most ${PORTFOLIO_ELEMENT_METADATA_MAX_BYTES} bytes.`)];
  }
  return [];
}

function validateTagsPayload(tags: readonly string[]): readonly PortfolioElementValidationIssueDto[] {
  const issues: PortfolioElementValidationIssueDto[] = [];
  if (tags.length > PORTFOLIO_ELEMENT_TAGS_MAX) {
    issues.push(issue('tags', 'too_many', `tags must contain at most ${PORTFOLIO_ELEMENT_TAGS_MAX} entries.`));
  }
  for (const [index, tag] of tags.entries()) {
    if (tag.trim() === '') {
      issues.push(issue(`tags.${index}`, 'invalid', 'tags must be non-empty strings.'));
    } else if (!isValidDisplayString(tag, 80)) {
      issues.push(issue(`tags.${index}`, 'invalid', 'tags must be printable strings of at most 80 characters.'));
    }
  }
  return issues;
}

function serializedJsonByteLength(value: unknown): number | null {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return null;
  }
}

function issue(path: string, code: string, message: string): PortfolioElementValidationIssueDto {
  return { path, code, message };
}
