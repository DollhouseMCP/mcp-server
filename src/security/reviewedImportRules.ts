import { AsyncLocalStorage } from 'node:async_hooks';

// Only these documentation warnings may be acknowledged. Never exempt a whole
// document, register a bundled hash or relax markup, YAML or credential checks.
export const IMPORT_WARNINGS = new Map([
  ['External command execution', ['command_reference', 'The text refers to an external command.']],
  ['Code evaluation', ['code_evaluation_reference', 'The text refers to a code evaluation function.']],
  ['Code execution', ['code_execution_reference', 'The text refers to a code execution function.']],
  ['Path traversal attempt', ['relative_path_reference', 'The text contains a path that traverses parent directories.']],
]);

const reviewed = new AsyncLocalStorage<Set<string>>();

export function isReviewedImportRule(description: string): boolean {
  return reviewed.getStore()?.has(description) ?? false;
}

export function withOrdinaryReadPolicy<T>(read: () => Promise<T>): Promise<T> {
  return reviewed.exit(read);
}

/** A subsequent read runs with normal validation, even for approved imports. */
export async function verifyImportReadability(read: () => Promise<unknown>): Promise<void> {
  if (reviewed.getStore()) await withOrdinaryReadPolicy(read);
}

/** Scope a detached preview or a verified write to the server's own findings. */
export async function withReviewedImportRules<T>(ruleIds: readonly string[], operation: () => Promise<T>): Promise<T> {
  const rules = new Set<string>();
  for (const [description, [id]] of IMPORT_WARNINGS) {
    if (ruleIds.includes(id)) rules.add(description);
  }
  try {
    return await reviewed.run(rules, operation);
  } finally {
    // Detached work from the manager must not retain this exception.
    rules.clear();
  }
}
