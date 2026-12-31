import type { DefinitionAdmission } from './ElementLoader.js';
import { definitionMessage, neutralMessage } from '../../services/validation/definitionMessages.js';
import type { SaveAttemptWitness } from '../../storage/IStorageLayer.js';
import type { IElement, ValidationError, ElementValidationResult } from '../../types/elements/IElement.js';
import { ElementRequestValidationError, validationFault, validationReference, type ElementRequestIssue } from '../../services/validation/ElementRequestValidationError.js';
import { logger } from '../../utils/logger.js';
import { contentRejectionIssue } from '../../security/contentRejection.js';

export function requestIssuePath(field: string, prefix: string): string {
  const root = /^(?:name|instructions|content|id|version|metadata|extensions|references|ratings|entries)(?:$|[.[])/u;
  return field.startsWith(prefix) || root.test(field) ? field : prefix + field;
}

function definitionPath({field, memberIndex}: ValidationError): string {
  if (memberIndex !== undefined) return `metadata.elements[${memberIndex}].dependencies`;
  if (field === 'metadata.name') return 'name';
  if (field === 'memory') return 'content';
  return requestIssuePath(field, 'metadata.');
}

function describe(error: ValidationError): ElementRequestIssue {
  const path = definitionPath(error);
  const validationCode = error.validationCode ?? error.code;
  const message = validationCode && definitionMessage(validationCode);
  if (!message) return {path, message: neutralMessage, reason: 'definition_invalid'};
  return {path, message, reason: 'definition_invalid', validationCode};
}

export function refuseIssues(attempt: SaveAttemptWitness, issues: ElementRequestIssue[], context = ''): never {
  attempt.refusedBeforeWrite = true;
  throw new ElementRequestValidationError(issues.map(i => context + i.path + ': ' + i.message), issues);
}

export function refuseFault(attempt: SaveAttemptWitness, cause: unknown, stage: string, reader = false): never {
  attempt.refusedBeforeWrite = true;
  if (cause instanceof ElementRequestValidationError) throw cause;
  const marked = contentRejectionIssue(cause);
  if (marked) refuseIssues(attempt, [{path: marked.path, reason: 'definition_unreadable', message: 'The saved definition could not be loaded.'}]);
  const failure = validationFault('metadata', reader ? 'definition_unreadable' : 'definition_invalid');
  Object.defineProperty(failure, 'cause', {value: cause});
  try {
    logger.error('Definition validation unavailable', {
      stage, correlationId: validationReference(failure),
      kind: cause instanceof TypeError ? 'TypeError' : 'Error',
    });
  } catch { /* Diagnostics must never replace the refusal. */ }
  throw failure;
}

/** Check only fields exposed by a live definition, never runtime state. */
export function checkDefinition(element: IElement, attempt: SaveAttemptWitness = {}): void {
  try {
    const errors = element.definitionErrors?.();
    if (errors?.length) refuseIssues(attempt, errors.map(describe));
  } catch (cause) {
    refuseFault(attempt, cause, 'fields/' + element.type);
  }
}

export function checkResult(result: ElementValidationResult, attempt: SaveAttemptWitness, context = ''): void {
  if (result.errors?.length) refuseIssues(attempt, result.errors.map(describe), context);
  if (result.valid === false) refuseFault(attempt, new Error('Missing validation diagnostics'), 'validation');
}

export function checkMemory(element: IElement, attempt: SaveAttemptWitness = {}): void {
  try {
    checkResult(element.validate(), attempt, 'Invalid memory: ');
  } catch (cause) {
    refuseFault(attempt, cause, 'memory');
  }
}

export function admitStoredCopy(admit: DefinitionAdmission, type: string, content: string, reference: string): Promise<void> {
  return type === 'memories' ? admit(type, content, reference, {}, true) : admit(type, content, reference, {});
}

/** Retain the caller's refusal evidence even when an injected reader throws directly. */
export async function admitRead(reader: {assertDefinitionReadable(content: string, reference: string, attempt: SaveAttemptWitness, stored?: boolean): Promise<void>},
  content: string, reference: string, attempt: SaveAttemptWitness, stored = false): Promise<void> {
  try {
    if (stored) await reader.assertDefinitionReadable(content, reference, attempt, true);
    else await reader.assertDefinitionReadable(content, reference, attempt);
  } catch (error) {
    if (error instanceof ElementRequestValidationError) attempt.refusedBeforeWrite = true;
    throw error;
  }
}

/** Keep existing security and size errors intact while recording a deterministic refusal. */
export function checkSerialized(attempt: SaveAttemptWitness, inspect: () => void): void {
  try {
    inspect();
  } catch (error) {
    if (contentRejectionIssue(error) || error instanceof ElementRequestValidationError) attempt.refusedBeforeWrite = true;
    throw error;
  }
}
