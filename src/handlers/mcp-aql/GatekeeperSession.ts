import { resolveOperationName } from './OperationRouter.js';
import { effectiveCliApprovalScopes, requireCliApprovalScope } from './CliApprovalScopes.js';
/**
 * Gatekeeper Session Management
 *
 * Manages per-connection session state for the Gatekeeper Policy Engine.
 * Each MCP client connection gets a separate session with isolated state.
 *
 * Session state defaults to IN-MEMORY only (crash = fresh session).
 * When an IConfirmationStore is provided (Issue #1945), mutating
 * operations write through to the backing store for persistence
 * across restarts. The in-memory Maps remain the hot path.
 *
 * - Each Claude Code / Claude Desktop / etc. = separate session
 * - No cross-session policy leakage
 * - Without a backing store, crash = fresh session (security-first default)
 */

import { createHash, randomUUID } from 'node:crypto';
import type { ConfirmationRecord, PermissionLevel, CliApprovalRecord, CliApprovalScope, CreateCliApprovalArgs } from './GatekeeperTypes.js';
import { normalizeMCPAQLElementType } from './types.js';
import { env } from '../../config/env.js';
import type { IConfirmationStore } from '../../state/IConfirmationStore.js';
import { logger } from '../../utils/logger.js';
import { canonicalJSON, redactToolInput, type AuditHmacResolver } from '../../security/toolRedaction.js';
import { contextEnvelope } from '../../security/contextEnvelope.js';

/**
 * Client information from MCP capabilities.
 * Identifies which MCP client is making requests.
 */
export interface ClientInfo {
  /** Client name (e.g., "claude-code", "claude-desktop") */
  name: string;
  /** Client version */
  version: string;
}

/**
 * Session state for a single MCP connection.
 * Tracks confirmations and activity for this session only.
 */
export interface GatekeeperSessionState {
  /** Unique session identifier */
  sessionId: string;
  /** Client information from MCP capabilities */
  clientInfo?: ClientInfo;
  /** When the session was created */
  createdAt: string;
  /** Last activity timestamp */
  lastActivity: string;
  /** Map of operation -> confirmation record */
  confirmations: Map<string, ConfirmationRecord>;
  /** Map of requestId -> CLI approval record (Issue #625 Phase 3) */
  cliApprovals: Map<string, CliApprovalRecord>;
  /** Map of toolName -> session-scoped CLI approval (Issue #625 Phase 3) */
  cliSessionApprovals: Map<string, CliApprovalRecord>;
  /** Whether permission_prompt has been called at least once this session (Issue #625 Phase 4) */
  permissionPromptActive: boolean;
}

/**
 * Gatekeeper Session Manager.
 * Manages per-connection session state with isolated confirmation tracking.
 *
 * DESIGN NOTES:
 * - Session ID is generated on MCP connection initialization
 * - Tied to the specific transport/connection
 * - NOT shared via filesystem (in-memory per server instance)
 * - Each `claude` CLI invocation spawns separate MCP server process = separate session
 *
 * PROCESS ISOLATION:
 * Each Claude Code session = separate node process (verified)
 * MCP stdio transport = child process per client. No sharing possible.
 *
 * HTTP/HTTPS TRANSPORT CONSIDERATIONS (for future implementers):
 * If implementing HTTP/HTTPS transport instead of stdio:
 * - Session state must be tied to authenticated client identity (API key, token)
 * - Multiple LLM clients could connect to a shared server (unlike stdio's 1:1)
 * - Consider signed session tokens (JWT) for stateless deployments
 * - Implement session expiration and renewal mechanisms
 * - For load-balanced deployments, use Redis or similar for shared session state
 */
/** Default maximum number of CLI approval records before LRU eviction */
const DEFAULT_MAX_CLI_APPROVALS = env.DOLLHOUSE_CLI_APPROVAL_MAX;

/** Default TTL for CLI approval records (5 minutes) */
const DEFAULT_APPROVAL_TTL_MS = env.DOLLHOUSE_CLI_APPROVAL_TTL_MS;

/** Minimum TTL for CLI approval records (1 second) */
const MIN_APPROVAL_TTL_MS = 1_000;

