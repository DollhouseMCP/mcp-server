export type ContentRejectionReason = 'content_too_large' | 'metadata_too_large';

interface ContentRejection {
  path: string;
  reason?: ContentRejectionReason;
}

/** Process-local provenance for refusals determined by the inspected content. */
const contentRejections = new WeakMap<Error, ContentRejection>();

/** Mark only at a byte-derived refusal site, never at a generic catch boundary. */
export function markContentRejection<T extends Error>(error: T, path = 'metadata', reason?: ContentRejectionReason): T {
  contentRejections.set(error, reason ? {path, reason} : {path});
  return error;
}

/** Wrapping preserves provenance; names, codes and severity do not establish it. */
export function isContentRejection(error: unknown): boolean {
  return contentRejectionIssue(error) !== undefined;
}

/** The original byte-derived refusal, including its field when the rejecting owner knows it. */
export function contentRejectionIssue(error: unknown): (ContentRejection & {message: string}) | undefined {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    const rejection = contentRejections.get(current);
    if (rejection) return {...rejection, message: current.message};
    seen.add(current);
    current = current.cause;
  }
  return undefined;
}
