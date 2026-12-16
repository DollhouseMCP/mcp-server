/**
 * Console session token storage and verification (#1780).
 *
 * Manages the file at `~/.dollhouse/run/console-token.auth.json` which
 * holds the Bearer tokens that authenticate requests to the web console.
 * The file is created on first leader election and persists across
 * restarts — tokens only rotate when explicitly requested.
 *
 * The `.auth` filename suffix keeps this state isolated from any legacy
 * no-authentication DollhouseMCP installation running on the same
 * machine. The port, lock file, and token file all share the same
 * isolation strategy — see `src/config/env.ts` for the port, and
 * `LeaderElection.ts` for the lock file.
 *
 * Schema is forward-compatible with multi-device, multi-tenant, and
 * scope-restricted tokens for Phase 2+. Phase 1 uses a single "console"
 * kind token and stubs the scope/boundary checks.
 *
 * File format (version 1):
 * ```json
 * {
 *   "version": 1,
 *   "tokens": [
 *     {
 *       "id": "018e1a2b-...",
 *       "name": "Kermit on mick-MacBook-Pro",
 *       "kind": "console",
 *       "token": "<64-hex>",
 *       "scopes": ["admin"],
 *       "elementBoundaries": null,
 *       "tenant": null,
 *       "platform": "local",
 *       "labels": {},
 *       "createdAt": "2026-04-04T20:00:00.000Z",
 *       "lastUsedAt": null,
 *       "createdVia": "initial-setup"
 *     }
 *   ],
 *   "totp": { "enrolled": false, "secret": null, "backupCodes": [] }
 * }
 * ```
 *
 * @since v2.1.0 — Issue #1780
 */

import { consoleRunDirectory } from '../../config/standaloneWebPaths.js';
import { hostname, platform } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdir, readFile, rename, writeFile, chmod, unlink, lstat } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Secret, TOTP } from 'otpauth';
import { UnicodeValidator } from '../../security/validators/unicodeValidator.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import { logger } from '../../utils/logger.js';
import { withRecoverableFileWriteLock } from '../../utils/RecoverableFileWriteLock.js';
import { acquireSlidingWindow } from '../../utils/SlidingWindowRateLimiter.js';

/** Directory for runtime state files — same as LeaderElection. */
const RUN_DIR = consoleRunDirectory();

/**
 * Default path to the authenticated console's token file.
 *
 * The `.auth` suffix isolates this from any legacy no-authentication
 * DollhouseMCP installation that may also be running on the same
 * machine. Legacy installs did not write a token file at all; the
 * authenticated console writes `console-token.auth.json`. Combined with
 * the port and lock-file separation, this gives the two generations of
 * the console fully independent state trees under `~/.dollhouse/run/`.
 *
 * Callers can override via `DOLLHOUSE_CONSOLE_TOKEN_FILE` in the env.
 */
const DEFAULT_TOKEN_FILE = join(RUN_DIR, 'console-token.auth.json');

/** Current token file schema version. */
const TOKEN_FILE_VERSION = 1 as const;

/** Token length in bytes (produces a 64-character hex string). */
const TOKEN_BYTES = 32;

/** File mode for the token file — owner read/write only. */
const TOKEN_FILE_MODE = 0o600;
const TOKEN_FILE_RECOVERY_MESSAGE = 'Console token file needs recovery. Restart the console to recover or restore a valid enrolled token file.';
const APPROVAL_ATTEMPT_LIMIT = 10;
const APPROVAL_WINDOW_MS = 60_000;
export const DIALOG_APPROVAL_TTL_MS = 300_000;

/**
 * TOTP configuration — RFC 6238 defaults. These are compiled-in so the
 * otpauth URI is deterministic and compatible with every common authenticator
 * app (Google Authenticator, 1Password, Authy, Bitwarden, etc.).
 */
const TOTP_ISSUER = 'DollhouseMCP';
const TOTP_ALGORITHM = 'SHA1' as const;
const TOTP_DIGITS = 6;
const TOTP_PERIOD_SECONDS = 30;
const TOTP_SECRET_SIZE_BYTES = 20; // 160 bits — the RFC 6238 recommendation
/**
 * ±2 time step tolerance (±60s drift) → 150 second total validity window.
 *
 * The naive choice would be `window: 1` (±30s, 90s total) which is the RFC
 * 6238 default and matches most web login flows where the user types a code
 * they just generated, with sub-second latency to the server. That doesn't
 * cover our real deployment profile:
 *
 * 1. **Async bridge flows** — DollhouseBridge over Zulip (or similar chat
 *    transports) can add 10-60 seconds of latency between the user typing
 *    the code and the MCP server verifying it. A code typed with a few
 *    seconds of lifetime remaining can slide out of the validation window
 *    before reaching the server.
 *
 * 2. **Clock drift** — containers, VMs, and phones with lazy NTP can
 *    disagree with the server by tens of seconds. ±30s gives zero margin
 *    against any drift at all.
 *
 * `window: 2` gives 5 valid codes out of 10^6 per attempt (vs. 3 with
 * window=1). Combined with the 10/min rate limiter and the always-on auth
 * gate, brute-force success probability remains below 5e-5 per minute —
 * well within the security envelope. `window: 3` (±90s, 210s total) is
 * defensible but reserved for future deployment pressure; easier to widen
 * later than to narrow later.
 *
 * Note: the window is anchored to the **server's verification clock**, not
 * the user's code-generation clock. When a user complains that a code they
 * "just typed" was rejected, the error message nudges them to submit codes
 * with plenty of step-lifetime remaining.
 */
const TOTP_VALIDATE_WINDOW = 2;

/**
 * Error message for a failed TOTP code check. Includes a hint about the
 * common failure mode (code aged out in transit) so users on high-latency
 * channels know what to try differently on retry.
 */
const INVALID_TOTP_MESSAGE =
  'Invalid TOTP code. When copying from an authenticator app, use a code ' +
  'with plenty of lifetime remaining — codes can age out in transit on ' +
  'slower channels (e.g. chat bridges). Wait for a fresh code if unsure.';
/** Pending enrollments expire this long after begin() to limit in-memory secret lifetime. */
const TOTP_PENDING_TTL_MS = 10 * 60 * 1000; // 10 minutes
/**
 * Hard cap on concurrent pending enrollments. An authenticated caller who
 * misbehaves could otherwise fill the in-memory Map with 10-minute-TTL
 * secrets. Realistic users need at most 1 pending enrollment at a time;
 * 10 is generous headroom for retry-during-enrollment scenarios.
 *
 * When the cap is hit, `beginTotpEnrollment` throws `TOO_MANY_PENDING`
 * (mapped to HTTP 429). Rejecting loudly is preferred over silently
 * evicting someone else's legitimate pending entry.
 */
const MAX_PENDING_ENROLLMENTS = 10;

/**
 * Grace window for old tokens after rotation — 15 seconds.
 *
 * After a rotation, the previous token value stays valid for this period to
 * cover in-flight requests from the rotating tab and any other local processes
 * that read the token file but haven't picked up the new value yet. All
 * consumers are loopback-only (127.0.0.1), so network latency is negligible
 * and 15s is generous.
 *
 * Grace entries are per-rotation and in-memory only — they are never persisted
 * to disk. A leader crash kills all grace entries, which is the safe failure
 * mode (callers re-auth with the new token from the file).
 */