/** Maximum TTL for CLI approval records (24 hours) */
const MAX_APPROVAL_TTL_MS = 86_400_000;

/** Throttle interval for expiry sweeps (10 seconds) */
const EXPIRY_SWEEP_INTERVAL_MS = 10_000;

/** Retain terminal approval records briefly so idempotent retries can observe them. */
const TERMINAL_APPROVAL_RETENTION_MS = 86_400_000;

interface CliMatchOptions {
  readonly allowToolSession?: boolean;
  readonly allowInputSession?: boolean;
  readonly consume?: boolean;
  readonly policySource?: string;
}

export class GatekeeperSession {
  private readonly deciding = new Set<string>();
  private readonly state: GatekeeperSessionState;
  // Keep review input separate from records shared with the store and MCP.
  private readonly localCliInputs = new WeakMap<CliApprovalRecord, Record<string, unknown>>();
  private readonly maxConfirmations: number;
  private readonly maxCliApprovals: number;
  private readonly confirmationStore?: IConfirmationStore;
  private readonly auditHmacResolver?: AuditHmacResolver;
  private lastExpirySweep = 0;

  constructor(
    clientInfo?: ClientInfo,
    maxConfirmations: number = 100,
    maxCliApprovals: number = DEFAULT_MAX_CLI_APPROVALS,
    confirmationStore?: IConfirmationStore,
    /** Issue #1947: Use caller-provided sessionId instead of generating a random one. */
    sessionId?: string,
    auditHmacResolver?: AuditHmacResolver,
    private readonly onApprovalCreated?: ApprovalCreatedHook,
  ) {
    this.maxConfirmations = maxConfirmations;
    this.maxCliApprovals = maxCliApprovals;
    this.confirmationStore = confirmationStore;
    this.auditHmacResolver = auditHmacResolver;
    this.state = {
      sessionId: sessionId ?? randomUUID(),
      clientInfo,
      createdAt: new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      confirmations: new Map(),
      cliApprovals: new Map(),
      cliSessionApprovals: new Map(),
      permissionPromptActive: false,
    };
  }

  /**
   * Issue #1947: Restore persisted state from the backing store.
   * Populates in-memory Maps from disk so confirmations survive restarts.
   * Must be called after construction if persistence is desired.
   */
  async initialize(): Promise<void> {
    if (!this.confirmationStore) return;

    try {
      await this.confirmationStore.initialize();

      // Restore confirmations
      for (const record of this.confirmationStore.getAllConfirmations()) {
        // One-shot actions are process-local. Never revive legacy, unbound grants.
        // Do not promote a legacy alias-specific grant to all spellings.
        if (record.permissionLevel !== 'CONFIRM_SESSION' || resolveOperationName(record.operation) !== record.operation) {
          continue;
        }
        const key = record.elementType
          ? `${record.operation}:${record.elementType}`
          : record.operation;
        this.state.confirmations.set(key, record);
      }

      // Restore CLI approvals
      for (const record of this.confirmationStore.getAllCliApprovals()) {
        this.state.cliApprovals.set(record.requestId, record);
      }

      // Restore session-scoped CLI approvals (tool_session promoted approvals)
      for (const record of this.confirmationStore.getAllCliSessionApprovals()) {
        this.state.cliSessionApprovals.set(record.toolName, record);
      }

      // Restore permission prompt state
      if (this.confirmationStore.getPermissionPromptActive()) {
        this.state.permissionPromptActive = true;
      }

      const totalRestored = this.state.confirmations.size +
        this.state.cliApprovals.size +
        this.state.cliSessionApprovals.size;
      if (totalRestored > 0) {
        logger.info(
          `[GatekeeperSession] Restored ${totalRestored} record(s) for session '${this.state.sessionId}'`
        );
      }
    } catch (error) {
      logger.warn('[GatekeeperSession] Failed to restore persisted state, starting fresh', { error });
    }
  }

  /**
   * Get the unique session identifier.
   */
  get sessionId(): string {
    return this.state.sessionId;
  }

