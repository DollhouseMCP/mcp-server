import { randomUUID } from 'node:crypto';
import type { ContentRejectionReason } from '../../security/contentRejection.js';

export type ElementRequestFailureReason = ContentRejectionReason
  | 'definition_unreadable'
  | 'definition_invalid'
  | 'name_changes_on_load'
  | 'system_owned_entry_field'
  | 'security_content_rejected';

export interface ElementRequestIssue {
  path: string;
  message: string;
  reason?: ElementRequestFailureReason;
  validationCode?: string;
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

export function isDefinitionRefusal(error: unknown): error is ElementRequestValidationError {
  return error instanceof ElementRequestValidationError && error.issues.some(issue => issue.reason === 'definition_unreadable' || issue.reason === 'definition_invalid');
}

const faults = new WeakMap<ElementRequestValidationError, string>();
export const validationUnavailable = 'Validation could not be completed. Nothing was written for this definition. Try again or contact support.';

export function validationFault(path: string, reason: ElementRequestFailureReason): ElementRequestValidationError {
  const failure = refusedElementContent({path, reason, message: validationUnavailable});
  faults.set(failure, randomUUID());
  return failure;
}

export function validationReference(error: ElementRequestValidationError): string | undefined {
  return faults.get(error);
}

export function withIssuePaths(error: ElementRequestValidationError, issues: readonly ElementRequestIssue[]): ElementRequestValidationError {
  const copy = new ElementRequestValidationError(error.errors, issues);
  const reference = validationReference(error);
  if (reference) faults.set(copy, reference);
  return copy;
}