const ROTATION_GRACE_MS = 15_000;

/** Number of backup codes generated on enrollment. */
const BACKUP_CODE_COUNT = 10;
/** Characters per backup code — Crockford base32-ish, no ambiguous chars. */
const BACKUP_CODE_LENGTH = 8;
/**
 * Backup code alphabet — Crockford base32 (32 chars, excludes I/L/O/U).
 * 5 bits per char × 8 chars = 40 bits per code, plenty for one-shot use.
 */
const BACKUP_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * Strict format for console tokens — 64 lowercase hex characters.
 * Used as a defense-in-depth check in verify(): even if the caller forgot
 * to sanitize the presented value, we reject anything that isn't a legitimate
 * 256-bit hex token before reaching the constant-time comparison.
 * DMCP-SEC-004 mitigation.
 */
const TOKEN_FORMAT = /^[0-9a-f]{64}$/;

/**
 * Element visibility boundary — Phase 3 enterprise feature.
 * Phase 1 always stores `null`; the field exists so the schema is stable.
 */
export interface ElementBoundary {
  allowCategories?: string[];
  denyCategories?: string[];
  allowTypes?: string[];
  denyTypes?: string[];
}

/**
 * A single token entry in the console token file.
 *
 * Enterprise-ready fields (`scopes`, `elementBoundaries`, `tenant`, `platform`,
 * `labels`) are present from Phase 1 but not enforced — the middleware treats
 * every valid token as admin-scoped, single-tenant, all-elements for now.
 * Phase 2+ flips enforcement on without requiring a schema migration.
 */
export interface ConsoleTokenEntry {
  /** Stable unique identifier for this token (UUID v4). */
  id: string;
  /** Human-readable name shown in the Security tab. */
  name: string;
  /** What kind of client this token is for. */
  kind: 'console' | 'device' | 'automation';
  /** The secret Bearer value. 64 hex chars (256 bits of entropy). */
  token: string;
  /** Scopes granted to this token. Phase 1 = always `["admin"]`. */
  scopes: string[];
  /** Element visibility restriction. Phase 1 = always `null`. */
  elementBoundaries: ElementBoundary | null;
  /** Tenant identifier for multi-tenant deployments. Phase 1 = always `null`. */
  tenant: string | null;
  /** Where this token is used. Phase 1 = always `"local"`. */
  platform: string;
  /** Opaque metadata for enterprise tooling. Phase 1 = always `{}`. */
  labels: Record<string, string>;
  /** ISO timestamp of token creation. */
  createdAt: string;
  /** ISO timestamp of most recent use, or null if never used. */
  lastUsedAt: string | null;
  /** How this token was created — "initial-setup", "pairing", "rotation", etc. */
  createdVia: string;
}

/**
 * TOTP enrollment state.
 *
 * Populated by Phase 2 (#1794). The `secret` field holds the base32-encoded
 * RFC 6238 secret in plaintext — the surrounding file is 0600, which matches
 * standard file-based TOTP storage practice (SSH keys, age identity files,
 * 1Password vault backups). Encrypting the secret at rest with an OS keychain
 * is a future enhancement.
 *
 * Backup codes are stored as **sha256 hex hashes**, never plaintext. The
 * plaintext codes are shown to the user exactly once at enrollment confirm
 * time. Each backup code is single-use: consuming one removes its hash from
 * this array.
 *
 * `enrolledAt` is optional for backward compatibility with Phase 1 files,
 * which were written with only `{enrolled, secret, backupCodes}`.
 */
export interface TotpState {
  enrolled: boolean;
  secret: string | null;
  backupCodes: string[];
  enrolledAt?: string | null;
}

/**
 * Public-safe view of TOTP state — never leaks secret material.
 * Returned from the status endpoint and from store methods that need to
 * report enrollment state to callers.
 */
export type TotpStatus = {
  enrolled: boolean;
  enrolledAt: string | null;
  backupCodesRemaining: number;
} | {
  enrollmentState: 'recovering';
  enrolled: null;
  enrolledAt: null;
  backupCodesRemaining: 0;
};

/**
 * Result of `beginTotpEnrollment` — the caller needs all of these to show a
 * QR code and manual-entry fallback in the UI. None of this is persisted;
 * the pending state only lives in-memory until confirmed.
 */
export interface TotpEnrollmentBegin {
  pendingId: string;
  /** Base32-encoded TOTP secret for manual entry (grouped display is caller's job). */
  secret: string;
  /** Full `otpauth://` URI for authenticator apps to import. */
  otpauthUri: string;
  /** Timestamp (ms since epoch) when this pending enrollment expires. */
  expiresAt: number;
}

/**
 * Result of `confirmTotpEnrollment` — the plaintext backup codes are
 * returned to the caller exactly once, at this point, and then only their
 * hashes are retained. The caller must display them to the user immediately
 * and never log them.
 */
export interface TotpEnrollmentConfirm {
  backupCodes: string[];
  enrolledAt: string;
}

/**
 * Result of `rotatePrimary` — returned to the caller so they can update
 * the browser token in-place and display the grace-window deadline.
 */
export interface RotationResult {
  /** The new 64-hex token value. The caller must treat this as a secret. */
  token: string;
  /** ISO timestamp of the rotation. */
  rotatedAt: string;
  /** ms-since-epoch deadline after which the old token stops verifying. */
  graceUntil: number;
}

/** In-memory grace entry for a recently-rotated token. */
interface GraceEntry {
  buf: Buffer;
  expiresAt: number;
}

/** Internal pending-enrollment state — secret held in memory only. */
interface PendingEnrollment {
  secret: string;
  label: string;
  expiresAt: number;
  tokenId?: string;
}

/**
 * Typed error for TOTP store operations. Carries a machine-readable
 * `code` field so the HTTP layer can map failures to consistent response
 * codes without parsing free-form error messages. Callers (CLI, UI) can
 * branch on `code` instead of the human-readable `message`.
 */
export class TotpError extends Error {
  constructor(message: string, public readonly code: TotpErrorCode) {
    super(message);
    this.name = 'TotpError';
  }
}

/** Discriminated set of TOTP failure reasons surfaced by the store. */
export type TotpErrorCode =
  | 'ALREADY_ENROLLED'
  | 'NOT_ENROLLED'
  | 'PENDING_NOT_FOUND'
  | 'INVALID_TOTP_CODE'
  | 'STORE_NOT_INITIALIZED'
  | 'TOO_MANY_PENDING'
  | 'TOTP_REQUIRED';

/**
 * The full on-disk token file structure.
 */
export interface ConsoleTokenFile {
  version: typeof TOKEN_FILE_VERSION;
  tokens: ConsoleTokenEntry[];
  totp: TotpState;
  enrollmentState?: 'recovering';
  /** Once set, a missing approval state file requires recovery. */
  approvalStateInitialized?: true;
}

export type ApprovalEnrollment = 'enrolled' | 'unenrolled' | 'unknown';

/** Metadata supplied by the server from a pending request. */
export interface DialogApprovalRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly operationDigest: string;
  readonly expiresAt: number;
}