  /**
   * Get the client information.
   */
  get clientInfo(): ClientInfo | undefined {
    return this.state.clientInfo;
  }

  /**
   * Get the session creation timestamp.
   */
  get createdAt(): string {
    return this.state.createdAt;
  }

  /**
   * Get the last activity timestamp.
   */
  get lastActivity(): string {
    return this.state.lastActivity;
  }

  /**
   * Whether permission_prompt has been invoked at least once this session.
   * Used for fail-safe detection (Issue #625 Phase 4).
   */
  get isPermissionPromptActive(): boolean {
    return this.state.permissionPromptActive;
  }

  /**
   * Mark that permission_prompt has been invoked.
   * Called on first invocation to track that the CLI client supports it.
   */
  markPermissionPromptActive(): void {
    this.state.permissionPromptActive = true;

    if (this.confirmationStore) {
      this.confirmationStore.savePermissionPromptActive(true);
      this.persistToStore();
    }
  }

  /**
   * Update the last activity timestamp.
   */
  touch(): void {
    this.state.lastActivity = new Date().toISOString();
  }

  /**
   * Record a confirmation for an operation.
   * Confirmations are scoped to this session only.
   *
   * @param operation - The operation being confirmed
   * @param permissionLevel - The permission level being confirmed
   * @param elementType - Optional element type scope
   */
  recordConfirmation(
    operation: string,
    permissionLevel: PermissionLevel.CONFIRM_SESSION | PermissionLevel.CONFIRM_SINGLE_USE,
    elementType?: string,
    params?: Record<string, unknown>,
  ): void {
    this.touch();

    operation = resolveOperationName(operation);
    // Enforce max confirmations (LRU eviction)
    if (this.state.confirmations.size >= this.maxConfirmations) {
      // Remove oldest confirmation
      const oldestKey = this.state.confirmations.keys().next().value;
      if (oldestKey) {
        this.state.confirmations.delete(oldestKey);
      }
    }

    const key = permissionLevel === 'CONFIRM_SINGLE_USE'
      ? actionKey(operation, elementType, params)
      : this.getConfirmationKey(operation, elementType);
    const record: ConfirmationRecord = {
      operation,
      confirmedAt: new Date().toISOString(),
      permissionLevel,
      useCount: 0,
      elementType,
    };
    this.state.confirmations.set(key, record);

    if (this.confirmationStore && permissionLevel === 'CONFIRM_SESSION') {
      this.confirmationStore.saveConfirmation(key, record);
      this.persistToStore();
    }
  }

  /** Match one exact action first. Broader grants cannot weaken a current single-use policy. */
  checkConfirmation(
    operation: string, elementType?: string,
    options: { params?: Record<string, unknown>; inspect?: boolean; level?: PermissionLevel } = {},
  ): ConfirmationRecord | undefined {
    operation = resolveOperationName(operation);
    if (!this.state.confirmations.size) {
      return undefined;
    }
    const hasOneShot = this.getActiveConfirmations().some(record => record.permissionLevel === 'CONFIRM_SINGLE_USE' &&
      record.operation === operation && record.elementType === elementType);
    const key = hasOneShot ? actionKey(operation, elementType, options.params) : undefined;
    let record = key ? this.state.confirmations.get(key) : undefined;
    if (!record && options.level !== 'CONFIRM_SINGLE_USE') {
      record = this.state.confirmations.get(this.getConfirmationKey(operation, elementType))
        ?? this.state.confirmations.get(operation);
    }
    if (record && !options.inspect) {
      this.touch();
      record.useCount++;
      if (key && record.permissionLevel === 'CONFIRM_SINGLE_USE') {
        this.state.confirmations.delete(key);
      }
    }
    return record;
  }

  peekConfirmation(operation: string, elementType?: string, params?: Record<string, unknown>): ConfirmationRecord | undefined {
    return this.checkConfirmation(operation, elementType, { params, inspect: true });
  }

