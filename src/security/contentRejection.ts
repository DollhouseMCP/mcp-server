export type ContentRejectionReason = 'content_too_large' | 'metadata_too_large';

type SourceReason = 'entry_date' | 'memory_controls' | 'malicious_yaml' | 'invalid_yaml_field';

/** Only parser-created evidence survives the file index. Never trust a stored error message. */
export interface LoadIssue { readonly description: string }
const verified = new WeakSet<LoadIssue>();

export function loadIssue(description: string): LoadIssue {
  const issue = Object.freeze({ description });
  verified.add(issue);
  return issue;
}

export function safeDescription(issue?: LoadIssue): string | undefined {
  return issue && verified.has(issue) ? issue.description : undefined;
}

export function contentLoadIssue(error: unknown): LoadIssue | undefined {
  return findRejection(error)?.rejection.issue;
}

interface ContentRejection {
  issue?: LoadIssue;
  sourceReason?: SourceReason;
  path: string;
  reason?: ContentRejectionReason;
}

/** Process-local provenance for refusals determined by the inspected content. */
const contentRejections = new WeakMap<Error, ContentRejection>();

/** Mark only at a byte-derived refusal site, never at a generic catch boundary. */
export function markContentRejection<T extends Error>(error: T, path = 'metadata', reason?: ContentRejectionReason | {sourceReason: SourceReason}, issue?: LoadIssue): T {
  const rejection: ContentRejection = {path, issue};
  if (typeof reason === 'string') rejection.reason = reason;
  else if (reason) rejection.sourceReason = reason.sourceReason;
  contentRejections.set(error, rejection);
  return error;
}

function findRejection(error: unknown) {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    const rejection = contentRejections.get(current);
    if (rejection) return {rejection, error: current};
    seen.add(current);
    current = current.cause;
  }
  return undefined;
}

/** Wrapping preserves provenance; names, codes and severity do not establish it. */
export function isContentRejection(error: unknown): boolean {
  return findRejection(error) !== undefined;
}

/** Internal classification stays separate from fields copied into public issues. */
export function contentRejectionSource(error: unknown): SourceReason | undefined {
  return findRejection(error)?.rejection.sourceReason;
}

export function contentRejectionIssue(error: unknown): {path: string; message: string; reason?: ContentRejectionReason} | undefined {
  const match = findRejection(error);
  if (!match) return undefined;
  const {path, reason} = match.rejection;
  return {path, message: match.error.message, ...(reason && {reason})};
}