export type ApprovalDialog = (
  request: DialogApprovalRequest,
  enrollment: Exclude<ApprovalEnrollment, 'unknown'>,
) => Promise<{ confirmed: false } | { confirmed: true; code?: string }>;

export type DialogApprovalResult =
  'approved' | 'refused' | 'unavailable' | 'rate_limited' | 'spent' | 'expired';

interface DialogApprovalState {
  attempts: number[];
  spent: Record<string, number>;
}

/**
 * A safe-to-log view of a token entry — the secret `token` field is
 * replaced with a masked preview so it never appears in logs or API responses.
 */
export interface MaskedTokenEntry extends Omit<ConsoleTokenEntry, 'token'> {
  tokenPreview: string;
}

/**
 * Generate a cryptographically random token.
 * Returns 64 hex characters (256 bits of entropy).
 */
function generateTokenValue(): string {
  return randomBytes(TOKEN_BYTES).toString('hex');
}

/**
 * Mask a token for display — shows first 8 chars only.
 */
function maskToken(token: string): string {
  if (token.length <= 8) return '••••••••';
  return `${token.slice(0, 8)}${'•'.repeat(Math.min(56, token.length - 8))}`;
}

/**
 * Build a human-readable default name from a puppet name and the machine hostname.
 * Example: "Console: Kermit on mick-MacBook-Pro".
 *
 * The puppet name is passed in rather than imported to avoid a circular dependency
 * with SessionNames (which only generates per-process names).
 */
function defaultTokenName(puppetName: string): string {
  const host = hostname() || 'localhost';
  return `Console: ${puppetName} on ${host}`;
}

/**
 * Generate a batch of random backup codes. Each code is `BACKUP_CODE_LENGTH`
 * characters drawn uniformly from `BACKUP_CODE_ALPHABET` (Crockford base32,
 * 32 characters, 5 bits per char). Uses rejection sampling against 256-bit
 * random bytes to avoid modulo bias.
 */
function generateBackupCodes(): string[] {
  // 32-char alphabet divides 256 evenly (256 / 32 = 8), so the simple
  // mod-32 mapping has no bias. Generate one byte per character.
  const codes: string[] = [];
  for (let i = 0; i < BACKUP_CODE_COUNT; i++) {
    const bytes = randomBytes(BACKUP_CODE_LENGTH);
    let code = '';
    for (let j = 0; j < BACKUP_CODE_LENGTH; j++) {
      code += BACKUP_CODE_ALPHABET[bytes[j] & 0x1f];
    }
    codes.push(code);
  }
  return codes;
}

/**
 * Hash a backup code for storage. sha256 hex is plenty — these codes are
 * high-entropy (40 bits) and we only need to detect a tamper, not resist
 * password-cracking on a leaked hash.
 */
function hashBackupCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

/**
 * Normalize a user-entered backup code before hashing: uppercase, strip
 * whitespace, strip dashes (users often type codes in groups like
 * "XXXX-XXXX"). Returns the canonical form that matches what we stored.
 */
function normalizeBackupCode(raw: string): string {
  return raw.replaceAll(/[\s-]/g, '').toUpperCase();
}

/**
 * Build the full otpauth:// URI for a given secret and display label.
 * The label is URI-encoded by `otpauth` internally via URIComponent.
 */
function buildTotpUri(secret: Secret, label: string): string {
  const totp = new TOTP({
    issuer: TOTP_ISSUER,
    label,
    algorithm: TOTP_ALGORITHM,
    digits: TOTP_DIGITS,
    period: TOTP_PERIOD_SECONDS,
    secret,
  });
  return totp.toString();
}

/**
 * Validate a single token entry object. Returns true if the entry has all
 * required fields with the correct types. Extracted from validateTokenFile
 * to keep the top-level validator's cognitive complexity manageable.
 */
function isValidTokenEntry(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const e = raw as Record<string, unknown>;
  return (
    typeof e.id === 'string' && e.id.length > 0 &&
    typeof e.name === 'string' &&
    typeof e.token === 'string' && TOKEN_FORMAT.test(e.token) &&
    typeof e.kind === 'string' &&
    Array.isArray(e.scopes) &&
    typeof e.createdAt === 'string'
  );
}

function isValidTotpState(raw: unknown): raw is TotpState {
  if (!raw || typeof raw !== 'object') return false;
  const { enrolled, secret, backupCodes, enrolledAt } = raw as Record<string, unknown>;
  if (enrolledAt != null && typeof enrolledAt !== 'string') return false;
  if (!Array.isArray(backupCodes) || !backupCodes.every(
    (hash: unknown) => typeof hash === 'string' && /^[0-9a-f]{64}$/i.test(hash),
  )) return false;
  if (enrolled === false) return secret === null && backupCodes.length === 0;
  // Both current and legacy enrollment use a 20-byte Base32 secret.
  return enrolled === true && typeof secret === 'string' && /^[A-Z2-7]{32}$/i.test(secret);
}

function isValidEnrollmentState(state: unknown, totp: TotpState): boolean {
  return state === undefined || (state === 'recovering' && totp.enrolled === false);
}

/**
 * Validate that a parsed JSON object conforms to the expected token file schema.
 * Returns a typed ConsoleTokenFile or null if invalid.
 */
function validateTokenFile(raw: unknown): ConsoleTokenFile | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;

  if (obj.version !== TOKEN_FILE_VERSION) return null;
  if (!Array.isArray(obj.tokens) || obj.tokens.length === 0) return null;
  if (!isValidTotpState(obj.totp)) return null;
  if (!isValidEnrollmentState(obj.enrollmentState, obj.totp)) return null;
  if (!obj.tokens.every(isValidTokenEntry)) return null;
  if (obj.approvalStateInitialized !== undefined && obj.approvalStateInitialized !== true) return null;

  return raw as ConsoleTokenFile;
}

type TotpVerification =
  | { ok: true; method: 'totp' | 'backup'; backupCodesRemaining: number }
  | { ok: false };

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseDialogApprovalState(content: string): DialogApprovalState {
  const raw: unknown = JSON.parse(content);
  if (!raw || typeof raw !== 'object') throw new Error('Invalid dialog approval state');
  const { attempts, spent } = raw as Record<string, unknown>;
  if (!Array.isArray(attempts) || !attempts.every(isTimestamp) ||
      !spent || typeof spent !== 'object' || Array.isArray(spent)) {
    throw new Error('Invalid dialog approval state');
  }
  const entries = Object.entries(spent);
  if (!entries.every(([hash, expiry]) => TOKEN_FORMAT.test(hash) && isTimestamp(expiry))) {
    throw new Error('Invalid dialog approval spend records');
  }
  return { attempts, spent: Object.fromEntries(entries) };
}