  /**
   * Revoke a confirmation for an operation.
   *
   * @param operation - The operation to revoke
   * @param elementType - Optional element type scope
   * @returns true if a confirmation was revoked
   */
  revokeConfirmation(operation: string, elementType?: string): boolean {
    this.touch();
    operation = resolveOperationName(operation);
    const key = this.getConfirmationKey(operation, elementType);
    let deleted = this.state.confirmations.delete(key);
    for (const [id, record] of this.state.confirmations) {
      if (record.operation === operation && record.elementType === elementType) {
        this.state.confirmations.delete(id);
        deleted = true;
      }
    }

    if (deleted && this.confirmationStore) {
      this.confirmationStore.deleteConfirmation(key);
      this.persistToStore();
    }

    return deleted;
  }

  /**
   * Revoke all confirmations for this session.
   * Useful when security-sensitive changes occur.
   */
  revokeAllConfirmations(): void {
    this.touch();
    this.state.confirmations.clear();

    if (this.confirmationStore) {
      this.confirmationStore.clearAllConfirmations();
      this.persistToStore();
    }
  }

  /**
   * Get all active confirmations for this session.
   * Useful for debugging and audit logging.
   */
  getActiveConfirmations(): ConfirmationRecord[] {
    return Array.from(this.state.confirmations.values());
  }

  // ── CLI Approval Store (Issue #625 Phase 3) ────────────────────

  /**
   * Create a CLI approval request.
   * Returns a unique request ID (format: cli-<UUIDv4>).
   */
  async createCliApprovalRequest(args: CreateCliApprovalArgs, localReview = false): Promise<string> {
    // Also guard non-HTTP producers before eviction, storage or notification.
    const context = contextEnvelope.optional().safeParse(args.context);
    if (!context.success) throw new Error('Invalid approval context');
    const {
      toolName,
      toolInput,
      riskLevel,
      riskScore,
      irreversible,
      denyReason,
      policySource,
      ttlMs,
      allowedScopes,
    } = args;
    const reviewInput = localReview ? structuredClone(toolInput) : undefined;
    this.touch();
    this.expireStaleApprovals(true); // Force sweep on write path to ensure capacity
    await this.evictOldestCliApprovalIfAtCapacity();

    const requestId = `cli-${randomUUID()}`;
    if (!this.auditHmacResolver) {
      throw new Error(
        'GatekeeperSession.createCliApprovalRequest requires an AuditHmacResolver. ' +
        'Inject one via the constructor (root path: SecurityServiceRegistrar registers the resolver in the DI container).',
      );
    }
    let redacted: Awaited<ReturnType<typeof redactToolInput>>;
    try {
      redacted = await redactToolInput(toolName, reviewInput ?? toolInput, this.auditHmacResolver);
    } catch (cause) {
      // The resolver fails closed on missing/corrupt keys, DB unavailability,
      // or filesystem errors. Re-wrap so the operator sees an audit-prefixed
      // message instead of a raw Drizzle / fs error from deep in the stack.
      throw new Error(
        `[Audit] Failed to redact tool input for ${toolName} — approval cannot be recorded: ` +
        `${cause instanceof Error ? cause.message : String(cause)}`,
        { cause: cause instanceof Error ? cause : undefined },
      );
    }
    // Clamp ttlMs to valid bounds (1s-24h) if provided
    const clampedTtl = ttlMs == null
      ? DEFAULT_APPROVAL_TTL_MS
      : Math.max(MIN_APPROVAL_TTL_MS, Math.min(MAX_APPROVAL_TTL_MS, ttlMs));
    const record: CliApprovalRecord = {
      ...(context.data && { context: context.data }),
      ...(args.entry_point ? { entry_point: args.entry_point } : {}),
      requestId,
      toolName,
      toolInputDigest: redacted.digest,
      toolInputHash: redacted.hash,
      toolInputDetail: !localReview && env.DOLLHOUSE_AUDIT_RETAIN_RAW_INPUT ? redacted.detail : undefined,
      riskLevel,
      riskScore,
      irreversible,
      requestedAt: new Date().toISOString(),
      consumed: false,
      scope: 'single',
      allowedScopes,
      denyReason,
      policySource,
      ttlMs: clampedTtl,
    };
    if (reviewInput) this.localCliInputs.set(record, reviewInput);
    this.state.cliApprovals.set(requestId, record);

    await this.saveCliApprovalToStore(requestId, record, args.persistBeforeReturning);
    return requestId;
  }

