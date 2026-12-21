/** A confirmed name or publication conflict. Filesystem setup errors can also carry EEXIST. */
export class ElementCreateConflict extends Error {
  readonly code = 'EEXIST';
  readonly occupantName?: string;

  constructor(message: string, readonly storedName?: string, unreadable?: { occupantName: string; cause: unknown }) {
    super(message, unreadable);
    this.occupantName = unreadable?.occupantName ?? storedName;
  }
}
