import { definitionMessage, neutralMessage } from './definitionMessages.js';
import { type ElementRequestIssue, ElementRequestValidationError, validationReference, validationUnavailable } from './ElementRequestValidationError.js';

const scalar = new Set([
  'name', 'display_name', 'content', 'metadata', 'tags', 'id', 'version', 'entries',
  'ratings.aiRating', 'ratings.userRating', 'extensions.decisionFramework', 'extensions.riskTolerance',
  ...['name','description','instructions','maxEntries','retentionDays','complexity','proficiency_level',
    'privacyLevel','storageBackend','onFull','priority','retention_policy.default','maxNestingDepth',
    'resourceLimits.maxMemoryMb','resourceLimits.maxExecutionTimeMs','state','examples','maxConcurrentGoals','decisionFramework','riskTolerance','includes','variables','elements'].map(key => 'metadata.' + key),
]);
const indexed = new Set([
  'references[].uri', 'references[].title', 'entries[].content', 'entries[].timestamp', 'entries[].expiresAt',
  'metadata.variables[].name', 'metadata.variables[].validation', 'metadata.parameters[].name',
  'metadata.parameters[].type', 'metadata.goal.parameters[].type', 'metadata.parameters[].options', 'metadata.elements[].dependencies', 'metadata.elements[].dependencies[]',
]);

export function safeStorePath(path: string): string {
  if (!path || path.length > 128 || /[^a-zA-Z0-9_.[\]]/u.test(path)) return 'item';
  const stripped = path.replace(/^metadata\.(?=entries\[)/u, '');
  const shape = stripped.replaceAll(/\[(?:0|[1-9]\d{0,5})\]/gu, '[]');
  if (stripped.includes('[]')) return 'item';
  for (const prefix of ['', 'metadata.']) {
    if (scalar.has(prefix + stripped) || indexed.has(prefix + shape)) return prefix + stripped;
  }
  return 'item';
}

/** Only presentation uses this spelling. Lookup and mutation always use the original identity. */
export function displayName(name: string): string {
  if (!name || name.length > 100 || !/^[\p{L}\p{N}\p{M} ._-]+$/u.test(name) || name.includes('..')) return 'unnamed element';
  return name.trim() || 'unnamed element';
}

function refusalMessage(issue?: ElementRequestIssue): string {
  if (issue?.reason === 'definition_unreadable') {
    if (issue.validationCode === 'INVALID_MAX_CONCURRENT_GOALS') return 'Invalid maximum concurrent goal count.';
    return issue.validationCode ? neutralMessage : 'The saved definition could not be loaded.';
  }
  if (issue?.reason !== 'definition_invalid' || !issue.validationCode) return neutralMessage;
  return definitionMessage(issue.validationCode) ?? neutralMessage;
}

export function displayRefusal(error: unknown) {
  if (!(error instanceof ElementRequestValidationError)) return undefined;
  const issue = error.issues[0];
  const field = safeStorePath(issue?.path ?? '');
  const reference = validationReference(error);
  if (reference) return {field, reference, message: validationUnavailable, remedy: 'Try again or contact support.'};
  const message = refusalMessage(issue);
  return {field, message, remedy: 'Correct the remote definition and sync again.'};
}