  private saveCliApprovalToStore(
    requestId: string,
    record: CliApprovalRecord,
    persistBeforeReturning = false,
  ): Promise<void> | void {
    this.confirmationStore?.saveCliApproval(requestId, record);
    const saved = this.persistDecision().then(() => this.notifyApprovalCreated(record));
    if (persistBeforeReturning) return saved;
    void saved.catch(() => logger.warn('[GatekeeperSession] Failed to persist approval'));
  }

  private notifyApprovalCreated(record: CliApprovalRecord): void {
    const notify = this.onApprovalCreated;
    if (!notify) return;
    const { requestId, toolName, riskLevel, requestedAt } = record;
    const event = { sessionId: this.sessionId, requestId, toolName, riskLevel,
      expiresAt: Date.parse(requestedAt) + (record.ttlMs ?? DEFAULT_APPROVAL_TTL_MS) };
    // Keep even synchronous work and throws outside the evaluation path.
    setImmediate(() => {
      void Promise.resolve().then(() => notify(event))
        .catch(() => logger.warn('[GatekeeperSession] Approval notification unavailable'));
    });
  }

  private async evictOldestCliApprovalIfAtCapacity(): Promise<void> {
    if (this.state.cliApprovals.size < this.maxCliApprovals) return;
    const oldestKey = this.state.cliApprovals.keys().next().value;
    if (!oldestKey) return;

    if (this.deciding.has(oldestKey)) {
      throw new Error('Approval capacity temporarily unavailable');
    }
    const oldestRecord = this.state.cliApprovals.get(oldestKey);
    this.state.cliApprovals.delete(oldestKey);
    if (!this.confirmationStore) return;

    this.confirmationStore.deleteCliApproval(oldestKey);
    try {
      await this.persistDecision();
    } catch (error) {
      if (oldestRecord) {
        this.state.cliApprovals.set(oldestKey, oldestRecord);
        this.confirmationStore.saveCliApproval(oldestKey, oldestRecord);
      }
      throw error;
    }
  }

  /**
   * Approve a pending CLI approval request.
   * Sets approvedAt, and promotes to session approvals if tool_session scope.
   * Awaits the store persist so a crash cannot lose the recorded decision
   * after the caller has been acknowledged.
   *
   * @returns The approved record, or undefined if not found
   */
  async approveCliRequest(
    requestId: string,
    scope: CliApprovalScope = 'single',
    approvedAt: string = new Date().toISOString(),
  ): Promise<CliApprovalRecord | undefined> {
    this.touch();
    this.expireStaleApprovals(true);
    const record = this.state.cliApprovals.get(requestId);
    if (!record || !isPendingCliApproval(record)) {
      return undefined;
    }
    const allowedScopes = requireCliApprovalScope(record, scope);
    return this.commitCliDecision(record, { ...record, allowedScopes, approvedAt, scope });
  }

  /** Reserve the request synchronously. Never expose a staged grant to lookups or housekeeping. */
  private async commitCliDecision(previous: CliApprovalRecord, next: CliApprovalRecord): Promise<CliApprovalRecord | undefined> {
    const { requestId, toolName } = previous;
    if (this.deciding.has(requestId) || this.state.cliApprovals.get(requestId) !== previous) {
      return undefined;
    }
    this.deciding.add(requestId);
    try {
      if (this.confirmationStore) {
        await this.confirmationStore.persist({ previous, next });
      }
      this.state.cliApprovals.set(requestId, next);
      if (next.scope === 'tool_session' && next.approvedAt) {
        this.state.cliSessionApprovals.set(toolName, next);
      }
      return next;
    } catch (error) {
      // A failure may follow publication. Quarantine until a fresh session
      // reads the durable state. Never re-save an uncertain grant.
      this.state.cliApprovals.delete(requestId);
      throw error;
    } finally {
      this.localCliInputs.delete(previous);
      this.deciding.delete(requestId);
    }
  }

