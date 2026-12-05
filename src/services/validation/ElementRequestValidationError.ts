/** A request was refused before persistence, with authoring field locations. */
export class ElementRequestValidationError extends Error {
  readonly code = 'element_request_invalid';
  constructor(readonly errors: readonly string[], readonly issues: readonly {path: string; message: string}[] = errors.map(message => ({path: 'metadata', message}))) {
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
