/** Publication succeeded; callers must report committed progress, never retry it. */
export class DefinitionCommittedReadbackError extends Error {
  readonly code = 'EDEFINITIONCOMMITTED';
  constructor(readonly locator: string, cause: unknown) {
    super('Definition committed, but return hydration failed', { cause });
    this.name = 'DefinitionCommittedReadbackError';
  }
}