  /**
   * Deny a pending CLI approval request.
   * Awaits the store persist so a crash cannot lose the recorded decision
   * after the caller has been acknowledged.
   *
   * @returns The denied record, or undefined if not found or already terminal
   */
  async denyCliRequest(
    requestId: string,
    deniedAt: string = new Date().toISOString(),
  ): Promise<CliApprovalRecord | undefined> {
    this.touch();
    this.expireStaleApprovals(true);
    const record = this.state.cliApprovals.get(requestId);
    if (!record || !isPendingCliApproval(record)) {
      return undefined;
    }

    return this.commitCliDecision(record, { ...record, deniedAt });
  }

  /**
   * Get a CLI approval request without changing its state.
   */
  getCliApproval(requestId: string): CliApprovalRecord | undefined {
    this.expireStaleApprovals(true);
    return this.state.cliApprovals.get(requestId);
  }

  /**
   * Get all retained CLI approval requests for this session.
   */
  getAllCliApprovals(): CliApprovalRecord[] {
    this.expireStaleApprovals(true);
    return Array.from(this.state.cliApprovals.values());
  }

  /** Synchronous callers may only inspect an explicitly tool-wide session grant. */
  checkCliApproval(toolName: string, _toolInput: Record<string, unknown>): CliApprovalRecord | undefined {
    const record = this.state.cliSessionApprovals.get(toolName);
    if (record?.scope === 'tool_session' && record.toolName === toolName && isUsableCliApproval(record)) {
      return record;
    }
    return undefined;
  }

  /**
   * Check if a CLI tool call has a valid approval for this exact input.
   *
   * Tool-session approvals remain tool-wide. Single-use and input-session
   * approvals compare the HMAC recorded at approval-request creation so
   * provider/path/body-scoped tools cannot reuse approval for a different
   * request.
   */
  async checkCliApprovalForInput(
    toolName: string,
    toolInput: Record<string, unknown>,
    options: CliMatchOptions = {},
  ): Promise<CliApprovalRecord | undefined> {
    this.touch();
    if (this.confirmationStore?.refreshCliDecisions) await this.refreshPendingDecisions(toolName, this.confirmationStore);
    this.expireStaleApprovals();

    const sessionApproval = this.checkCliApproval(toolName, toolInput);
    if (options.allowToolSession !== false && sessionApproval && matchesPolicy(sessionApproval, options)) {
      return sessionApproval;
    }
    const candidates = Array.from(this.state.cliApprovals.values()).filter(record =>
      record.toolName === toolName && matchesPolicy(record, options) && isUsableCliApproval(record) &&
      (record.scope === 'single' || (record.scope === 'input_session' && options.allowInputSession)));
    if (!candidates.length) {
      return undefined;
    }
    if (!this.auditHmacResolver) {
      throw new Error('GatekeeperSession.checkCliApprovalForInput requires an AuditHmacResolver.');
    }
    const inputHash = (await redactToolInput(toolName, toolInput, this.auditHmacResolver)).hash;
    const match = candidates.find(record => record.toolInputHash === inputHash &&
      this.state.cliApprovals.get(record.requestId) === record && !this.deciding.has(record.requestId) &&
      isUsableCliApproval(record));
    if (match?.scope !== 'single' || options.consume === false) {
      return match;
    }
    const consumed = await this.commitCliDecision(match, { ...match, consumed: true });
    return consumed && withinApprovalTtl(consumed, Date.now()) ? consumed : undefined;
  }

  private async refreshPendingDecisions(toolName: string, store: IConfirmationStore): Promise<void> {
    const pending = store.getAllCliApprovals().filter(record =>
      record.toolName === toolName && isPendingCliApproval(record) && this.state.cliApprovals.has(record.requestId) &&
      !this.deciding.has(record.requestId));
    if (!pending.length) return;
    await store.refreshCliDecisions?.(pending);
    for (const previous of pending) {
      const id = previous.requestId;
      const next = store.getCliApproval(id);
      if (!next || isPendingCliApproval(next) || !this.state.cliApprovals.has(id) || this.deciding.has(id)) continue;
      this.state.cliApprovals.set(id, next);
      if (store.getCliSessionApproval(toolName) === next) this.state.cliSessionApprovals.set(toolName, next);
    }
  }

