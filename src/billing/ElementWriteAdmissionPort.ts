import type { DrizzleTx } from '../database/db-utils.js';

/** One element row about to be inserted or replaced inside the write transaction. */
export interface ElementWriteDescriptor {
  readonly userId: string;
  readonly elementType: string;
  /** Canonical stored element name (the row's identity within `userId` + `elementType`). */
  readonly elementName: string;
  /** UTF-8 byte length of the exact `raw_content` that will be stored. */
  readonly byteSize: number;
  /**
   * Existing element row UUID when the write updates a specific row by ID
   * (for example, a conditional memory-head replacement that may also rename
   * the row). When set, usage deltas measure against that row rather than
   * looking up `elementName`.
   */
  readonly existingElementId?: string;
}

/** Admission state resolved before a database connection is held for the write. */
export interface PreparedElementWriteAdmission {
  /**
   * Runs inside the element write transaction, before the row is written.
   * Serializes on the billing principal, measures usage with the storage-layer
   * reporter, and throws `EntitlementDeniedError` when the write is refused.
   */
  admit(tx: DrizzleTx, write: ElementWriteDescriptor): Promise<void>;
}

/**
 * Single choke point for hosted quota and entitlement admission on element
 * writes. Every element write (MCP tools, imports, installs, memory entries,
 * and web-console routes) reaches the database through a storage layer, which
 * consults this port. Reads, exports, and deletes never call it.
 */
export interface ElementWriteAdmissionPort {
  /**
   * Resolve entitlements before the write transaction opens so no database
   * connection is held while waiting on another one. Returns `null` when the
   * write is unmetered (local mode, billing disabled).
   */
  prepare(userId: string): Promise<PreparedElementWriteAdmission | null>;
}

/** Local/file-mode admission: zero database or billing dependency. */
export const NOOP_ELEMENT_WRITE_ADMISSION: ElementWriteAdmissionPort = Object.freeze({
  prepare: (): Promise<null> => Promise.resolve(null),
});

export type ElementWriteAdmissionProvider = () => ElementWriteAdmissionPort;

export const NOOP_ELEMENT_WRITE_ADMISSION_PROVIDER: ElementWriteAdmissionProvider = () => NOOP_ELEMENT_WRITE_ADMISSION;
