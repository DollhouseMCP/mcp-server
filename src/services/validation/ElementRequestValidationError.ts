import type { ContentRejectionReason } from '../../security/contentRejection.js';

export type ElementRequestFailureReason = ContentRejectionReason
  | 'definition_unreadable'
  | 'name_changes_on_load'
  | 'system_owned_entry_field'
  | 'security_content_rejected';

export interface ElementRequestIssue {
  path: string;
  message: string;
  reason?: ElementRequestFailureReason;
  loadedName?: string;
}

/** A request was refused before persistence, with authoring field locations. */
export class ElementRequestValidationError extends Error {
  readonly code = 'element_request_invalid';
  constructor(readonly errors: readonly string[], readonly issues: readonly ElementRequestIssue[] = errors.map(message => ({path: 'metadata', message}))) {
    super(`Invalid element request (validation failed): ${errors.join('\n')}`);
    this.name = 'ElementRequestValidationError';
  }
}

/** Refuse caller input with an owner-supplied field location. */
export function refuseElementRequest(path: string, message: string): never {
  throw new ElementRequestValidationError([message], [{path, message}]);
}

export function refuseElementRequestIssues(issues: {path: string; message: string}[], heading: string): void {
  if (!issues.length) return;
  const message = [heading, ...issues.map(issue => `  • ${issue.message}`)].join('\n');
  throw new ElementRequestValidationError([message], issues);
}

/** Preserve the content validator's classification when adding request context. */
export function refusedElementContent(issue: ElementRequestIssue): ElementRequestValidationError {
  return new ElementRequestValidationError([issue.message], [{...issue, reason: issue.reason ?? 'security_content_rejected'}]);
}

export function isUnreadableDefinition(error: unknown): error is ElementRequestValidationError {
  return error instanceof ElementRequestValidationError && error.issues[0]?.reason === 'definition_unreadable';
}