  /**
   * Get all pending (unapproved) CLI approval requests.
   * Forces expiry sweep to ensure accurate user-facing results.
   */
  getPendingCliApprovals(): CliApprovalRecord[] {
    this.expireStaleApprovals(true);
    const pending: CliApprovalRecord[] = [];
    for (const [, record] of this.state.cliApprovals) {
      if (isPendingCliApproval(record)) {
        pending.push(record);
      }
    }
    return pending;
  }

  /** Read the in-process input for a specific pending record in this session. */
  getLocalCliApprovalInput(record: CliApprovalRecord): Record<string, unknown> | undefined {
    if (this.state.cliApprovals.get(record.requestId) !== record || !isPendingCliApproval(record)) return undefined;
    return this.localCliInputs.get(record);
  }

  /**
   * Mark all pending CLI approvals cancelled because the owning session ended.
   * Awaits the store persist so the cancellation decisions are durable.
   */
  async cancelPendingCliApprovals(cancelledAt: string = new Date().toISOString()): Promise<number> {
    this.touch();
    const pending = this.getPendingCliApprovals();
    const results = await Promise.all(pending.map(record =>
      this.commitCliDecision(record, { ...record, cancelledAt })));
    return results.filter(Boolean).length;
  }

  /**
   * Expire stale approval requests.
   * Uses per-record ttlMs if set, otherwise DEFAULT_APPROVAL_TTL_MS (5 minutes).
   *
   * @param force - Skip throttle check (used by write paths that must ensure capacity)
   */
  private expireStaleApprovals(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastExpirySweep < EXPIRY_SWEEP_INTERVAL_MS) return;
    this.lastExpirySweep = now;

    for (const [key, record] of this.state.cliApprovals) {
      if (this.deciding.has(key) || this.markExpiredIfStale(record, now)) {
        continue;
      }
      if (this.purgeTerminalIfOld(key, record, now)) continue;
      this.evictConsumedIfStale(key, record, now);
    }
  }

  private markExpiredIfStale(record: CliApprovalRecord, now: number): boolean {
    if (!isPendingCliApproval(record) || withinApprovalTtl(record, now)) return false;
    const deadline = Date.parse(record.requestedAt) + approvalTtl(record);
    const expiredAt = new Date(Number.isFinite(deadline) && deadline <= now ? deadline : now).toISOString();
    this.localCliInputs.delete(record);
    // A synchronous sweep cannot know whether another replica already approved
    // the request. Keep expiry local until the next durable decision refresh.
    if (this.confirmationStore?.refreshCliDecisions) {
      this.state.cliApprovals.set(record.requestId, { ...record, expiredAt });
      return true;
    }
    record.expiredAt = expiredAt;
    if (this.confirmationStore) {
      this.confirmationStore.saveCliApproval(record.requestId, record);
      this.persistToStore();
    }
    return true;
  }

  private purgeTerminalIfOld(key: string, record: CliApprovalRecord, now: number): boolean {
    if (!isPurgeableTerminalCliApproval(record) || now - terminalTime(record) <= TERMINAL_APPROVAL_RETENTION_MS) {
      return false;
    }
    this.state.cliApprovals.delete(key);
    if (this.state.cliSessionApprovals.get(record.toolName)?.requestId === key) {
      this.state.cliSessionApprovals.delete(record.toolName);
    }
    if (this.confirmationStore) {
      this.confirmationStore.deleteCliApproval(record.requestId);
      this.persistToStore();
    }
    return true;
  }

  private evictConsumedIfStale(key: string, record: CliApprovalRecord, now: number): void {
    // Evict consumed single-use approvals (#1782), but preserve terminal
    // states so decision retries return stable results.
    if (record.consumed && !withinApprovalTtl(record, now)) {
      this.state.cliApprovals.delete(key);
      if (this.confirmationStore) {
        this.confirmationStore.deleteCliApproval(record.requestId);
        this.persistToStore();
      }
    }
  }

  /**
   * Get a summary of the session state.
   * Safe to expose for debugging without revealing sensitive data.
   */
  getSummary(): {
    sessionId: string;
    clientInfo?: ClientInfo;
    createdAt: string;
    lastActivity: string;
    confirmationCount: number;
    cliApprovalCount: number;
    permissionPromptActive: boolean;
  } {
    return {
      sessionId: this.state.sessionId,
      clientInfo: this.state.clientInfo,
      createdAt: this.state.createdAt,
      lastActivity: this.state.lastActivity,
      confirmationCount: this.state.confirmations.size,
      cliApprovalCount: this.state.cliApprovals.size,
      permissionPromptActive: this.state.permissionPromptActive,
    };
  }

  /**
   * Generate a unique key for confirmation lookups.
   * Combines operation and optional element type.
   */
  private getConfirmationKey(operation: string, elementType?: string): string {
    return elementType ? `${operation}:${elementType}` : operation;
  }

  /**
   * Fire-and-forget persist to the backing store.
   * No-op when no confirmation store is configured (in-memory only mode).
   * Reserved for housekeeping writes (expiry sweeps, purges)
   * whose state is re-derivable; decision paths use persistDecision instead.
   */
  private persistToStore(): void {
    if (!this.confirmationStore) return;
    this.confirmationStore.persist().catch(error => {
      logger.warn('[GatekeeperSession] Failed to persist confirmation state', { error });
    });
  }

  /**
   * Awaited persist for security-decision paths (approve/deny/cancel).
   * Unlike persistToStore, failures propagate so a decision is never
   * acknowledged to the caller unless it is durable.
   */
  private async persistDecision(): Promise<void> {
    if (!this.confirmationStore) return;
    await this.confirmationStore.persist();
  }
}

