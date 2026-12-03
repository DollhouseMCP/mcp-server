/** A replacement cannot change the authored identity of its observed target. */
export class DefinitionIdentityChangeError extends Error {
  readonly code = 'EIDENTITYCHANGE';

  constructor(readonly expectedName: string, readonly incomingName: string) {
    super(`EIDENTITYCHANGE: Definition names ${JSON.stringify(incomingName)}, not ${JSON.stringify(expectedName)}`);
    this.name = 'DefinitionIdentityChangeError';
  }
}

/** Both request preflight and publication require the exact observed authored name. */
export function assertDefinitionIdentity(expectedName: string, incomingName: string): void {
  if (incomingName !== expectedName) throw new DefinitionIdentityChangeError(expectedName, incomingName);
}