async function writePrivateJson(filePath: string, value: object): Promise<void> {
  const tmpFile = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpFile, JSON.stringify(value, null, 2), {
      encoding: 'utf8', flag: 'wx', mode: TOKEN_FILE_MODE,
    });
    await chmod(tmpFile, TOKEN_FILE_MODE);
    await rename(tmpFile, filePath);
  } catch (err) {
    try { await unlink(tmpFile); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Stateful store that owns the console token file and verifies presented tokens.
 *
 * The leader keeps a verification cache for HTTP requests. Token-file writers
 * in every process take the same lock and base their changes on a fresh read.
 */
export class ConsoleTokenStore {
  private readonly filePath: string;
  private data: ConsoleTokenFile | null = null;
  private tokenFileNeedsRecovery = false;
  /**
   * Pre-converted Buffer cache keyed by entry id. Populated whenever `this.data`
   * is assigned (load, create, future rotation). Verify() reuses the stored
   * buffers so the hot path doesn't re-allocate per-token on every request.
   * Negligible win with 1 token today; meaningful with Phase 2 multi-token
   * lookups. Not serialized — buffers are never written to disk.
   */
  private readonly tokenBuffers = new Map<string, Buffer>();
  /**
   * In-memory pending TOTP enrollments, keyed by opaque pendingId. Nothing
   * lives on disk until confirmTotpEnrollment() succeeds, which limits the
   * window in which a half-completed enrollment leaks a secret via file read.
   * Entries expire after TOTP_PENDING_TTL_MS (#1794).
   */
  private readonly pendingEnrollments = new Map<string, PendingEnrollment>();
  /**
   * In-memory grace buffer for recently-rotated tokens (#1795). After a
   * rotation, the old token value is stashed here with a per-rotation expiry
   * so in-flight requests that were sent before the rotation response arrived
   * still authenticate. Entries are per-rotation (concurrent rotations each
   * get their own grace slot) and never persisted to disk.
   */
  private readonly graceEntries: GraceEntry[] = [];

  constructor(filePath: string = DEFAULT_TOKEN_FILE) {
    this.filePath = filePath;
  }

  /**
   * Rebuild the token buffer cache after a data load, create, or mutation.
   * Keeps the hot verify() path allocation-free for the stored side.
   */
  private rebuildTokenBuffers(): void {
    this.tokenBuffers.clear();
    if (!this.data) return;
    for (const entry of this.data.tokens) {
      this.tokenBuffers.set(entry.id, Buffer.from(entry.token, 'utf8'));
    }
  }

  private async withTokenFileLock<T>(operation: () => Promise<T>): Promise<T> {
    await mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    return withRecoverableFileWriteLock(`${this.filePath}.lock`, operation);
  }

  private async withCurrentTokenFile<T>(operation: (file: ConsoleTokenFile) => Promise<T>): Promise<T> {
    this.assertTokenFileNotRecovering();
    if (!this.data) {
      throw new TotpError('Token store not initialized', 'STORE_NOT_INITIALIZED');
    }
    return this.withTokenFileLock(async () => {
      const latest = await this.readWithStatus();
      if (latest.status !== 'ok') this.rejectTokenFile(latest.status === 'missing' ? 'file disappeared' : latest.reason);
      this.retainLastUsedAt(latest.data);
      return operation(latest.data);
    });
  }

  private assertTokenFileNotRecovering(): void {
    if (this.tokenFileNeedsRecovery) {
      throw new TotpError(TOKEN_FILE_RECOVERY_MESSAGE, 'STORE_NOT_INITIALIZED');
    }
  }

  private rejectTokenFile(reason: string): never {
    this.clearCachedCredentials();
    logger.warn('[ConsoleToken] Token file needs recovery', { path: this.filePath, reason });
    throw new TotpError(TOKEN_FILE_RECOVERY_MESSAGE, 'STORE_NOT_INITIALIZED');
  }

  private clearCachedCredentials(): void {
    this.tokenFileNeedsRecovery = true;
    this.data = null;
    this.rebuildTokenBuffers();
    this.pendingEnrollments.clear();
    this.graceEntries.length = 0;
  }

  private retainLastUsedAt(file: ConsoleTokenFile): void {
    // Local bearer verification updates usage in memory. Carry it forward
    // only if the durable token still represents the same credential.
    const cached = new Map(this.data?.tokens.map(entry => [entry.id, entry]));
    for (const entry of file.tokens) {
      const previous = cached.get(entry.id);
      if (previous?.token === entry.token && previous.lastUsedAt &&
        (!entry.lastUsedAt || previous.lastUsedAt > entry.lastUsedAt)) {
        entry.lastUsedAt = previous.lastUsedAt;
      }
    }
  }

  private publishTokenFile(file: ConsoleTokenFile): void {
    this.retainLastUsedAt(file);
    this.data = file;
    this.rebuildTokenBuffers();
  }

  private async commitTokenFile(file: ConsoleTokenFile): Promise<void> {
    await this.write(file);
    this.publishTokenFile(file);
  }

  /**
   * Read the existing token file, or create a new one with a single initial
   * token if none exists. Idempotent — safe to call on every leader election.
   *
   * @param puppetName - A puppet name picked by the caller (e.g. from SessionNames)
   *                     used to build the default display name on first run.
   * @returns The primary (first) token entry — convenient for server startup
   *          to inject into HTML and stamp on followers.
   */
  ensureInitialized(puppetName: string): Promise<ConsoleTokenEntry>;
  ensureInitialized(puppetName: string, options: { readonly onlyIfBothAbsent: true }): Promise<ConsoleTokenEntry | undefined>;
  async ensureInitialized(
    puppetName: string, options?: { readonly onlyIfBothAbsent: true },
  ): Promise<ConsoleTokenEntry | undefined> {
    if (!options) return this.withTokenFileLock(() => this.initializeTokenFile(puppetName));
    // Trusted stdio startup may provision a basic-tier file. Existing or
    // inaccessible state belongs to the console's distinct recovery flow.
    if (!await this.bothFilesAbsent()) return undefined;
    return this.withTokenFileLock(async () => {
      if (!await this.bothFilesAbsent()) return undefined;
      const entry = await this.createTokenFile(puppetName, false, false);
      logger.info('[ConsoleToken] Initialized basic-tier approvals during local stdio startup');
      return entry;
    });
  }

  private async bothFilesAbsent(): Promise<boolean> {
    const absent = await Promise.all([
      this.fileIsAbsent(this.filePath), this.fileIsAbsent(this.dialogApprovalStatePath()),
    ]);
    return absent.every(Boolean);
  }

  private async initializeTokenFile(puppetName: string): Promise<ConsoleTokenEntry> {
    const readResult = await this.readWithStatus();
    if (readResult.status === 'ok') {
      const file = readResult.data;
      if (this.requiresRecovery(file) && file.enrollmentState !== 'recovering') {
        file.enrollmentState = 'recovering';
        await this.commitTokenFile(file);
      } else {
        this.publishTokenFile(file);
      }
      this.tokenFileNeedsRecovery = false;
      logger.debug('[ConsoleToken] Loaded existing token file', {
        path: this.filePath,
        count: readResult.data.tokens.length,
      });
      return readResult.data.tokens[0];
    }

    if (readResult.status === 'unreadable') this.rejectTokenFile(readResult.reason);
    const approvalStateKnown = this.data?.approvalStateInitialized === true ||
      !await this.fileIsAbsent(this.dialogApprovalStatePath());
    const recovering = readResult.status === 'corrupt' || this.data !== null ||
      this.tokenFileNeedsRecovery || approvalStateKnown;
    if (recovering) this.clearCachedCredentials();
    if (readResult.status === 'corrupt') {
      await this.preserveDamagedTokenFile(readResult.bytes, readResult.reason);
    }

    return this.createTokenFile(puppetName, recovering, approvalStateKnown);
  }

  private requiresRecovery(file: ConsoleTokenFile): boolean {
    return file.enrollmentState === 'recovering' ||
      (!file.totp.enrolled && (this.tokenFileNeedsRecovery ||
        (this.data?.enrollmentState === 'recovering' && this.data.tokens[0].id !== file.tokens[0].id)));
  }

  private async preserveDamagedTokenFile(bytes: Buffer, reason: string): Promise<void> {
    const evidencePath = `${this.filePath}.corrupt-${randomUUID()}`;
    await writeFile(evidencePath, bytes, { flag: 'wx', mode: TOKEN_FILE_MODE });
    logger.warn('[ConsoleToken] Preserved damaged token file before console recovery', { evidencePath, reason });
  }

  private async createTokenFile(
    puppetName: string, recovering: boolean, approvalStateKnown: boolean,
  ): Promise<ConsoleTokenEntry> {
    const now = new Date().toISOString();
    const initial: ConsoleTokenEntry = {
      id: randomUUID(),
      name: defaultTokenName(puppetName),
      kind: 'console',
      token: generateTokenValue(),
      scopes: ['admin'],
      elementBoundaries: null,
      tenant: null,
      platform: 'local',
      labels: {},
      createdAt: now,
      lastUsedAt: null,
      createdVia: 'initial-setup',
    };

    const file: ConsoleTokenFile = {
      version: TOKEN_FILE_VERSION,
      tokens: [initial],
      totp: { enrolled: false, secret: null, backupCodes: [], enrolledAt: null },
      ...(recovering ? { enrollmentState: 'recovering' } : {}),
      ...(approvalStateKnown ? { approvalStateInitialized: true } : {}),
    };

    await this.commitTokenFile(file);
    this.tokenFileNeedsRecovery = false;
    logger.info('[ConsoleToken] Created new token file', {
      path: this.filePath,
      id: initial.id,
      name: initial.name,
    });
    return initial;
  }

  /**
   * Verify a presented Bearer token against the stored entries.
   * Uses timing-safe comparison to prevent side-channel attacks.
   *
   * Updates `lastUsedAt` on the matched entry (in memory only; disk write
   * is debounced to avoid disk thrash on every request — Phase 2 feature).
   *
   * @returns The matching entry, or null if no match.
   */
  verify(presented: string): ConsoleTokenEntry | null {
    if (!this.data || !presented) return null;

    // DMCP-SEC-004: Normalize the presented token to NFC and validate the
    // strict hex format before any comparison. This blocks Unicode abuse
    // (homographs, zero-width, bidi overrides) from reaching timingSafeEqual.
    // Defense-in-depth — the middleware already sanitizes, but verify() is a
    // public API that any future caller could invoke directly.
    const normalized = UnicodeValidator.normalize(presented).normalizedContent;
    if (!TOKEN_FORMAT.test(normalized)) return null;

    // Only the presented side is allocated per-request; stored buffers are
    // pre-converted in the tokenBuffers cache so the hot loop is allocation-free.
    const presentedBuf = Buffer.from(normalized, 'utf8');

    for (const entry of this.data.tokens) {
      const storedBuf = this.tokenBuffers.get(entry.id);
      if (!storedBuf || storedBuf.length !== presentedBuf.length) continue;
      if (timingSafeEqual(presentedBuf, storedBuf)) {
        entry.lastUsedAt = new Date().toISOString();
        return entry;
      }
    }

    // Check grace buffer — recently-rotated tokens that haven't expired yet.
    // Returns the primary entry on match so the caller gets the same admin
    // shape; the grace window just extends the authentication period.
    this.sweepExpiredGraceEntries();
    for (const grace of this.graceEntries) {
      if (grace.buf.length === presentedBuf.length && timingSafeEqual(presentedBuf, grace.buf)) {
        // Touch the primary entry — the request is still "using" this token slot.
        if (this.data.tokens.length > 0) {
          this.data.tokens[0].lastUsedAt = new Date().toISOString();
        }
        return this.data.tokens[0] ?? null;
      }
    }

    return null;
  }

  /**
   * Get the primary token value for injection into HTML or forwarder config.
   * Returns the first entry's token string, or null if uninitialized.
   */
  getPrimaryTokenValue(): string | null {
    if (!this.data || this.data.tokens.length === 0) return null;
    return this.data.tokens[0].token;
  }

  /**
   * Return all tokens with the secret value masked — safe to serialize for
   * the Security tab UI or `GET /api/console/token/info` responses.
   */
  listMasked(): MaskedTokenEntry[] {
    if (!this.data) return [];
    return this.data.tokens.map(({ token, ...rest }) => ({
      ...rest,
      tokenPreview: maskToken(token),
    }));
  }

  /**
   * Get the path to the token file on disk.
   */
  getFilePath(): string {
    return this.filePath;
  }

  // --------------------------------------------------------------------
  // TOTP — Phase 2 (#1794)
  // --------------------------------------------------------------------

  /**
   * Returns a safe-to-serialize view of TOTP enrollment state. Never leaks
   * the secret or any backup code material.
   */
  getTotpStatus(): TotpStatus {
    this.assertTokenFileNotRecovering();
    if (this.data?.enrollmentState === 'recovering') {
      return { enrollmentState: 'recovering', enrolled: null, enrolledAt: null, backupCodesRemaining: 0 };
    }
    const totp = this.data?.totp;
    if (!totp?.enrolled) {
      return { enrolled: false, enrolledAt: null, backupCodesRemaining: 0 };
    }
    return {
      enrolled: true,
      enrolledAt: totp.enrolledAt ?? null,
      backupCodesRemaining: totp.backupCodes.length,
    };
  }

  /** Convenience: true if the user has a confirmed TOTP secret. */
  isTotpEnrolled(): boolean {
    this.assertTokenFileNotRecovering();
    return Boolean(this.data?.totp?.enrolled && this.data.totp.secret);
  }

  /** Read enrollment from storage, independently of the lifetime of any web server. */
  async lookupApprovalEnrollment(): Promise<ApprovalEnrollment> {
    if (this.tokenFileNeedsRecovery) return 'unknown';
    const snapshot = await this.readWithStatus();
    if (snapshot.status !== 'ok' || this.requiresRecovery(snapshot.data)) return 'unknown';
    return snapshot.data.totp.enrolled ? 'enrolled' : 'unenrolled';
  }

  /**
   * Collect proof directly in a server-owned dialog, then recheck the current
   * enrollment and spend the request under the token writer lock.
   */
  async confirmApprovalFromDialog(request: DialogApprovalRequest, dialog: ApprovalDialog): Promise<DialogApprovalResult> {
    const pending = Object.freeze({ ...request });
    const remainingMs = pending.expiresAt - Date.now();
    if (!isTimestamp(pending.expiresAt) || remainingMs <= 0 || remainingMs > DIALOG_APPROVAL_TTL_MS) return 'expired';
    const enrollment = await this.lookupApprovalEnrollment();
    if (enrollment === 'unknown') return 'unavailable';
    try {
      const decision = await dialog(pending, enrollment);
      if (decision.confirmed !== true) return 'refused';
      return await this.withTokenFileLock(() => this.spendDialogApproval(pending, enrollment, decision.code));
    } catch {
      // Neither proof values nor file/parser errors belong in a response or log.
      logger.warn('[ConsoleToken] Dialog approval proof or state unavailable');
      return 'unavailable';
    }
  }

  private async spendDialogApproval(
    request: DialogApprovalRequest, enrollment: 'enrolled' | 'unenrolled', code?: string,
  ): Promise<DialogApprovalResult> {
    const snapshot = await this.readWithStatus();
    if (snapshot.status !== 'ok' || this.tokenFileNeedsRecovery) return 'unavailable';
    const file = snapshot.data;
    if (this.requiresRecovery(file)) return 'unavailable';
    if (file.totp.enrolled !== (enrollment === 'enrolled')) return 'unavailable';
    const state = await this.readDialogApprovalState(file);
    const now = Date.now();
    if (request.expiresAt <= now) return 'expired';
    const key = createHash('sha256').update(JSON.stringify([request.sessionId, request.requestId])).digest('hex');
    state.spent = Object.fromEntries(Object.entries(state.spent).filter(([, expiry]) => expiry > now));
    if (Object.hasOwn(state.spent, key)) return 'spent';
    const attempts = acquireSlidingWindow(state.attempts, APPROVAL_ATTEMPT_LIMIT, APPROVAL_WINDOW_MS, now);
    if (!attempts) return 'rate_limited';
    state.attempts = attempts;

    const proof = file.totp.enrolled && code !== undefined ? this.verifyTotpInFile(file, code) : { ok: false } as const;
    const approved = proof.ok || (!file.totp.enrolled && code === undefined);
    if (approved) state.spent[key] = request.expiresAt;
    // Persist the spend before consuming a backup code or allowing a decision.
    // Failure between writes may refuse a request without approving it.
    await writePrivateJson(this.dialogApprovalStatePath(), state);
    if (!file.approvalStateInitialized || (proof.ok && proof.method === 'backup')) {
      file.approvalStateInitialized = true;
      await this.commitTokenFile(file);
    }
    if (proof.ok) this.recordBackupConsumption(proof);
    return approved ? 'approved' : 'refused';
  }

  private dialogApprovalStatePath(): string {
    return `${this.filePath}.approval-state`;
  }

  private async readDialogApprovalState(file: ConsoleTokenFile): Promise<DialogApprovalState> {
    const statePath = this.dialogApprovalStatePath();
    try {
      return parseDialogApprovalState(await readFile(statePath, 'utf8'));
    } catch (err) {
      if (!file.approvalStateInitialized && (err as NodeJS.ErrnoException).code === 'ENOENT' &&
          await this.fileIsAbsent(statePath)) return { attempts: [], spent: {} };
      throw new Error('Dialog approval state is unavailable');
    }
  }

  /**
   * Begin a TOTP enrollment. Generates a fresh secret, holds it in the
   * in-memory pending map, and returns the data the UI needs to render a
   * QR code and manual-entry fallback. Nothing is persisted until
   * `confirmTotpEnrollment` succeeds.
   *
   * Callers may call this multiple times; each call produces a new pendingId
   * and secret. Old pending entries expire after TOTP_PENDING_TTL_MS.
   *
   * @throws Error if TOTP is already enrolled — callers must disable first.
   */
  beginTotpEnrollment(label?: string): TotpEnrollmentBegin {
    if (this.isTotpEnrolled()) {
      throw new TotpError(
        'TOTP is already enrolled — disable existing enrollment before enrolling again',
        'ALREADY_ENROLLED',
      );
    }
    this.sweepExpiredEnrollments();
    // Reject if we're already at the per-process cap on concurrent pendings.
    // Sweep ran above, so any slot still held is a live, unexpired enrollment
    // belonging to somebody else — evicting it could silently kill their flow.
    if (this.pendingEnrollments.size >= MAX_PENDING_ENROLLMENTS) {
      throw new TotpError(
        `Too many pending enrollments (max ${MAX_PENDING_ENROLLMENTS}); wait for existing pendings to expire or be confirmed`,
        'TOO_MANY_PENDING',
      );
    }

    // Derive a display label from the primary token name if the caller
    // didn't provide one. Authenticator apps show "<Issuer>:<label>", so
    // including the token name gives multi-device users a way to tell
    // enrollments apart.
    const displayLabel = label
      ?? this.data?.tokens[0]?.name
      ?? 'console';

    const secret = new Secret({ size: TOTP_SECRET_SIZE_BYTES });
    const pendingId = randomUUID();
    const expiresAt = Date.now() + TOTP_PENDING_TTL_MS;
    this.pendingEnrollments.set(pendingId, {
      secret: secret.base32,
      label: displayLabel,
      expiresAt,
      tokenId: this.data?.tokens[0].id,
    });

    logger.debug('[ConsoleToken] TOTP enrollment begun', { pendingId, label: displayLabel });

    return {
      pendingId,
      secret: secret.base32,
      otpauthUri: buildTotpUri(secret, displayLabel),
      expiresAt,
    };
  }

  /**
   * Confirm a pending TOTP enrollment. Verifies the code against the pending
   * secret; on success, generates 10 plaintext backup codes, hashes them for
   * storage, and persists the enrollment. Returns the plaintext backup codes
   * exactly once — the caller is responsible for showing them to the user
   * and then discarding them.
   *
   * Wrong codes do NOT consume or invalidate the pending enrollment — the
   * user can retry until it expires. This matches user expectations for
   * "oops, typed the wrong code" and limits the damage from a fat-fingered
   * first attempt.
   *
   * @throws Error if pendingId is unknown, expired, or code invalid.
   */
  confirmTotpEnrollment(pendingId: string, code: string): Promise<TotpEnrollmentConfirm> {
    return this.withCurrentTokenFile(file => this.confirmTotpEnrollmentInFile(file, pendingId, code));
  }

  private async confirmTotpEnrollmentInFile(
    file: ConsoleTokenFile,
    pendingId: string,
    code: string,
  ): Promise<TotpEnrollmentConfirm> {
    this.sweepExpiredEnrollments();
    const pending = this.pendingEnrollments.get(pendingId);
    if (!pending || (this.requiresRecovery(file) && pending.tokenId !== file.tokens[0].id)) {
      throw new TotpError('Pending enrollment not found or expired', 'PENDING_NOT_FOUND');
    }

    if (file.totp.enrolled) {
      throw new TotpError('TOTP is already enrolled — disable existing enrollment before enrolling again', 'ALREADY_ENROLLED');
    }

    // Verify the presented code against the pending secret. `validate` returns
    // the time-step delta (a number, possibly 0) on match, or null on mismatch.
    const totp = new TOTP({
      issuer: TOTP_ISSUER,
      label: pending.label,
      algorithm: TOTP_ALGORITHM,
      digits: TOTP_DIGITS,
      period: TOTP_PERIOD_SECONDS,
      secret: Secret.fromBase32(pending.secret),
    });
    const sanitized = code.replaceAll(/\s/g, '');
    const delta = totp.validate({ token: sanitized, window: TOTP_VALIDATE_WINDOW });
    if (delta === null) {
      SecurityMonitor.logSecurityEvent({
        type: 'TOTP_VERIFICATION_FAILED',
        severity: 'MEDIUM',
        source: 'ConsoleTokenStore.confirmTotpEnrollment',
        details: 'Pending TOTP enrollment failed code verification',
      });
      throw new TotpError(INVALID_TOTP_MESSAGE, 'INVALID_TOTP_CODE');
    }

    // Code is valid — commit enrollment.
    const plaintextCodes = generateBackupCodes();
    const hashedCodes = plaintextCodes.map(hashBackupCode);
    const enrolledAt = new Date().toISOString();

    file.totp = {
      enrolled: true,
      secret: pending.secret,
      backupCodes: hashedCodes,
      enrolledAt,
    };
    delete file.enrollmentState;
    await this.commitTokenFile(file);
    this.pendingEnrollments.delete(pendingId);

    logger.info('[ConsoleToken] TOTP enrollment confirmed', {
      enrolledAt,
      backupCodes: hashedCodes.length,
    });
    SecurityMonitor.logSecurityEvent({
      type: 'TOTP_ENROLLED',
      severity: 'MEDIUM',
      source: 'ConsoleTokenStore.confirmTotpEnrollment',
      details: 'Console TOTP second factor enrolled',
      additionalData: { enrolledAt, backupCodes: hashedCodes.length },
    });

    return { backupCodes: plaintextCodes, enrolledAt };
  }

  /**
   * Verify a user-presented code. Accepts either a live TOTP code or a
   * single-use backup code. On successful backup-code match, the consumed
   * code's hash is removed from storage and the file is re-written.
   *
   * Returns a discriminated result so the caller can distinguish "consumed
   * a backup code" (which the UI should surface with a warning about
   * remaining count) from "valid TOTP code" (normal case). Returns
   * `{ ok: false }` when the proof does not match. Unavailable storage
   * rejects the operation.
   */
  /** Load existing owner enrollment for an offline privileged command; never provisions or repairs it. */
  async loadEnrolledOwner(): Promise<void> {
    await this.withTokenFileLock(async () => {
      const state = await this.readWithStatus();
      if (state.status !== 'ok' || !state.data.totp.enrolled || this.requiresRecovery(state.data)) {
        throw new TotpError('Existing owner enrollment is required', 'STORE_NOT_INITIALIZED');
      }
      this.publishTokenFile(state.data);
    });
  }

  async verifyTotp(code: string): Promise<TotpVerification> {
    this.assertTokenFileNotRecovering();
    if (!this.data) return { ok: false };
    return this.withCurrentTokenFile(async file => {
      const result = this.verifyTotpInFile(file, code);
      if (result.ok && result.method === 'backup') {
        await this.commitTokenFile(file);
        this.recordBackupConsumption(result);
      } else {
        this.publishTokenFile(file);
      }
      return result;
    });
  }

  private verifyTotpInFile(file: ConsoleTokenFile, code: string): TotpVerification {
    if (!file.totp.enrolled || !file.totp.secret) return { ok: false };
    const sanitized = code.replaceAll(/\s/g, '');
    if (!sanitized) return { ok: false };

    // Try live TOTP first — fast path, no disk write.
    const totp = new TOTP({
      issuer: TOTP_ISSUER,
      label: file.tokens[0]?.name ?? 'console',
      algorithm: TOTP_ALGORITHM,
      digits: TOTP_DIGITS,
      period: TOTP_PERIOD_SECONDS,
      secret: Secret.fromBase32(file.totp.secret),
    });
    if (totp.validate({ token: sanitized, window: TOTP_VALIDATE_WINDOW }) !== null) {
      return { ok: true, method: 'totp', backupCodesRemaining: file.totp.backupCodes.length };
    }

    // Fall back to backup code — normalize, hash, constant-time search.
    const normalizedInput = normalizeBackupCode(sanitized);
    const inputHash = hashBackupCode(normalizedInput);
    const inputHashBuf = Buffer.from(inputHash, 'hex');
    let matchIndex = -1;
    for (let i = 0; i < file.totp.backupCodes.length; i++) {
      const storedBuf = Buffer.from(file.totp.backupCodes[i], 'hex');
      if (storedBuf.length === inputHashBuf.length && timingSafeEqual(inputHashBuf, storedBuf)) {
        matchIndex = i;
        break;
      }
    }
    if (matchIndex === -1) {
      // Both TOTP and backup code paths exhausted without a match. Emit a
      // single audit event so the security monitor can alert on aggregate
      // failure rates (SecurityMonitor dedups the same type+source within
      // a 60s window, so rapid-fire attacks are collapsed into one entry).
      SecurityMonitor.logSecurityEvent({
        type: 'TOTP_VERIFICATION_FAILED',
        severity: 'MEDIUM',
        source: 'ConsoleTokenStore.verifyTotp',
        details: 'Presented TOTP code matched neither the live secret nor any backup code',
      });
      return { ok: false };
    }

    // The caller commits this removal together with any other token change.
    file.totp.backupCodes.splice(matchIndex, 1);
    return { ok: true, method: 'backup', backupCodesRemaining: file.totp.backupCodes.length };
  }

  private recordBackupConsumption(result: Extract<TotpVerification, { ok: true }>): void {
    if (result.method !== 'backup') return;
    logger.info('[ConsoleToken] Backup code consumed', { remaining: result.backupCodesRemaining });
    SecurityMonitor.logSecurityEvent({
      type: 'TOTP_BACKUP_CODE_CONSUMED',
      severity: 'MEDIUM',
      source: 'ConsoleTokenStore.verifyTotp',
      details: 'TOTP backup code consumed for console authentication',
      additionalData: { remaining: result.backupCodesRemaining },
    });
  }

  /**
   * Disable TOTP. Requires a valid code (TOTP or backup) as confirmation so
   * an attacker who momentarily has access to a live session can't silently
   * strip the second factor.
   *
   * @throws Error if not enrolled or code invalid.
   */
  disableTotp(code: string): Promise<void> {
    return this.withCurrentTokenFile(file => this.disableTotpInFile(file, code));
  }

  private async disableTotpInFile(file: ConsoleTokenFile, code: string): Promise<void> {
    if (!file.totp.enrolled || !file.totp.secret) {
      throw new TotpError('TOTP is not currently enrolled', 'NOT_ENROLLED');
    }
    const result = this.verifyTotpInFile(file, code);
    if (!result.ok) {
      throw new TotpError(INVALID_TOTP_MESSAGE, 'INVALID_TOTP_CODE');
    }
    file.totp = {
      enrolled: false,
      secret: null,
      backupCodes: [],
      enrolledAt: null,
    };
    await this.commitTokenFile(file);
    this.recordBackupConsumption(result);
    logger.info('[ConsoleToken] TOTP disabled');
    SecurityMonitor.logSecurityEvent({
      type: 'TOTP_DISABLED',
      severity: 'HIGH',
      source: 'ConsoleTokenStore.disableTotp',
      details: 'Console TOTP second factor disabled — single-factor auth restored',
    });
  }

  /** Remove any pending enrollments whose TTL has passed. */
  private sweepExpiredEnrollments(): void {
    const now = Date.now();
    for (const [id, pending] of this.pendingEnrollments) {
      if (pending.expiresAt <= now) {
        this.pendingEnrollments.delete(id);
      }
    }
  }

  // --------------------------------------------------------------------
  // end TOTP
  // --------------------------------------------------------------------

  // --------------------------------------------------------------------
  // Token rotation — #1795
  // --------------------------------------------------------------------

  /**
   * Rotate the primary console token. Requires TOTP confirmation (Pattern B).
   *
   * Flow:
   * 1. Verify the confirmation code via `verifyTotp()` (live TOTP or backup code).
   * 2. Stash the old token value in the in-memory grace buffer so in-flight
   *    requests from the rotating tab (and any other local process that read
   *    the file before the rotation) still authenticate for ROTATION_GRACE_MS.
   * 3. Generate a new 32-byte token, mutate the primary entry in place, write
   *    the file atomically, and rebuild the buffer cache.
   * 4. Return the new token inline so the caller can update `DollhouseAuth.token`
   *    without a page reload.
   *
   * Pattern A (OS dialog fallback for users without TOTP) is deferred — the
   * caller should gate the UI so the rotate action is only available when
   * TOTP is enrolled.
   *
   * @throws TotpError STORE_NOT_INITIALIZED — store never loaded
   * @throws TotpError TOTP_REQUIRED — TOTP not enrolled, rotation requires second-factor confirmation
   * @throws TotpError INVALID_TOTP_CODE — wrong code
   */
  rotatePrimary(confirmationCode: string): Promise<RotationResult> {
    return this.withCurrentTokenFile(file => this.rotatePrimaryInFile(file, confirmationCode));
  }

  private async rotatePrimaryInFile(file: ConsoleTokenFile, confirmationCode: string): Promise<RotationResult> {
    if (!file.totp.enrolled || !file.totp.secret) {
      throw new TotpError(
        'Token rotation requires TOTP enrollment — enroll a second factor before rotating',
        'TOTP_REQUIRED',
      );
    }
    const verification = this.verifyTotpInFile(file, confirmationCode);
    if (!verification.ok) {
      throw new TotpError(INVALID_TOTP_MESSAGE, 'INVALID_TOTP_CODE');
    }

    const primary = file.tokens[0];
    const previousToken = Buffer.from(primary.token, 'utf8');
    const rotatedAt = new Date().toISOString();
    primary.token = generateTokenValue();
    primary.createdAt = rotatedAt;
    primary.lastUsedAt = null;
    primary.createdVia = 'rotation';

    await this.commitTokenFile(file);
    this.recordBackupConsumption(verification);
    const graceDeadline = Date.now() + ROTATION_GRACE_MS;
    this.sweepExpiredGraceEntries();
    this.graceEntries.push({ buf: previousToken, expiresAt: graceDeadline });

    logger.info('[ConsoleToken] Primary token rotated', {
      id: primary.id,
      rotatedAt,
      graceMs: ROTATION_GRACE_MS,
    });
    SecurityMonitor.logSecurityEvent({
      type: 'CONSOLE_TOKEN_ROTATED',
      severity: 'HIGH',
      source: 'ConsoleTokenStore.rotatePrimary',
      details: 'Console primary token rotated via TOTP confirmation',
      additionalData: {
        tokenId: primary.id,
        rotatedAt,
        graceMs: ROTATION_GRACE_MS,
        confirmationMethod: verification.method,
      },
    });

    return {
      token: primary.token,
      rotatedAt,
      graceUntil: graceDeadline,
    };
  }

  /** Remove expired grace entries so they stop matching in verify(). */
  private sweepExpiredGraceEntries(): void {
    const now = Date.now();
    let i = 0;
    while (i < this.graceEntries.length) {
      if (this.graceEntries[i].expiresAt <= now) {
        this.graceEntries.splice(i, 1);
      } else {
        i++;
      }
    }
  }

  // --------------------------------------------------------------------
  // end rotation
  // --------------------------------------------------------------------

  /**
   * Distinguish an absent file from invalid or unreadable state. Error messages
   * from JSON.parse can contain file contents, so keep rejection reasons fixed.
   */
  private async readWithStatus(): Promise<
    | { status: 'ok'; data: ConsoleTokenFile }
    | { status: 'missing' }
    | { status: 'corrupt'; reason: string; bytes: Buffer }
    | { status: 'unreadable'; reason: string }
  > {
    let bytes: Buffer;
    try {
      bytes = await readFile(this.filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && await this.fileIsAbsent(this.filePath)) {
        return { status: 'missing' };
      }
      return { status: 'unreadable', reason: 'file could not be read' };
    }
    try {
      const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      const validated = validateTokenFile(parsed);
      if (!validated) return { status: 'corrupt', reason: 'schema validation failed', bytes };
      return { status: 'ok', data: validated };
    } catch {
      return { status: 'corrupt', reason: 'invalid JSON', bytes };
    }
  }

  private async fileIsAbsent(filePath: string): Promise<boolean> {
    // readFile also reports ENOENT for a dangling symlink. Preserve it in place.
    try {
      await lstat(filePath);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  /**
   * Atomically write the token file with owner-only permissions.
   * Uses temp+rename to avoid partial writes on crash.
   *
   * On Windows, `chmod(0o600)` is effectively a no-op because the file
   * system uses ACLs instead of POSIX modes. We log a one-time warning so
   * users on Windows know the token file does not have OS-enforced access
   * control and can decide whether to use additional tooling (icacls, NTFS
   * permissions, or a different storage location).
   */
  private async write(file: ConsoleTokenFile): Promise<void> {
    await writePrivateJson(this.filePath, file);
    this.warnIfWindowsPermissions();
  }

  /** One-shot flag so the Windows permissions warning is logged at most once. */
  private windowsWarningLogged = false;

  private warnIfWindowsPermissions(): void {
    if (this.windowsWarningLogged) return;
    if (platform() !== 'win32') return;
    this.windowsWarningLogged = true;
    logger.warn(
      `[ConsoleToken] Token file at ${this.filePath} has no OS-enforced access control on Windows ` +
      `(chmod 0o600 is a no-op on this platform). Any process running as the same user can read the file. ` +
      `Consider using NTFS ACLs via 'icacls' for stronger isolation in multi-user environments.`,
    );
  }
}

/**
 * Read the raw token file from disk without constructing a store.
 * Intended for follower processes that need the primary token to attach
 * to their ingest POSTs. Returns null if the file does not exist or is invalid.
 *
 * @param filePath - Optional override for the token file location
 */
export async function readTokenFileRaw(filePath: string = DEFAULT_TOKEN_FILE): Promise<ConsoleTokenFile | null> {
  try {
    const content = await readFile(filePath, 'utf8');
    return validateTokenFile(JSON.parse(content));
  } catch {
    return null;
  }
}

/**
 * Get the primary token value from the token file on disk.
 * Convenience helper for followers and external consumers.
 */
export async function getPrimaryTokenFromFile(filePath: string = DEFAULT_TOKEN_FILE): Promise<string | null> {
  const file = await readTokenFileRaw(filePath);
  if (!file || file.tokens.length === 0) return null;
  return file.tokens[0].token;
}

/** Export the default file path so callers can reference it in logs/docs. */
export { DEFAULT_TOKEN_FILE };