export type ApprovalCreatedHook = (event: {
  sessionId: string; requestId: string; toolName: string; riskLevel: string; expiresAt: number;
}) => Promise<void>;

export type ApprovalNotifier = (userId: string) => ApprovalCreatedHook;

function isPendingCliApproval(record: CliApprovalRecord): boolean {
  return !record.approvedAt && !record.deniedAt && !record.expiredAt && !record.cancelledAt;
}

function isUsableCliApproval(record: CliApprovalRecord): boolean {
  const scopes = effectiveCliApprovalScopes(record) ?? ['single', 'tool_session'];
  return scopes.includes(record.scope) && Boolean(record.approvedAt) && !record.consumed &&
    !record.deniedAt && !record.expiredAt && !record.cancelledAt && withinApprovalTtl(record, Date.now());
}

function matchesPolicy(record: CliApprovalRecord, options: CliMatchOptions): boolean {
  return options.policySource === undefined || record.policySource === options.policySource;
}

function isPurgeableTerminalCliApproval(record: CliApprovalRecord): boolean {
  return Boolean(record.deniedAt || record.expiredAt || record.cancelledAt);
}

/** Review and use share one deadline. Approving a request never renews its TTL. */
function withinApprovalTtl(record: CliApprovalRecord, now: number): boolean {
  const requested = Date.parse(record.requestedAt);
  const ttl = approvalTtl(record);
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_APPROVAL_TTL_MS) return false;
  const approved = record.approvedAt === undefined ? requested : Date.parse(record.approvedAt);
  return requested <= approved && approved <= now && now < requested + ttl;
}

function terminalTime(record: CliApprovalRecord): number {
  const timestamp = record.deniedAt ?? record.expiredAt ?? record.cancelledAt ?? record.requestedAt;
  return new Date(timestamp).getTime();
}

function approvalTtl(record: CliApprovalRecord): number {
  return record.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
}

/** Store no raw arguments. The type may come from the envelope or from params. */
function actionKey(operation: string, elementType?: string, params: Record<string, unknown> = {}): string {
  const args = { ...params };
  if (elementType && typeof args.element_type === 'string' && normalizeMCPAQLElementType(args.element_type) === elementType) {
    delete args.element_type;
  }
  const digest = createHash('sha256').update(canonicalJSON({ operation, elementType, args })).digest('hex');
  return `once:${digest}`;
}
