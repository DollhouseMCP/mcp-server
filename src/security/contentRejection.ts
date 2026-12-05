/** Process-local provenance for refusals determined by the inspected content. */
const contentRejections = new WeakMap<Error, string>();

/** Mark only at a byte-derived refusal site, never at a generic catch boundary. */
export function markContentRejection<T extends Error>(error: T, fieldPath = 'metadata'): T {
  contentRejections.set(error, fieldPath);
  return error;
}

/** Wrapping preserves provenance; names, codes and severity do not establish it. */
export function isContentRejection(error: unknown): boolean {
  return contentRejectionIssue(error) !== undefined;
}

/** The original byte-derived refusal, including its field when the rejecting owner knows it. */
export function contentRejectionIssue(error: unknown): {path: string; message: string} | undefined {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    const path = contentRejections.get(current);
    if (path !== undefined) return {path, message: current.message};
    seen.add(current);
    current = current.cause;
  }
  return undefined;
}
