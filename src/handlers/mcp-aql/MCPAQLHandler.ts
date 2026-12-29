import { ElementRequestValidationError } from '../../services/validation/ElementRequestValidationError.js';
import { generateCompactRecovery } from '../../server/PrescriptiveDigest.js';
import { clientReadFailureReason } from '../../elements/base/ElementReadError.js';
import type { PolicyElement } from '../../services/policy/ActivePolicyCollector.js';
import { requireCompletePolicyReport, type PolicyReport } from '../../services/policy/PolicyReport.js';
import { PolicyUnavailableError } from '../../services/policy/PolicyUnavailableError.js';
import { integrationOperationError } from './IntegrationOperationResult.js';
import { integrationInvocationContext, type IntegrationInvocationContext } from '../../security/IntegrationEntryPoint.js';
import { isIntegrationPolicyOperation } from './IntegrationManagementOperations.js';
import type { SessionContext } from '../../context/SessionContext.js';
import { realpath } from 'node:fs/promises';
import { ConsoleTokenStore } from '../../web/console/consoleToken.js';
import { isLocalOverrideOperation, localOverrideActor, resolveOverrideRule, type LocalPolicyOverrides, type OverrideAction } from './LocalPolicyOverrides.js';
/**
 * MCPAQLHandler - Unified handler for all MCP-AQL operations
 *
 * ARCHITECTURE:
 * - Thin resolver pattern: validates → routes → dispatches
 * - SOLID principles: depends on abstractions (HandlerRegistry interface)
 * - Defense in depth: Gatekeeper validates endpoint/operation matching and enforces policies
 * - Dispatch pattern: routes handler references to actual method calls
 *
 * OPERATION FLOW:
 * 1. Validate input structure (type guards)
 * 2. Validate permissions (Gatekeeper)
 * 3. Route operation (OperationRouter)
 * 4. Dispatch to handler (resolveHandlerReference)
 * 5. Return standardized result (OperationResult)
 *
 * ERROR HANDLING:
 * All errors are caught and returned as OperationFailure with:
 * - success: false
 * - error: human-readable message
 * - data: never (discriminated union enforces this)
 */

import { TenantMemoryOperationProvider, type BoundMemoryOperation } from '../../storage/TenantMemoryOperationProvider.js';
import type { ContextTracker } from '../../security/encryption/ContextTracker.js';
import { OperationRegistry } from './OperationRegistry.js';
import type { AuthorizedIntegrationGateway, AuthorizedIntegrationOperationCatalog } from '../../web-console/modules/integrations/AuthorizedIntegrationGateway.js';
import { type CRUDEndpoint } from './OperationRouter.js';
import type { Gatekeeper } from './Gatekeeper.js';
import { type ActiveElement, canOperationBeElevated } from './policies/index.js';
import { createOwnershipPolicyServiceFromEnv } from './policies/OwnershipPolicyService.js';
import { isGatekeeperInfraOperation, getGatekeeperDiagnostics, resolveElementPolicy } from './policies/ElementPolicies.js';
import { PermissionLevel, GatekeeperErrorCode, type GatekeeperDecision } from './GatekeeperTypes.js';
import { IntrospectionResolver } from './IntrospectionResolver.js';
import { SchemaDispatcher } from './SchemaDispatcher.js';
import { SearchHandler } from './SearchHandler.js';
import { ElementCRUDDispatcher } from './ElementCRUDDispatcher.js';
import { ConfigDispatcher } from './ConfigDispatcher.js';
import { AgentExecutionHandler } from './AgentExecutionHandler.js';
import { AsyncKeyedLock } from '../../utils/AsyncKeyedLock.js';
import { GatekeeperHandler } from './GatekeeperHandler.js';
import type { MemoryUpgradeLifecycle } from '../../lifecycle/MemoryUpgradeLifecycle.js';
import { MemorySaveHandler, type SaveContextScope } from './MemorySaveHandler.js';
import { buildOperationSummary } from './OperationSummary.js';
import { applyFieldSelection } from './FieldSelection.js';
import { visitSequentially } from '../../utils/visitSequentially.js';
import { initializeNormalizers } from './normalizers/index.js';
import {
  type OperationInput,
  type OperationResult,
  type OperationSuccess,
  type OperationFailure,
  type ResponseMeta,
  parseOperationInput,
  describeInvalidInput,
  type BatchRequest,
  type BatchResult,
  type BatchOperationResult,
  isBatchRequest,
  ElementType as AqlElementType,
  normalizeMCPAQLElementType,
} from './types.js';
import {
  type ExecutingAgentEntry,
  validateRequiredString,
  validateChallengeIdFormat,
  VerificationError,
  resolveInputElementType,
} from './shared.js';
import { logger } from '../../utils/logger.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import { SECURITY_LIMITS } from '../../security/constants.js';
import { RateLimiterFactory, type RateLimiter, type RateLimitStatus } from '../../utils/RateLimiter.js';
import { env } from '../../config/env.js';
import type { DangerZoneEnforcer } from '../../security/DangerZoneEnforcer.js';
import type { IChallengeStore } from '../../state/IChallengeStore.js';
import type { IVerificationNotifier } from '../../services/VerificationNotifier.js';
import { generateDisplayCode } from '@dollhousemcp/safety';
import { randomUUID } from 'node:crypto';
import type { ElementCRUDHandler } from '../ElementCRUDHandler.js';
import type { MemoryManager } from '../../elements/memories/MemoryManager.js';
import type { AgentManager, AgentMemoryOperationBinding } from '../../elements/agents/AgentManager.js';
import type { CircuitBreakerState } from '../../elements/agents/resilienceEvaluator.js';
import type { ResilienceMetricsTracker } from '../../elements/agents/resilienceMetrics.js';
import type { TemplateRenderer } from '../../utils/TemplateRenderer.js';
import type { ElementQueryService } from '../../services/query/ElementQueryService.js';
import { CollectionHandler } from '../CollectionHandler.js';
import { PortfolioHandler } from '../PortfolioHandler.js';
import type { GitHubAuthHandler } from '../GitHubAuthHandler.js';
import type { ConfigHandler } from '../ConfigHandler.js';
import { EnhancedIndexHandler } from '../EnhancedIndexHandler.js';
import type { PersonaHandler } from '../PersonaHandler.js';
import { SyncHandler } from '../SyncHandlerV2.js';
import type { BuildInfoService } from '../../services/BuildInfoService.js';
import type { MemoryLogSink } from '../../logging/sinks/MemoryLogSink.js';
import type { LogQueryOptions } from '../../logging/types.js';
import type { MetricQueryOptions, MetricType } from '../../metrics/types.js';
import type { PerformanceMonitor } from '../../utils/PerformanceMonitor.js';
import type { OperationMetricsTracker } from '../../metrics/OperationMetricsTracker.js';
import type { GatekeeperMetricsTracker } from '../../metrics/GatekeeperMetricsTracker.js';
import type { ElementType, PortfolioManager } from '../../portfolio/PortfolioManager.js';
import type { CacheMemoryBudget } from '../../cache/CacheMemoryBudget.js';
import type { MemoryMetricsSink } from '../../metrics/sinks/MemoryMetricsSink.js';
import type { SessionActivationRegistry } from '../../state/SessionActivationState.js';
import { getAutonomyMetrics } from '../../elements/agents/autonomyEvaluator.js';
import type { AutonomyMetricsSnapshot } from '../../elements/agents/autonomyEvaluator.js';

/**
 * Valid log categories accepted by LogQueryOptions.
 * Matches the LogCategory union type plus the 'all' wildcard.
 */
const VALID_LOG_CATEGORIES = new Set(['application', 'security', 'performance', 'telemetry', 'all']);

/**
 * Valid log levels accepted by LogQueryOptions.
 * Matches the LogLevel union type.
 */
const VALID_LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error']);

/**
 * Validate and sanitize raw params into a safe LogQueryOptions object.
 * Strips unknown keys, validates types of known fields, and returns
 * only well-typed values. Invalid fields are silently dropped since
 * all LogQueryOptions fields are optional.
 *
 * @param params - Raw params from the MCP request
 * @returns Validated LogQueryOptions with only valid fields
 */
function validateLogQueryParams(params: Record<string, unknown>): LogQueryOptions {
  const options: LogQueryOptions = {};

  if (typeof params.category === 'string' && VALID_LOG_CATEGORIES.has(params.category)) {
    options.category = params.category as LogQueryOptions['category'];
  }
  if (typeof params.level === 'string' && VALID_LOG_LEVELS.has(params.level)) {
    options.level = params.level as LogQueryOptions['level'];
  }
  if (typeof params.source === 'string') {
    options.source = params.source;
  }
  if (typeof params.message === 'string') {
    options.message = params.message;
  }
  if (typeof params.since === 'string') {
    options.since = params.since;
  }
  if (typeof params.until === 'string') {
    options.until = params.until;
  }
  if (typeof params.limit === 'number' && Number.isFinite(params.limit)) {
    options.limit = params.limit;
  }
  if (typeof params.offset === 'number' && Number.isFinite(params.offset)) {
    options.offset = params.offset;
  }
  if (typeof params.correlationId === 'string') {
    options.correlationId = params.correlationId;
  }
  // userId filter is not session-scoped — within a single session, all log
  // entries share the same userId. The sessionId guard in dispatchLogging()
  // restricts results to the caller's session, which implicitly scopes userId.
  if (typeof params.userId === 'string') {
    options.userId = params.userId;
  }
  // sessionId is validated but may be overridden by dispatchLogging()'s
  // session enforcement — callers cannot query other sessions' logs.
  if (typeof params.sessionId === 'string') {
    options.sessionId = params.sessionId;
  }

  return options;
}

const VALID_METRIC_TYPES = new Set<MetricType>(['counter', 'gauge', 'histogram']);

function validateMetricQueryParams(params: Record<string, unknown>): MetricQueryOptions {
  const options: MetricQueryOptions = {};

  if (Array.isArray(params.names)) {
    options.names = params.names.filter((n): n is string => typeof n === 'string');
  }
  if (typeof params.source === 'string') {
    options.source = params.source;
  }
  if (typeof params.type === 'string' && VALID_METRIC_TYPES.has(params.type as MetricType)) {
    options.type = params.type as MetricType;
  }
  if (typeof params.since === 'string') {
    options.since = params.since;
  }
  if (typeof params.until === 'string') {
    options.until = params.until;
  }
  if (typeof params.latest === 'boolean') {
    options.latest = params.latest;
  }
  if (typeof params.limit === 'number' && Number.isFinite(params.limit)) {
    options.limit = params.limit;
  }
  if (typeof params.offset === 'number' && Number.isFinite(params.offset)) {
    options.offset = params.offset;
  }

  return options;
}

// ============================================================================
// Verification Security Utilities (Issue #142 — PR #478 review follow-ups)
// ============================================================================

/** UUID v4 format: 8-4-4-4-12 hex digits with version 4 marker and variant bits */


const DEADLOCK_RELIEF_REASON = 'Deadlock relief requested';
const DEADLOCK_RELIEF_TIMEOUT_MS = 5 * 60 * 1000;
const DEADLOCK_RELIEF_MAX_CHALLENGES = 3;
const DEADLOCK_RELIEF_CHALLENGE_WINDOW_MS = 5 * 60 * 1000;
const DEADLOCK_RELIEF_DIALOG_REASON =
  'Deadlock relief requested.\n\nThis will deactivate all active elements for the current session and clear persisted activation state.';

class SlidingWindowRateLimiter {
  private readonly requestTimestamps: number[] = [];

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  tryConsume(): RateLimitStatus {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0] <= cutoff) {
      this.requestTimestamps.shift();
    }

    if (this.requestTimestamps.length >= this.maxRequests) {
      const retryAfterMs = Math.max(1, this.requestTimestamps[0] + this.windowMs - now);
      return {
        allowed: false,
        retryAfterMs,
        remainingTokens: 0,
        resetTime: new Date(now + retryAfterMs),
      };
    }

    this.requestTimestamps.push(now);
    return {
      allowed: true,
      remainingTokens: this.maxRequests - this.requestTimestamps.length,
      resetTime: new Date(this.requestTimestamps[0] + this.windowMs),
    };
  }
}

/**
 * Global rate limiter for verification attempts.
 * Tracks failed attempts within a sliding window to prevent brute-force attacks.
 *
 * Design: Since verification codes are one-time-use (deleted on any attempt),
 * the real attack vector is repeated challenge creation + immediate attempt.
 * This limiter caps total failures across all challenges within a time window.
 */
class VerificationRateLimiter {
  private failures: number[] = [];

  constructor(
    private readonly maxFailures: number = 10,
    private readonly windowMs: number = 60_000,
  ) {}

  /** Record a failed verification attempt. Returns true if rate limit is exceeded. */
  recordFailure(): boolean {
    const now = Date.now();
    this.failures.push(now);
    this.prune(now);
    return this.failures.length > this.maxFailures;
  }

  /** Check if rate limit is currently exceeded without recording. */
  isLimited(): boolean {
    this.prune(Date.now());
    return this.failures.length > this.maxFailures;
  }

  /** Remove entries outside the sliding window. */
  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.failures.length > 0 && this.failures[0] < cutoff) {
      this.failures.shift();
    }
  }

  /** Current failure count in window (for metrics). */
  get failuresInWindow(): number {
    this.prune(Date.now());
    return this.failures.length;
  }

  /** Reset (for testing). */
  reset(): void {
    this.failures = [];
  }
}

/**
 * Verification metrics tracker following DangerZoneEnforcer.getMetrics() pattern.
 * Tracks success/failure/expiry rates and time-to-verify.
 */
export interface VerificationMetrics {
  /** Total verification completion calls since startup, including deadlock relief */
  totalAttempts: number;
  /** Successful verifications */
  totalSuccesses: number;
  /** Failed verifications (wrong code) */
  totalFailures: number;
  /** Expired challenge attempts */
  totalExpired: number;
  /** Invalid format attempts (rejected before store lookup) */
  totalInvalidFormat: number;
  /** Rate-limited attempts */
  totalRateLimited: number;
  /** Average time from challenge creation to successful verify (ms) */
  averageTimeToVerifyMs: number;
  /** Current failures in rate-limit window */
  failuresInCurrentWindow: number;
}

class VerificationMetricsTracker {
  private _totalAttempts = 0;
  private _totalSuccesses = 0;
  private _totalFailures = 0;
  private _totalExpired = 0;
  private _totalInvalidFormat = 0;
  private _totalRateLimited = 0;
  private verifyDurations: number[] = [];
  private static readonly MAX_DURATIONS = 1000;

  recordAttempt(): void { this._totalAttempts++; }
  recordSuccess(durationMs?: number): void {
    this._totalSuccesses++;
    if (durationMs !== undefined && durationMs >= 0) {
      this.verifyDurations.push(durationMs);
      if (this.verifyDurations.length > VerificationMetricsTracker.MAX_DURATIONS) {
        this.verifyDurations.shift();
      }
    }
  }
  recordFailure(): void { this._totalFailures++; }
  recordExpired(): void { this._totalExpired++; }
  recordInvalidFormat(): void { this._totalInvalidFormat++; }
  recordRateLimited(): void { this._totalRateLimited++; }

  getMetrics(rateLimiter: VerificationRateLimiter): VerificationMetrics {
    const avgDuration = this.verifyDurations.length > 0
      ? Math.round(this.verifyDurations.reduce((a, b) => a + b, 0) / this.verifyDurations.length)
      : 0;
    return {
      totalAttempts: this._totalAttempts,
      totalSuccesses: this._totalSuccesses,
      totalFailures: this._totalFailures,
      totalExpired: this._totalExpired,
      totalInvalidFormat: this._totalInvalidFormat,
      totalRateLimited: this._totalRateLimited,
      averageTimeToVerifyMs: avgDuration,
      failuresInCurrentWindow: rateLimiter.failuresInWindow,
    };
  }

  /** Reset (for testing). */
  reset(): void {
    this._totalAttempts = 0;
    this._totalSuccesses = 0;
    this._totalFailures = 0;
    this._totalExpired = 0;
    this._totalInvalidFormat = 0;
    this._totalRateLimited = 0;
    this.verifyDurations = [];
  }
}

/**
 * Handler registry interface for dependency injection.
 * Abstracts the concrete handler types for better testability and decoupling.
 */
export interface HandlerRegistry {
  /** Request-local only. Never populated from client params. */
  blockedInstructionTypes?: ReadonlySet<string>;
  integrationOperationCatalog?: AuthorizedIntegrationOperationCatalog;
  integrationRequestGateway?: AuthorizedIntegrationGateway;
  elementCRUD: ElementCRUDHandler;
  memoryManager: MemoryManager;
  agentManager: AgentManager;
  templateRenderer: TemplateRenderer;
  elementQueryService: ElementQueryService;
  portfolioManager: PortfolioManager;
  // MCP-AQL extension handlers (Issue #241)
  collectionHandler?: CollectionHandler;
  portfolioHandler?: PortfolioHandler;
  authHandler?: GitHubAuthHandler;
  configHandler?: ConfigHandler;
  enhancedIndexHandler?: EnhancedIndexHandler;
  personaHandler?: PersonaHandler;
  syncHandler?: SyncHandler;
  buildInfoService?: BuildInfoService;
  cacheMemoryBudget?: CacheMemoryBudget;
  gatekeeper: Gatekeeper;
  localPolicyOverrides?: LocalPolicyOverrides;
  // Issue #402: DI-injected danger zone enforcer (replaces singleton import)
  dangerZoneEnforcer?: DangerZoneEnforcer;
  // Issue #142: Server-side verification store for challenge codes
  // Issue #1945: Changed from VerificationStore to IChallengeStore for backend swappability
  verificationStore?: IChallengeStore;
  // Issue #522: Non-blocking OS dialog for verification codes (replaces returning code to LLM)
  verificationNotifier?: IVerificationNotifier;
  // Issue #528: MemoryLogSink for CRUDE-routed query_logs
  memorySink?: MemoryLogSink;
  // Metrics: MemoryMetricsSink for CRUDE-routed query_metrics
  metricsSink?: MemoryMetricsSink;
  // Search metrics: PerformanceMonitor for recordSearch()
  performanceMonitor?: PerformanceMonitor;
  // Operation metrics: OperationMetricsTracker for CRUD operation stats
  operationMetricsTracker?: OperationMetricsTracker;
  memoryUpgradeLifecycle?: MemoryUpgradeLifecycle;
  // Gatekeeper metrics: GatekeeperMetricsTracker for policy enforcement stats
  gatekeeperMetricsTracker?: GatekeeperMetricsTracker;
  // Resilience: DI-managed instances (moved from module-level singletons)
  circuitBreaker?: CircuitBreakerState;
  resilienceMetrics?: ResilienceMetricsTracker;
  // Identity: session activation registry for HTTP identity checks
  activationRegistry?: SessionActivationRegistry;
  // Flag: database storage backend is active
  isDbMode?: boolean;
}

/**
 * Minimal interface for correlation ID retrieval.
 * Keeps coupling loose — only requires what MCPAQLHandler actually needs.
 * Issue #301: Request correlation support.
 */
export interface CorrelationIdProvider extends SaveContextScope {
  getCorrelationId(): string | undefined;
  getSessionContext?(): (Pick<SessionContext, 'sessionId'> & Partial<SessionContext>) | undefined;
}

interface MemoryCallerView {
  readonly handlers: HandlerRegistry;
  readonly operation: BoundMemoryOperation;
  readonly saves: MemorySaveHandler;
}

export type TenantHandlerRegistry = Omit<HandlerRegistry, 'memoryManager'>;

/**
 * MCPAQLHandler - Unified entry point for all MCP-AQL operations
 *
 * This handler implements the thin resolver pattern:
 * 1. Validates that operations are called via correct CRUD endpoints
 * 2. Routes operations to their handler references
 * 3. Dispatches to actual handler methods
 * 4. Returns standardized OperationResult
 *
 * DESIGN RATIONALE:
 * - Single Responsibility: Only orchestrates, delegates actual work
 * - Dependency Inversion: Depends on HandlerRegistry interface
 * - Interface Segregation: HandlerRegistry exposes only what's needed
 * - Open/Closed: New operations added to router, not this class
 */
export class MCPAQLHandler {
  private readonly handlers: TenantHandlerRegistry;
  readonly operations: OperationRegistry;
  private readonly gatekeeper: Gatekeeper;
  private readonly searchHandler?: SearchHandler;
  private readonly elementCRUDDispatcher?: ElementCRUDDispatcher;
  private readonly configDispatcher: ConfigDispatcher;
  private readonly agentExecutionHandler?: AgentExecutionHandler;
  private readonly tenantAgentExecutionLock = new AsyncKeyedLock();
  private readonly agentMemoryBindings = new WeakMap<HandlerRegistry, AgentMemoryOperationBinding>();
  private readonly gatekeeperHandler?: GatekeeperHandler;
  private readonly memorySaveHandler?: MemorySaveHandler;
  private readonly tenantSaveHandlers = new Map<MemoryManager, MemorySaveHandler>();
  /** Issue #1947: Per-session rate limiters (prevents cross-session rate limit exhaustion) */
  private readonly permissionPromptLimiters = new Map<string, RateLimiter>();
  private readonly cliApprovalLimiters = new Map<string, RateLimiter>();
  /**
   * Build a standardized rate-limit deny response for permission_prompt.
   */
  private buildRateLimitDeny(
    limiterName: string,
    toolName: string,
    status: RateLimitStatus,
    riskLevel = 'blocked',
    reason = 'Rate limit exceeded',
  ): Record<string, unknown> {
    SecurityMonitor.logSecurityEvent({
      type: 'RATE_LIMIT_EXCEEDED',
      severity: 'HIGH',
      source: 'MCPAQLHandler.dispatchGatekeeper.permissionPrompt',
      details: `${limiterName} rate limit exceeded for ${toolName}`,
      additionalData: {
        toolName,
        limiter: limiterName,
        retryAfterMs: status.retryAfterMs,
        remainingTokens: status.remainingTokens,
        resetTime: status.resetTime.toISOString(),
      },
    });
    return {
      behavior: 'deny',
      message: `Rate limit exceeded for ${limiterName}. Retry after ${status.retryAfterMs}ms.`,
      classification: { riskLevel, reason, stage: 'rate_limit' },
    };
  }

  /** Issue #1947: Per-session verification rate limiters */
  private readonly verificationRateLimiters = new Map<string, VerificationRateLimiter>();
  /** Human-verification escape hatch: bound challenge creation and dialog spam per session. */
  private readonly deadlockReliefIssuanceLimiters = new Map<string, SlidingWindowRateLimiter>();
  /** Issue #142: Metrics tracker for verification operations */
  private readonly verificationMetrics = new VerificationMetricsTracker();
  /**
   * Tracks agents currently in an execution loop for Gatekeeper policy enforcement.
   *
   * **Lifecycle:** Entries are added in `dispatchExecute()` on `execute_agent` and
   * removed on `complete_execution`. Only agents with a gatekeeper policy (explicit
   * or synthesized from `tools` config) are tracked.
   *
   * **Policy resolution:** Entries are included in `getActiveElements()` so the
   * Gatekeeper evaluates agent policies alongside persona/skill/ensemble policies.
   * The standard priority applies: deny > scope_restriction > confirm > allow.
   *
   * **Memory safety:** The Map is bounded by concurrently executing agents. If a
   * session ends without `complete_execution`, the Map is garbage collected with
   * the MCPAQLHandler instance.
   *
   * Issue #449
   */
  private readonly executingAgents = new Map<string, ExecutingAgentEntry>();

  /**
   * Set of aborted goalIds. Once a goalId is aborted, all further execution
   * operations (record_execution_step, complete_execution, continue_execution)
   * for that goalId are rejected at the dispatch layer.
   *
   * Issue #249: Abort/cancellation infrastructure.
   */
  private readonly abortedGoals = new Set<string>();

  constructor(handlers: HandlerRegistry, contextTracker?: CorrelationIdProvider);
  constructor(handlers: TenantHandlerRegistry, contextTracker: CorrelationIdProvider | undefined,
    memoryProvider: TenantMemoryOperationProvider);
  constructor(
    handlers: HandlerRegistry | TenantHandlerRegistry,
    private readonly contextTracker?: CorrelationIdProvider,
    private readonly memoryProvider?: TenantMemoryOperationProvider,
  ) {
    if (arguments.length >= 3) {
      if (!(memoryProvider instanceof TenantMemoryOperationProvider)) throw new TypeError('Actual trusted memory provider required');
      memoryProvider.assertContextTracker(contextTracker as ContextTracker | undefined);
    }
    if (!memoryProvider && (!('memoryManager' in handlers) || !handlers.memoryManager)) {
      throw new TypeError('Ordinary construction requires a fixed memory manager');
    }
    if (memoryProvider) {
      const descriptors: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(handlers);
      delete descriptors.memoryManager;
      this.handlers = Object.defineProperties({}, descriptors) as TenantHandlerRegistry;
    } else this.handlers = handlers;
    this.operations = new OperationRegistry(handlers.integrationOperationCatalog, handlers.integrationRequestGateway);
    // Initialize normalizers for schema-driven operations (Issue #243)
    initializeNormalizers();
    // Issue #452: Store Gatekeeper instance for policy enforcement
    const gatekeeper = handlers.gatekeeper as Gatekeeper | undefined;
    if (!gatekeeper) {
      throw new Error('Gatekeeper instance is required in HandlerRegistry. Provide one via the DI container.');
    }
    this.gatekeeper = gatekeeper;
    this.configDispatcher = new ConfigDispatcher(this.handlers);
    // Only the ordinary constructor owns fixed-manager dispatchers. Configured
    // dispatch creates a complete local view after authentic capture/resolve.
    if (!memoryProvider) {
      const fixed = handlers as HandlerRegistry;
      this.searchHandler = new SearchHandler(fixed);
      this.elementCRUDDispatcher = new ElementCRUDDispatcher(fixed);
      this.memorySaveHandler = new MemorySaveHandler(fixed, name => this.sessionKey(name), contextTracker);
      this.agentExecutionHandler = this.createAgentExecutionHandler(fixed);
      this.gatekeeperHandler = this.createGatekeeperHandler(fixed);
    }
  }

  private get fixedHandlers(): HandlerRegistry {
    if (this.memoryProvider) throw new Error('Authentic selected memory operation required');
    return this.handlers as HandlerRegistry;
  }
  private requireOrdinary<T>(value: T | undefined): T {
    if (!value || this.memoryProvider) throw new Error('Authentic selected memory operation required');
    return value;
  }
  private createAgentExecutionHandler(handlers: HandlerRegistry): AgentExecutionHandler {
    const binding = this.agentMemoryBindings.get(handlers);
    if (this.memoryProvider && !binding) throw new Error('Authentic agent caller view required');
    return new AgentExecutionHandler(handlers, this.executingAgents, this.abortedGoals,
      name => this.sessionKey(name), this.operations, this.contextTracker,
      binding ? {binding,operationLock:this.tenantAgentExecutionLock} : undefined);
  }

  private createGatekeeperHandler(handlers: HandlerRegistry): GatekeeperHandler {
    return new GatekeeperHandler({
      handlers,
      operations: this.operations,
      gatekeeper: this.gatekeeper,
      contextTracker: this.contextTracker,
      executingAgents: this.executingAgents,
      verificationMetrics: this.verificationMetrics,
      getActiveElements: (sessionId?: string) => this.getActiveElements(sessionId, handlers),
      getPolicyReportElements: (sessionId?: string) => this.getPolicyReportElements(sessionId, handlers),
      getEndpointForOperation: (operation: string) => this.getEndpointForOperation(operation),
      issueDeadlockReliefChallenge: () => this.issueDeadlockReliefChallenge(),
      completeDeadlockRelief: (challengeId: string, code: string) => this.completeDeadlockRelief(challengeId, code, handlers),
      reserveDeadlockReliefRequest: () => this.reserveDeadlockReliefRequest(),
      performApprovedDeadlockRelief: (requestId: string) => this.performDeadlockRelief(requestId, handlers),
      resolveVerificationRateLimiter: () => this.resolveVerificationRateLimiter(),
      resolvePermissionPromptLimiter: () => this.resolvePermissionPromptLimiter(),
      resolveCliApprovalLimiter: () => this.resolveCliApprovalLimiter(),
      currentOverrideRule: action => this.currentOverrideRule(action, handlers),
      ownershipPolicy: createOwnershipPolicyServiceFromEnv(),
      buildRateLimitDeny: (limiterName, toolName, status, riskLevel, reason) =>
        this.buildRateLimitDeny(limiterName, toolName, status, riskLevel, reason),
    });
  }

  private async captureMemoryView(): Promise<MemoryCallerView | undefined> {
    if (!this.memoryProvider) return undefined;
    const capture = this.memoryProvider.capture();
    const operation = await this.memoryProvider.resolve(capture);
    this.memoryProvider.assertOperation(operation);
    const elementCRUD = this.handlers.elementCRUD.bindCapturedMemoryOperation(this.memoryProvider, operation);
    const handlers = Object.freeze({ ...this.handlers, memoryManager: operation.manager, elementCRUD });
    this.agentMemoryBindings.set(handlers, Object.freeze({provider:this.memoryProvider,operation}));
    let saves = this.tenantSaveHandlers.get(operation.manager);
    if (!saves) {
      saves = new MemorySaveHandler({ ...this.handlers, memoryManager: operation.manager },
        name => this.sessionKey(name), this.contextTracker, true);
      this.tenantSaveHandlers.set(operation.manager, saves);
    }
    return Object.freeze({ handlers, operation, saves });
  }

  /**
   * Produce a session-scoped key for mutable collections.
   * Prevents cross-session state corruption under concurrent HTTP sessions.
   * Falls back to 'default' when no session is active (stdio, tests).
   */
  private sessionKey(name: string): string {
    const sessionId = this.contextTracker?.getSessionContext?.()?.sessionId ?? 'default';
    return `${sessionId}:${name}`;
  }

  /**
   * Resolve a per-session instance from a Map, creating on first access.
   * Issue #1947: All per-session rate limiters use this pattern.
   */
  private resolveSessionScoped<T>(map: Map<string, T>, factory: () => T): T {
    const key = this.contextTracker?.getSessionContext?.()?.sessionId ?? 'default';
    let instance = map.get(key);
    if (!instance) {
      instance = factory();
      map.set(key, instance);
    }
    return instance;
  }

  private resolveVerificationRateLimiter(): VerificationRateLimiter {
    return this.resolveSessionScoped(this.verificationRateLimiters, () => new VerificationRateLimiter());
  }

  private resolveDeadlockReliefIssuanceLimiter(): SlidingWindowRateLimiter {
    return this.resolveSessionScoped(this.deadlockReliefIssuanceLimiters, () =>
      new SlidingWindowRateLimiter(
        DEADLOCK_RELIEF_MAX_CHALLENGES,
        DEADLOCK_RELIEF_CHALLENGE_WINDOW_MS,
      ));
  }

  private resolvePermissionPromptLimiter(): RateLimiter {
    return this.resolveSessionScoped(this.permissionPromptLimiters, () =>
      RateLimiterFactory.createPermissionPromptLimiter(
        env.DOLLHOUSE_PERMISSION_PROMPT_RATE_LIMIT, env.DOLLHOUSE_PERMISSION_RATE_WINDOW_MS
      ));
  }

  private resolveCliApprovalLimiter(): RateLimiter {
    return this.resolveSessionScoped(this.cliApprovalLimiters, () =>
      RateLimiterFactory.createCliApprovalLimiter(
        env.DOLLHOUSE_CLI_APPROVAL_RATE_LIMIT, env.DOLLHOUSE_PERMISSION_RATE_WINDOW_MS
      ));
  }

  /** Delete all entries from a Map or Set whose keys start with the given prefix. */
  private deleteByPrefix(collection: Map<string, unknown> | Set<string>, prefix: string): void {
    const keys = collection instanceof Set ? collection : collection.keys();
    for (const key of keys) {
      if (key.startsWith(prefix)) {
        collection.delete(key);
      }
    }
  }

  /**
   * Remove all session-keyed state for a disconnected HTTP session.
   *
   * The shared MCPAQLHandler uses Maps keyed by `{sessionId}:{name}` to
   * track per-session state (executing agents, pending saves, etc.).
   * Without cleanup, these entries accumulate as sessions connect and
   * disconnect, causing a slow memory leak in long-running HTTP servers.
   *
   * Called by DollhouseContainer.createServerForHttpSession()'s dispose callback.
   *
   * Issue #2329: the memory handler's session cleanup is deliberately
   * non-writing — it leaves each pending save's debounce timer to fire in its
   * propagated per-user context (a write from this context-less disposal path
   * would land in the flat shared dir). So this stays synchronous bookkeeping.
   */
  cleanupSession(sessionId: string): void {
    const prefix = `${sessionId}:`;

    if (this.memoryProvider) {
      for (const saves of this.tenantSaveHandlers.values()) saves.cleanupSession(sessionId);
    } else this.requireOrdinary(this.memorySaveHandler).cleanupSession(sessionId);

    // Remove session-keyed entries from tracking collections
    this.deleteByPrefix(this.executingAgents, prefix);
    this.deleteByPrefix(this.abortedGoals, prefix);

    // Issue #1947: Remove per-session rate limiters
    this.verificationRateLimiters.delete(sessionId);
    this.deadlockReliefIssuanceLimiters.delete(sessionId);
    this.permissionPromptLimiters.delete(sessionId);
    this.cliApprovalLimiters.delete(sessionId);
    this.handlers.localPolicyOverrides?.disposeSession(sessionId);
  }

  /**
   * Issue #2329: after a successful delete_element of a memory, delegate to the
   * memory handler to drop its save bookkeeping. Kept thin here — all durability
   * state lives in MemorySaveHandler; this only recognizes the delete and the
   * element type. elementType is already the resolved MCP-AQL enum from
   * executeOperation (the same type resolveInputElementType returns).
   */
  private cleanupDeletedMemoryBookkeeping(
    operation: string,
    elementType: AqlElementType | undefined,
    params: Record<string, unknown>,
    view?: MemoryCallerView,
  ): void {
    if (operation !== 'delete_element') return;
    // The type may arrive as the resolved top-level elementType OR inside params
    // (element_type/type), and as a plural alias ('memories'); resolve from all
    // three and normalize so both singular and plural forms clean up the ledger.
    const rawType = (elementType ?? params.element_type ?? params.type) as string | undefined;
    if (!rawType || normalizeMCPAQLElementType(rawType) !== AqlElementType.Memory) return;
    const name = (params.element_name ?? params.name) as string | undefined;
    if (name) {
      if (view) view.saves.cleanupDeletedMemory(name, view.operation.assertCurrent);
      else this.requireOrdinary(this.memorySaveHandler).cleanupDeletedMemory(name);
    }
  }

  /**
   * Get verification metrics for monitoring/diagnostics.
   * Follows the same pattern as DangerZoneEnforcer.getMetrics().
   */
  getVerificationMetrics(): VerificationMetrics {
    return this.verificationMetrics.getMetrics(this.resolveVerificationRateLimiter());
  }

  /**
   * Get autonomy evaluation metrics for monitoring/diagnostics.
   * Issue #391: Follows the same pattern as getVerificationMetrics().
   */
  getAutonomyMetrics(): AutonomyMetricsSnapshot {
    return getAutonomyMetrics();
  }

  /**
   * Gather currently active elements for Gatekeeper policy evaluation.
   *
   * Queries PersonaManager, SkillManager, and EnsembleManager for active elements,
   * then appends any currently executing agents with gatekeeper policies. All
   * elements are mapped to the {@link ActiveElement} interface expected by
   * `Gatekeeper.enforce()`.
   *
   * Issue #452: Provides element context for Layer 2 (element policy resolution).
   * Issue #449: Includes executing agents alongside personas/skills/ensembles.
   *
   * @returns Array of active elements with their gatekeeper policies.
   * @throws When the authoritative policy set cannot be loaded. Proceeding
   *         without it would silently disable active-element restrictions.
   */
  private async getActiveElements(sessionId?: string, handlers: HandlerRegistry = this.fixedHandlers): Promise<ActiveElement[]> {
    try {
      const rawElements = sessionId
        ? requireCompletePolicyReport(await handlers.elementCRUD.getPolicyElementsForReport(
          sessionId,
          { allowCoalescing: false },
        ))
        : await handlers.elementCRUD.getActiveElementsForPolicy({ allowCoalescing: false });
      return this.toActivePolicyElements(rawElements, sessionId);
    } catch (error) {
      logger.warn('Failed to gather active elements for Gatekeeper policy evaluation', { error, sessionId });
      if (error instanceof PolicyUnavailableError) throw error;
      throw new PolicyUnavailableError(
        `Failed to gather active elements for Gatekeeper policy evaluation: ${
          clientReadFailureReason(error)
        }`,
        { cause: error instanceof Error ? error : undefined },
      );
    }
  }

  /**
   * Expose the current policy context for non-MCPAQL server tools that still
   * need Gatekeeper externalRestrictions enforcement.
   */
  async getActiveElementsForGatekeeperPolicy(): Promise<ActiveElement[]> {
    const view = this.memoryProvider ? await this.captureMemoryView() : undefined;
    const result = await this.getActiveElements(undefined, view?.handlers);
    view?.operation.assertCurrent();
    return result;
  }

  /** Verified stdio peer only. Resolve policy without tool dispatch, which
   * could consume a one-time grant or create a pending operator challenge. */
  async recoverAfterCompaction() {
    const view = await this.captureMemoryView();
    const handlers = view?.handlers ?? this.fixedHandlers;
    const policies = await this.getActiveElements(undefined, handlers);
    const operation = 'get_active_elements';
    const permission = resolveElementPolicy(operation, policies, undefined, this.operations);
    if (permission.permissionLevel !== PermissionLevel.AUTO_APPROVE ||
        policies.some(element => getGatekeeperDiagnostics(element.metadata))) {
      throw new PolicyUnavailableError('Automatic instruction recovery unavailable');
    }
    const blockedTypes = this.blockedInstructionTypes({ operation, params: { include_instructions: true } }, policies);
    const manifest = await handlers.elementCRUD.getRecoveryManifest({ blockedTypes });
    view?.operation.assertCurrent();
    return generateCompactRecovery(manifest, policies, env.MCP_INTERFACE_MODE);
  }

  private async getPolicyReportElements(sessionId?: string, handlers: HandlerRegistry = this.fixedHandlers): Promise<PolicyReport<ActiveElement>> {
    try {
      const rawElements = await handlers.elementCRUD.getPolicyElementsForReport(sessionId);
      const items = rawElements.items.map((el) => ({
        type: el.type,
        name: el.name,
        metadata: {
          name: el.name,
          description: el.metadata.description as string | undefined,
          gatekeeper: el.metadata.gatekeeper as ActiveElement['metadata']['gatekeeper'] ?? undefined,
          ...this.copyGatekeeperDiagnostics(el.metadata),
          ...(Array.isArray((el as { sessionIds?: string[] }).sessionIds)
            ? { sessionIds: (el as { sessionIds?: string[] }).sessionIds }
            : {}),
        },
      }));
      return { ...rawElements, items };
    } catch (error) {
      logger.warn('Failed to gather policy elements for dashboard reporting', { error, sessionId });
      return { items: [], complete: false, failures: [{ type: 'collection', reason: clientReadFailureReason(error) }] };
    }
  }

  private copyGatekeeperDiagnostics(metadata: unknown): Record<string, unknown> {
    const diagnostics = getGatekeeperDiagnostics(metadata);
    return diagnostics ? { gatekeeperDiagnostics: diagnostics } : {};
  }

  /**
   * Handle CREATE operations (additive, non-destructive)
   *
   * CREATE endpoint operations:
   * - create_element: Create new elements
   * - import_element: Import elements from exported data
   * - addEntry: Add entries to memory elements
   *
   * Supports batch operations when input contains `operations` array.
   *
   * @param input - Operation input with operation name and params, or BatchRequest
   * @returns OperationResult with success/failure status, or BatchResult for batch operations
   */
  async handleCreate(input: unknown): Promise<OperationResult | BatchResult> {
    if (isBatchRequest(input)) {
      return this.executeBatch(input, 'CREATE');
    }
    return this.executeOperation(input, 'CREATE');
  }

  /**
   * Handle READ operations (read-only, safe)
   *
   * READ endpoint operations:
   * - list_elements: List elements with filtering
   * - get_element: Get element by name
   * - get_element_details: Get detailed element information
   * - search_elements: Full-text search
   * - query_elements: Query with pagination
   * - get_active_elements: Get active elements
   * - validate_element: Validate element
   * - render: Render template
   * - export_element: Export element
   * - activate_element: Activate elements for use
   * - deactivate_element: Deactivate element
   *
   * Supports batch operations when input contains `operations` array.
   *
   * @param input - Operation input with operation name and params, or BatchRequest
   * @returns OperationResult with success/failure status, or BatchResult for batch operations
   */
  async handleRead(input: unknown): Promise<OperationResult | BatchResult> {
    if (isBatchRequest(input)) {
      return this.executeBatch(input, 'READ');
    }
    return this.executeOperation(input, 'READ');
  }

  /**
   * Handle UPDATE operations (modifying existing state)
   *
   * UPDATE endpoint operations:
   * - edit_element: Modify existing elements
   *
   * Supports batch operations when input contains `operations` array.
   *
   * @param input - Operation input with operation name and params, or BatchRequest
   * @returns OperationResult with success/failure status, or BatchResult for batch operations
   */
  async handleUpdate(input: unknown): Promise<OperationResult | BatchResult> {
    if (isBatchRequest(input)) {
      return this.executeBatch(input, 'UPDATE');
    }
    return this.executeOperation(input, 'UPDATE');
  }

  /**
   * Handle DELETE operations (destructive actions)
   *
   * DELETE endpoint operations:
   * - delete_element: Delete elements
   * - clear: Clear memory entries
   * - clear_github_auth: Remove GitHub authentication
   *
   * Supports batch operations when input contains `operations` array.
   *
   * @param input - Operation input with operation name and params, or BatchRequest
   * @returns OperationResult with success/failure status, or BatchResult for batch operations
   */
  async handleDelete(input: unknown): Promise<OperationResult | BatchResult> {
    if (isBatchRequest(input)) {
      return this.executeBatch(input, 'DELETE');
    }
    return this.executeOperation(input, 'DELETE');
  }

  /**
   * Handle EXECUTE operations (runtime execution lifecycle)
   *
   * EXECUTE endpoint operations:
   * - execute_agent: Start execution of an agent or executable element
   * - get_execution_state: Query current execution state
   * - record_execution_step: Record execution progress or findings
   * - complete_execution: Signal execution finished successfully
   * - continue_execution: Resume execution from saved state
   * - abort_execution: Cancel an ongoing execution
   *
   * Unlike CRUD operations (which are idempotent), EXECUTE operations manage
   * runtime state and are inherently non-idempotent. Calling execute twice
   * creates two separate executions.
   *
   * Supports batch operations when input contains `operations` array.
   *
   * @param input - Operation input with operation name and params, or BatchRequest
   * @returns OperationResult with success/failure status, or BatchResult for batch operations
   */
  async handleExecute(input: unknown, context?: IntegrationInvocationContext): Promise<OperationResult | BatchResult> {
    if (isBatchRequest(input)) {
      return this.executeBatch(input, 'EXECUTE');
    }
    return this.executeOperation(input, 'EXECUTE', context);
  }

  /**
   * Core execution logic shared by all CRUD endpoints.
   * Implements the thin resolver pattern: validate → route → dispatch → return.
   *
   * OPERATION FLOW:
   * 1. Validate input structure
   * 2. Validate permissions (PermissionGuard)
   * 3. Route operation (OperationRouter)
   * 4. Dispatch to handler
   * 5. Return standardized result
   *
   * @param input - Raw input to validate and process
   * @param endpoint - CRUD endpoint being called
   * @returns Standardized OperationResult
   */
  private async executeOperation(
    input: unknown,
    endpoint: CRUDEndpoint,
    context?: IntegrationInvocationContext
  ): Promise<OperationResult> {
    // Issue #301: Capture start time for response timing metadata
    const startTime = performance.now();

    // Step 1: Parse and normalize input (handles both proper and legacy formats)
    // Issue #205: Silent JSON fallback for edge cases
    const parsedInput = parseOperationInput(input);

    // Extract operation name for logging
    const operationName = parsedInput?.operation ?? 'unknown';

    try {
      // Check if parsing succeeded
      if (!parsedInput) {
        return this.invalidInputFailure(input, startTime);
      }

      const { operation, params } = parsedInput;
      const elementType = resolveInputElementType(parsedInput);

      // Step 1b: In HTTP+DB mode, require identity before data operations.
      // Identity operations (set/get/clear) and gatekeeper infra are exempt.
      const identityError = this.checkOperationIdentity(operation);
      if (identityError) return this.failure(identityError, startTime);

      const view = this.memoryProvider ? await this.captureMemoryView() : undefined;
      const gatekeeperResult = await this.enforceOperationGatekeeper(parsedInput, endpoint, startTime, view?.handlers);
      view?.operation.assertCurrent();
      if (gatekeeperResult.failure) return gatekeeperResult.failure;

      // Step 3: Route operation to handler reference
      const route = this.operations.getRoute(operation);
      if (!route) {
        // This should never happen after PermissionGuard.validate, but guard defensively
        return this.failure(`Unknown operation: ${operation}`, startTime);
      }

      // Step 4: Dispatch to handler (merge implicitParams from route, user params take precedence)
      const mergedParams = route.implicitParams
        ? { ...route.implicitParams, ...params }
        : params ?? {};
      const rawData = gatekeeperResult.recovery
        ? await (view?.handlers ?? this.fixedHandlers).elementCRUD.clearActivationReference(
          gatekeeperResult.recovery.type, gatekeeperResult.recovery.key, gatekeeperResult.recovery.reason,
        )
        : await this.dispatch(route.handler, {
        operation,
        elementType,
        params: mergedParams,
      }, context ?? integrationInvocationContext(input, 'mcp_aql_execute'), view, gatekeeperResult.blockedInstructionTypes);
      view?.operation.assertCurrent();
      this.cleanupDeletedMemoryBookkeeping(operation, elementType, mergedParams, view);

      // Step 5: Apply field selection (Issue #202)
      // Transform name → element_name for LLM consistency
      // Apply field filtering if fields param provided
      const data = operation === 'integration_request' ? rawData : applyFieldSelection(rawData, params);

      const integrationError = this.operations.getIntegrationHandler(operation) ? integrationOperationError(rawData) : undefined;
      if (integrationError) this.logOperationFailure(endpoint, operation, integrationError, false, undefined);
      else this.logOperationSuccess(endpoint, operation, elementType, params);
      const durationMs = performance.now() - startTime;
      this.handlers.operationMetricsTracker?.record(operationName, endpoint, durationMs, integrationError === undefined);
      const typeSuffix = elementType ? ':' + elementType : '';
      logger.debug(`[MCP-AQL] ${endpoint} ${operation}${typeSuffix} (${durationMs.toFixed(1)}ms)`);
      view?.operation.assertCurrent();
      return this.success(data, startTime);
    } catch (error) {
      // Catch all errors and return as OperationFailure
      const message = error instanceof Error ? error.message : String(error);
      const isSecurityViolation = message.includes('Security violation');

      const durationMs = performance.now() - startTime;
      this.handlers.operationMetricsTracker?.record(operationName, endpoint, durationMs, false);

      this.logOperationFailure(endpoint, operationName, message, isSecurityViolation, error);
      return this.requestFailure(error, message, startTime);
    }
  }

  private requestFailure(cause: unknown, message: string, startTime: number): OperationFailure {
    const failure = this.failure(message, startTime);
    if (!(cause instanceof ElementRequestValidationError)) return failure;
    return {...failure, code: cause.code, issues: cause.issues.map(({path, message}) => ({path, message}))};
  }

  private invalidInputFailure(input: unknown, startTime: number): OperationFailure {
    const diagnostic = describeInvalidInput(input);
    const hasOperation = input && typeof input === 'object' && typeof (input as any).operation === 'string';
    const hint = hasOperation
      ? 'The input structure looks correct but validation failed. If content contains markdown or special characters, ensure the JSON is properly escaped.'
      : 'Use format: { operation: "list_elements", params: { type: "personas" } }';
    return this.failure(
      `Invalid input: expected OperationInput with "operation" and optional "params". ${diagnostic}. ${hint}`,
      startTime
    );
  }

  private async enforceOperationGatekeeper(
    input: OperationInput,
    endpoint: CRUDEndpoint,
    startTime: number,
    handlers: HandlerRegistry = this.fixedHandlers,
  ): Promise<{ failure?: OperationFailure; recovery?: { type: string; key: string; reason: string }; blockedInstructionTypes?: ReadonlySet<string> }> {
    const { operation, params } = input;
    const elementType = resolveInputElementType(input);
    if (!env.DOLLHOUSE_GATEKEEPER_ENABLED) {
      this.gatekeeper.validateRoute(operation, endpoint, this.operations);
      return {};
    }

    // Recovery infrastructure must remain reachable when policy collection fails.
    const skipElementPolicies = isGatekeeperInfraOperation(operation);
    const policies = skipElementPolicies ? { elements: [] } : await this.getOperationPolicyElements(input, handlers);
    const decision = this.gatekeeper.enforce({
      operation,
      endpoint,
      elementType,
      params,
      activeElements: policies.elements,
      skipElementPolicies,
    }, this.operations);

    this.recordGatekeeperDecision(decision);
    if (endpoint === 'READ' && decision.errorCode === GatekeeperErrorCode.ELEMENT_POLICY_VIOLATION) {
      const action = { operation, elementType, params: params ?? {} };
      const override = await this.handleLocalPolicyDenial(action, policies.elements, handlers);
      if (override?.status === 'consumed') return {};
      if (override?.status === 'pending') {
        return { failure: this.failure(
          `[Gatekeeper] ${decision.reason}. To ask the local operator to approve this action once, call request_policy_override with request_id "${override.requestId}".`,
          startTime,
        ) };
      }
    }
    this.handleDeniedGatekeeperDecision(decision, operation, endpoint, elementType, params, handlers);
    return {
      failure: this.blockGatekeeperPolicyEdit(decision, operation, elementType, params, startTime) ?? undefined,
      recovery: policies.recovery,
      blockedInstructionTypes: this.blockedInstructionTypes(input, policies.elements),
    };
  }

  /** The outer request can target an ensemble or omit its type. Apply the same
   * Gatekeeper snapshot to every additional type before loading its instructions. */
  private blockedInstructionTypes(input: OperationInput, elements: ActiveElement[]): ReadonlySet<string> | undefined {
    if (input.operation !== 'validate_element' && input.params?.include_instructions !== true
        && input.params?.expand_members !== true) return undefined;
    if (!elements.some(element => element.metadata.gatekeeper?.scopeRestrictions)
        || !this.gatekeeper.allowsElementPolicyOverrides()) return undefined;
    return new Set(Object.values(AqlElementType).filter(type =>
      resolveElementPolicy(input.operation, elements, type, this.operations).scopeBlocked));
  }

  private async handleLocalPolicyDenial(action: Omit<OverrideAction, 'portfolio'>, elements: ActiveElement[], handlers: HandlerRegistry) {
    const overrides = handlers.localPolicyOverrides;
    const actor = localOverrideActor(this.contextTracker?.getSessionContext?.());
    if (!overrides || !actor || !isLocalOverrideOperation(action.operation) ||
        !this.gatekeeper.allowsElementPolicyOverrides()) return undefined;
    const portfolio = await this.localOverridePortfolio(handlers);
    if (!portfolio) return undefined;
    const candidate = { ...action, portfolio };
    const rule = resolveOverrideRule(candidate, elements, this.operations);
    if (!rule || !await this.canOverrideLocalPolicy(handlers)) return undefined;
    return overrides.handleDenial(
      actor, structuredClone(candidate), rule, this.resolveCliApprovalLimiter(),
      pending => this.currentOverrideRule(pending, handlers),
    );
  }

  private async currentOverrideRule(action: OverrideAction, handlers: HandlerRegistry) {
    if (!env.DOLLHOUSE_GATEKEEPER_ENABLED || !this.gatekeeper.allowsElementPolicyOverrides() ||
        !await this.canOverrideLocalPolicy(handlers) ||
        await this.localOverridePortfolio(handlers) !== action.portfolio) return undefined;
    const elements = await this.getActiveElements(undefined, handlers);
    return resolveOverrideRule(action, elements, this.operations);
  }

  private async canOverrideLocalPolicy(handlers: HandlerRegistry): Promise<boolean> {
    if (!await handlers.dangerZoneEnforcer?.permitsLocalPolicyOverride()) return false;
    const tokenStore = new ConsoleTokenStore(env.DOLLHOUSE_CONSOLE_TOKEN_FILE);
    return await tokenStore.lookupApprovalEnrollment() === 'enrolled';
  }

  private async localOverridePortfolio(handlers: HandlerRegistry): Promise<string | undefined> {
    try {
      return await realpath(handlers.portfolioManager.getBaseDir());
    } catch {
      return undefined;
    }
  }


  private toActivePolicyElements(rawElements: PolicyElement[], sessionId?: string): ActiveElement[] {
    const activeElements: ActiveElement[] = rawElements.map((el) => ({
      type: el.type,
      name: el.name,
      metadata: {
        name: el.name,
        // Definition members can supply a policy even after separate deactivation.
        ...(el.type === 'ensemble' && Array.isArray(el.metadata.elements) && {
          elements: el.metadata.elements.map(member => ({
            element_type: member?.element_type, element_name: member?.element_name,
          })),
        }),
        description: el.metadata.description as string | undefined,
        gatekeeper: el.metadata.gatekeeper as ActiveElement['metadata']['gatekeeper'] ?? undefined,
        ...this.copyGatekeeperDiagnostics(el.metadata),
      },
    }));

    // Issue #449: Include executing agents with gatekeeper policies
    if (!sessionId) {
      for (const [, agentEntry] of this.executingAgents) {
        activeElements.push({
          type: 'agent',
          name: agentEntry.name,
          executionIdentity: agentEntry.identity,
          metadata: {
            name: agentEntry.name,
            gatekeeper: agentEntry.metadata.gatekeeper as ActiveElement['metadata']['gatekeeper'],
          },
        });
      }
    }

    return activeElements;
  }

  private async getOperationPolicyElements(input: OperationInput, handlers: HandlerRegistry): Promise<{
    elements: ActiveElement[]; recovery?: { type: string; key: string; reason: string };
  }> {
    try {
      return { elements: await this.getActiveElements(undefined, handlers) };
    } catch (cause) {
      if (!(cause instanceof PolicyUnavailableError) || input.operation !== 'deactivate_element') throw cause;
      const report = await handlers.elementCRUD.getActiveElementsForPolicyReport();
      const targetType = resolveInputElementType(input);
      const targetName = input.params?.element_name;
      const isTarget = (failure: { type: string; reference?: string }) => targetType !== undefined &&
        typeof targetName === 'string' && failure.reference === targetName && normalizeMCPAQLElementType(failure.type) === targetType;
      const failedTarget = report.failures.find(isTarget);
      // Exempt from the snapshot requirement for the target record only: any other failure still refuses.
      if (!report.complete && (!failedTarget || report.failures.some(failure => !isTarget(failure)))) {
        requireCompletePolicyReport(report);
      }
      return {
        elements: this.toActivePolicyElements(report.items),
        recovery: failedTarget && targetType !== undefined && typeof targetName === 'string'
          ? { type: targetType, key: targetName, reason: failedTarget.reason } : undefined,
      };
    }
  }

  private recordGatekeeperDecision(decision: GatekeeperDecision): void {
    this.handlers.gatekeeperMetricsTracker?.record({
      allowed: decision.allowed,
      permissionLevel: decision.permissionLevel,
      policySource: decision.policySource,
      confirmationPending: decision.confirmationPending,
    });
  }

  private handleDeniedGatekeeperDecision(
    decision: GatekeeperDecision,
    operation: string,
    endpoint: CRUDEndpoint,
    elementType: string | undefined,
    params: Record<string, unknown> | undefined,
    handlers: HandlerRegistry,
  ): void {
    if (decision.allowed) {
      return;
    }
    if (decision.confirmationPending) {
      this.autoConfirmGatekeeperDecision(decision, operation, endpoint, elementType, params);
      return;
    }

    this.createAgentExecutionHandler(handlers).recordGatekeeperBlock(
      operation,
      elementType,
      (decision.reason as string | undefined) ?? 'Operation blocked by policy',
      decision.permissionLevel,
      decision.sourceIdentity,
    );
    const suggestion = decision.suggestion ? ` Suggestion: ${decision.suggestion}` : '';
    throw new Error(`[Gatekeeper] ${decision.reason}${suggestion}`);
  }

  private autoConfirmGatekeeperDecision(
    decision: GatekeeperDecision,
    operation: string,
    endpoint: CRUDEndpoint,
    elementType: string | undefined,
    params?: Record<string, unknown>
  ): void {
    const confirmLevel = decision.permissionLevel as
      PermissionLevel.CONFIRM_SESSION | PermissionLevel.CONFIRM_SINGLE_USE;
    const riskScore = this.scoreOperationRisk(operation, endpoint, params);

    // Auto-confirm authorizes this dispatch only, even when the dispatch fails.

    const summary = buildOperationSummary(operation, elementType, params, this.operations);
    const scope = elementType ? ' ['.concat(elementType, ']') : '';
    let riskLabel = 'LOW';
    if (riskScore >= 80) {
      riskLabel = 'HIGH';
    } else if (riskScore >= 40) {
      riskLabel = 'MODERATE';
    }
    const logMessage = [
      '[Gatekeeper] Auto-confirmed (', riskLabel, ' risk=', String(riskScore),
      '): ', summary, scope, '. Reason: ', decision.reason,
    ].join('');

    if (confirmLevel === PermissionLevel.CONFIRM_SINGLE_USE) {
      logger.warn(logMessage);
    } else {
      logger.debug(logMessage);
    }
  }

  private blockGatekeeperPolicyEdit(
    decision: GatekeeperDecision,
    operation: string,
    elementType: string | undefined,
    params: Record<string, unknown> | undefined,
    startTime: number
  ): OperationFailure | null {
    const inputObj = params?.input as Record<string, unknown> | undefined;
    const hasGatekeeperField =
      inputObj?.gatekeeper !== undefined ||
      (inputObj?.metadata as Record<string, unknown> | undefined)?.gatekeeper !== undefined;
    const blocked = operation === 'edit_element' &&
      decision.policySource === 'element_policy' &&
      decision.permissionLevel === PermissionLevel.AUTO_APPROVE &&
      hasGatekeeperField;

    if (!blocked) {
      return null;
    }

    logger.warn(`[MCPAQLHandler] Gatekeeper policy edit blocked from element-policy elevation — requires explicit confirmation`, {
      operation,
      elementType,
      policySource: decision.policySource,
    });
    const elementTypeFragment = elementType ? `, element_type: "${elementType}"` : '';
    return this.failure(
      `Editing gatekeeper policies requires explicit user confirmation and cannot be auto-approved by element policies. ` +
      `Use confirm_operation with params { operation: "edit_element"${elementTypeFragment} } to approve, then retry.`,
      startTime
    );
  }

  private logOperationSuccess(
    endpoint: CRUDEndpoint,
    operation: string,
    elementType: string | undefined,
    params: Record<string, unknown> | undefined
  ): void {
    if (endpoint === 'READ') {
      return;
    }
    SecurityMonitor.logSecurityEvent({
      type: 'OPERATION_COMPLETED',
      severity: 'LOW',
      source: `MCPAQLHandler.${endpoint.toLowerCase()}`,
      details: elementType
        ? `${endpoint} '${operation}' completed on ${elementType}`
        : `${endpoint} '${operation}' completed`,
      additionalData: {
        endpoint,
        operation,
        elementType,
        parameterKeys: params ? Object.keys(params) : [],
      }
    });
  }

  private logOperationFailure(
    endpoint: CRUDEndpoint,
    operationName: string,
    message: string,
    isSecurityViolation: boolean,
    error: unknown
  ): void {
    SecurityMonitor.logSecurityEvent({
      type: isSecurityViolation ? 'UPDATE_SECURITY_VIOLATION' : 'OPERATION_FAILED',
      severity: isSecurityViolation ? 'HIGH' : 'MEDIUM',
      source: `MCPAQLHandler.${endpoint.toLowerCase()}`,
      details: `${endpoint} '${operationName}' failed: ${message}`,
      additionalData: { endpoint, operation: operationName, error: message }
    });

    logger.error(`${endpoint} '${operationName}' failed: ${message}`, {
      endpoint,
      operation: operationName,
      error: message,
      stack: error instanceof Error ? error.stack : undefined,
    });
  }

  /**
   * Execute a batch of operations sequentially.
   * Operations are executed in order, and failures do not stop execution.
   *
   * EXECUTION SEMANTICS:
   * - Operations run sequentially (in order)
   * - Each operation is validated independently
   * - Failed operations don't stop the batch
   * - All results are collected and returned
   *
   * @param batch - BatchRequest with array of operations
   * @param endpoint - CRUD endpoint being called
   * @returns BatchResult with all operation results and summary
   */
  private async executeBatch(
    batch: BatchRequest,
    endpoint: CRUDEndpoint
  ): Promise<BatchResult> {
    const normalizedOperations = batch.operations.map(item => parseOperationInput(item));
    if (normalizedOperations.some(item => item !== null &&
      isIntegrationPolicyOperation(item.operation) && this.operations.getIntegrationHandler(item.operation))) {
      return { success: false, results: [],
        summary: { total: batch.operations.length, succeeded: 0, failed: batch.operations.length },
        error: 'Integration operations require individual calls with operation and params; batches are rejected before dispatch.',
        _meta: this.buildMeta(performance.now()) };
    }
    // Issue #221/#543: Reject oversized batches to prevent resource exhaustion
    if (batch.operations.length > SECURITY_LIMITS.MAX_BATCH_OPERATIONS) {
      SecurityMonitor.logSecurityEvent({
        type: 'BATCH_REJECTED',
        severity: 'MEDIUM',
        source: `MCPAQLHandler.${endpoint.toLowerCase()}.batch`,
        details: `Batch of ${batch.operations.length} ops rejected — exceeds limit of ${SECURITY_LIMITS.MAX_BATCH_OPERATIONS}`,
        additionalData: { endpoint, requested: batch.operations.length, limit: SECURITY_LIMITS.MAX_BATCH_OPERATIONS },
      });
      return {
        success: false,
        results: [],
        summary: { total: batch.operations.length, succeeded: 0, failed: batch.operations.length },
        error: `Batch size ${batch.operations.length} exceeds maximum of ${SECURITY_LIMITS.MAX_BATCH_OPERATIONS} operations`,
        _meta: this.buildMeta(performance.now()),
      };
    }

    // Issue #301: Capture start time for batch-level timing metadata
    const startTime = performance.now();
    const results: BatchOperationResult[] = [];
    let succeeded = 0;
    let failed = 0;

    // Operations can depend on earlier mutations; retain sequential dispatch.
    const executeNext = async (i: number): Promise<void> => {
      if (i >= batch.operations.length) return;
      const op = normalizedOperations[i] ?? batch.operations[i];

      // Dispatch the same normalized operation inspected by the batch preflight.
      const result = await this.executeOperation(op, endpoint);

      results.push({
        index: i,
        operation: op.operation,
        result,
      });

      if (result.success) {
        succeeded++;
      } else {
        failed++;
      }
      await executeNext(i + 1);
    };
    await executeNext(0);

    // Log batch completion
    SecurityMonitor.logSecurityEvent({
      type: 'BATCH_COMPLETED',
      severity: 'LOW',
      source: `MCPAQLHandler.${endpoint.toLowerCase()}.batch`,
      details: `Batch of ${batch.operations.length} ops: ${succeeded} succeeded, ${failed} failed`,
      additionalData: {
        endpoint,
        total: batch.operations.length,
        succeeded,
        failed,
        operations: batch.operations.map(op => op.operation),
        failureRate: batch.operations.length > 0 ? Math.round((failed / batch.operations.length) * 100) : 0,
      },
    });

    return {
      success: true,
      results,
      summary: {
        total: batch.operations.length,
        succeeded,
        failed,
      },
      _meta: this.buildMeta(startTime),
    };
  }

  private requestHandlers(view?: MemoryCallerView, blockedInstructionTypes?: ReadonlySet<string>): HandlerRegistry {
    const base = view?.handlers ?? this.fixedHandlers;
    return blockedInstructionTypes ? { ...base, blockedInstructionTypes } : base;
  }

  /**
   * Dispatch a handler reference to the actual handler method.
   *
   * Handler reference format: "Module.method"
   * Examples:
   * - "ElementCRUD.create" → this.handlers.elementCRUD.createElement(...)
   * - "Memory.addEntry" → this.handlers.memoryManager.addEntry(...)
   * - "Agent.execute" → this.handlers.agentManager.executeAgent(...)
   *
   * DISPATCH STRATEGY (Issue #247):
   * 1. Check if operation is schema-driven → use SchemaDispatcher
   * 2. Otherwise fall through to legacy module-based dispatch
   *
   * Schema-driven operations benefit from:
   * - Declarative configuration (no switch statements)
   * - Auto-generated parameter validation
   * - Single source of truth for operation metadata
   *
   * @param handlerRef - Handler reference in "Module.method" format
   * @param input - Validated operation input
   * @returns Promise resolving to operation-specific data
   * @throws Error if handler reference is unknown or method fails
   */
  private async dispatch(
    handlerRef: string,
    input: OperationInput,
    context?: IntegrationInvocationContext,
    view?: MemoryCallerView,
    blockedInstructionTypes?: ReadonlySet<string>,
  ): Promise<unknown> {
    view?.operation.assertCurrent();
    const handlers = this.requestHandlers(view, blockedInstructionTypes);
    const [module, method] = handlerRef.split('.');
    if (!view) return this.dispatchInView(handlerRef,input,context,view,handlers);
    if (module === 'Agent') {
      throw new Error('Tenant-bound agent memory composition is required');
    }
    if (module === 'EnhancedIndex') {
      const handler = handlers.enhancedIndexHandler;
      if (!(handler instanceof EnhancedIndexHandler)) throw new Error('Tenant-bound portfolio/index memory composition is required');
      return handler.withCapturedMemoryOperation(this.memoryProvider!,view.operation,bound =>
        this.dispatchInView(handlerRef,input,context,view,{...handlers,enhancedIndexHandler:bound}));
    }
    if (module === 'Collection') {
      const handler = handlers.collectionHandler;
      if (!(handler instanceof CollectionHandler)) throw new Error('Tenant-bound collection composition required');
      return handler.withCapturedMemoryOperation(this.memoryProvider!,view.operation,bound =>
        this.dispatchInView(handlerRef,input,context,view,{...handlers,collectionHandler:bound}));
    }
    if (module === 'Portfolio' && method === 'elementManager') {
        const handler = handlers.syncHandler;
        if (!(handler instanceof SyncHandler)) throw new Error('Tenant-bound sync composition required');
        return handler.withCapturedMemoryOperation(this.memoryProvider!,view.operation,bound =>
          this.dispatchInView(handlerRef,input,context,view,{...handlers,syncHandler:bound}));
    }
    if (module === 'Portfolio') {
      const handler = handlers.portfolioHandler;
      if (!(handler instanceof PortfolioHandler)) throw new Error('Tenant-bound portfolio composition required');
      return handler.withCapturedMemoryOperation(this.memoryProvider!,view.operation,bound =>
        this.dispatchInView(handlerRef,input,context,view,{...handlers,portfolioHandler:bound}));
    }

    return this.dispatchInView(handlerRef,input,context,view,handlers);
  }

  private async dispatchInView(handlerRef:string,input:OperationInput,context:IntegrationInvocationContext|undefined,
    view:MemoryCallerView|undefined,handlers:HandlerRegistry):Promise<unknown> {
    view?.operation.assertCurrent();
    const {operation,params}=input;
    const [module,method]=handlerRef.split('.');

    // Issue #247: Schema-driven dispatch for configured operations
    // This eliminates the need for manual switch statements
    // Issue #251: Pass full input for operations needing elementType resolution
    if (SchemaDispatcher.canDispatch(operation, this.operations)) {
      return SchemaDispatcher.dispatch(
        operation,
        params || {},
        handlers,
        input,
        this.operations,
        context
      );
    }

    // Legacy module-based dispatch for complex operations
    const p = params as Record<string, unknown>;
    const dispatchers: Record<string, () => unknown> = {
      ElementCRUD: () => view ? new ElementCRUDDispatcher(handlers).dispatch(method, input) : this.dispatchElementCRUD(method, input),
      Memory: () => view ? view.saves.dispatch(method, p, view.operation.assertCurrent) : this.dispatchMemory(method, p),
      Agent: () => this.dispatchAgent(method, p),
      Template: () => this.dispatchTemplate(method, p),
      Activation: () => this.dispatchActivation(method, input, handlers),
      Search: () => view ? new SearchHandler(handlers).dispatch(method, input) : this.dispatchSearch(method, input),
      Introspection: () => this.dispatchIntrospection(method, p),
      Collection: () => this.dispatchCollection(method, p, handlers),
      Portfolio: () => this.dispatchPortfolio(method, p, handlers),
      Auth: () => this.dispatchAuth(method, p),
      Config: () => this.dispatchConfig(method, p),
      EnhancedIndex: () => this.dispatchEnhancedIndex(method, p, handlers),
      Persona: () => this.dispatchPersona(method, p),
      Execute: () => view ? this.createAgentExecutionHandler(handlers).dispatch(method, p) : this.dispatchExecute(method, p),
      Gatekeeper: () => view ? this.createGatekeeperHandler(handlers).dispatch(method, p) : this.dispatchGatekeeper(method, p),
      Logging: () => this.dispatchLogging(method, p),
      Metrics: () => this.dispatchMetrics(method, p),
      Browser: () => this.dispatchBrowser(method, p),
    };
    const dispatcher = dispatchers[module] as (() => unknown) | undefined;
    if (!dispatcher) {
      throw new Error(`Unknown handler module: ${module}`);
    }
    return dispatcher();
  }

  /**
   * Dispatch ElementCRUD operations to ElementCRUDHandler
   */
  private async dispatchElementCRUD(
    method: string,
    input: OperationInput
  ): Promise<unknown> {
    return this.requireOrdinary(this.elementCRUDDispatcher).dispatch(method, input);
  }

  async dispose(): Promise<void> {
    if (this.memoryProvider) {
      await visitSequentially(this.tenantSaveHandlers.values(), saves => saves.dispose());
    } else await this.requireOrdinary(this.memorySaveHandler).dispose();
  }

  async flushPendingSaves(): Promise<void> {
    if (this.memoryProvider) {
      await visitSequentially(this.tenantSaveHandlers.values(), saves => saves.flushPendingSaves());
    } else await this.requireOrdinary(this.memorySaveHandler).flushPendingSaves();
  }

  private get saveFrequencyCounters(): Map<string, unknown> {
    if (this.memoryProvider) throw new Error('Selected memory save owner required');
    return this.requireOrdinary(this.memorySaveHandler).getSaveFrequencyCountersForTesting();
  }

  private trackSaveFrequency(memoryName: string): void {
    if (this.memoryProvider) throw new Error('Selected memory save owner required');
    this.requireOrdinary(this.memorySaveHandler).trackSaveFrequencyForTesting(memoryName);
  }

  private async dispatchMemory(
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    return this.requireOrdinary(this.memorySaveHandler).dispatch(method, params);
  }

  /**
   * Dispatch Agent operations to AgentManager
   */
  private async dispatchAgent(
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const manager = this.handlers.agentManager;
    // Issue #290: Use element_name parameter
    // Issue #323: Validate parameter before use
    const agentName = validateRequiredString(
      params,
      'element_name',
      'the name of the agent to execute'
    );

    if (method === 'execute') {
      return manager.executeAgent(
        agentName,
        params.parameters as Record<string, unknown>
      );
    }
    throw new Error(`Unknown Agent method: ${method}`);
  }

  /**
   * Dispatch Template operations to TemplateRenderer
   */
  private async dispatchTemplate(
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const renderer = this.handlers.templateRenderer;
    // Issue #290: Use element_name parameter
    // Issue #323: Validate parameter before use
    const templateName = validateRequiredString(
      params,
      'element_name',
      'the name of the template to render'
    );

    if (method === 'render') {
      return renderer.render(
        templateName,
        params.variables as Record<string, unknown>,
        params.section as 'template' | 'style' | 'script' | undefined,
        params.all_sections as boolean | undefined
      );
    }
    throw new Error(`Unknown Template method: ${method}`);
  }

  /**
   * Dispatch Activation operations (cross-cutting concern)
   */
  private async dispatchActivation(
    method: string,
    input: OperationInput,
    handlers: HandlerRegistry = this.fixedHandlers,
  ): Promise<unknown> {
    const p = input.params ?? {};
    const handler = handlers.elementCRUD;
    const type = resolveInputElementType(input) || (p.element_type as string | undefined);
    if (method === 'getActive') {
      if (p.include_instructions !== undefined && typeof p.include_instructions !== 'boolean') {
        throw new Error("Parameter 'include_instructions' must be a boolean");
      }
      return p.include_instructions ? handler.getActiveElements(type, { blockedTypes: handlers.blockedInstructionTypes }) : handler.getActiveElements(type);
    }

    const name = validateRequiredString(p, 'element_name', 'the name of the element to activate/deactivate');
    if (!type || typeof type !== 'string' || type.trim() === '') {
      throw new Error(
        "Missing required parameter 'element_type'. Expected: string (persona, skill, template, agent, memory, or ensemble)"
      );
    }

    if (method === 'deactivate') return handler.deactivateElement(name, type);
    if (method !== 'activate') throw new Error(`Unknown Activation method: ${method}`);
    if (p.expand_members !== undefined && typeof p.expand_members !== 'boolean') {
      throw new Error("Parameter 'expand_members' must be a boolean");
    }
    const context = p.context as Record<string, unknown> | undefined;
    return p.expand_members
      ? handler.activateElement(name, type, context, { blockedTypes: handlers.blockedInstructionTypes })
      : handler.activateElement(name, type, context);
  }

  /**
   * Dispatch Search operations to ElementQueryService
   */
  private async dispatchSearch(
    method: string,
    input: OperationInput
  ): Promise<unknown> {
    return this.requireOrdinary(this.searchHandler).dispatch(method, input);
  }

  // NOTE: Unified Search operations (Issue #243) are now schema-driven.
  // The 'search' operation uses the 'searchParams' normalizer in OperationSchema.ts.
  // See: SearchParamsNormalizer for scope/pagination/sort/filter transformation.

  /**
   * Dispatch Introspection operations to IntrospectionResolver
   */
  private dispatchIntrospection(
    method: string,
    params: Record<string, unknown>
  ): unknown {
    if (method === 'resolve') {
      return IntrospectionResolver.resolve(params, this.operations);
    }
    throw new Error(`Unknown Introspection method: ${method}`);
  }

  // ============================================================================
  // MCP-AQL Extension Dispatch Methods (Issue #241)
  // ============================================================================

  /**
   * Dispatch Collection operations to CollectionHandler
   */
  private async dispatchCollection(
    method: string,
    params: Record<string, unknown>,
    handlers: HandlerRegistry,
  ): Promise<unknown> {
    const handler = handlers.collectionHandler;
    if (!handler) {
      throw new Error('Collection operations not available: CollectionHandler not configured');
    }

    switch (method) {
      case 'browse':
        return handler.browseCollection(
          params.section as string | undefined,
          params.type as string | undefined
        );

      case 'search':
        return handler.searchCollection(params.query as string);

      case 'searchEnhanced':
        return handler.searchCollectionEnhanced(params.query as string, params);

      case 'getContent':
        return handler.getCollectionContent(params.path as string);

      case 'getCacheHealth':
        return handler.getCollectionCacheHealth();

      case 'install':
        return handler.installContent(params.path as string);

      case 'submit':
        return handler.submitContent(params.content as string);

      default:
        throw new Error(`Unknown Collection method: ${method}`);
    }
  }

  /**
   * Dispatch Portfolio operations to PortfolioHandler
   */
  private async dispatchPortfolio(
    method: string,
    params: Record<string, unknown>,
    handlers: HandlerRegistry,
  ): Promise<unknown> {
    const handler = handlers.portfolioHandler;
    if (!handler) {
      throw new Error('Portfolio operations not available: PortfolioHandler not configured');
    }

    switch (method) {
      case 'status':
        return handler.portfolioStatus(params.username as string | undefined);

      case 'init':
        return handler.initPortfolio({
          repositoryName: params.repository_name as string | undefined,
          private: params.private as boolean | undefined,
          description: params.description as string | undefined,
        });

      case 'config':
        return handler.portfolioConfig({
          autoSync: params.auto_sync as boolean | undefined,
          defaultVisibility: params.default_visibility as string | undefined,
          autoSubmit: params.auto_submit as boolean | undefined,
          repositoryName: params.repository_name as string | undefined,
        });

      case 'sync':
        return handler.syncPortfolio({
          direction: (params.direction as string) || 'push',
          mode: params.mode as string | undefined,
          force: params.force as boolean || false,
          dryRun: params.dry_run as boolean || false,
          confirmDeletions: params.confirm_deletions as boolean | undefined,
        });

      case 'search':
        return handler.searchPortfolio({
          query: params.query as string,
          elementType: params.type as string | undefined,
          fuzzyMatch: params.fuzzy_match as boolean | undefined,
          maxResults: params.max_results as number | undefined,
          includeKeywords: params.include_keywords as boolean | undefined,
          includeTags: params.include_tags as boolean | undefined,
          includeTriggers: params.include_triggers as boolean | undefined,
          includeDescriptions: params.include_descriptions as boolean | undefined,
        });

      case 'searchAll':
        return handler.searchAll({
          query: params.query as string,
          sources: params.sources as string[] | undefined,
          elementType: params.type as string | undefined,
          page: params.page as number | undefined,
          pageSize: params.page_size as number | undefined,
          sortBy: params.sort_by as string | undefined,
        });

      case 'elementManager': {
        const syncHandler = handlers.syncHandler;
        if (!syncHandler) {
          throw new Error('Portfolio element manager not available: SyncHandler not configured');
        }
        return syncHandler.handleSyncOperation({
          operation: params.operation as 'list-remote' | 'download' | 'upload' | 'compare',
          element_name: params.element_name as string | undefined,
          element_type: params.element_type as ElementType | undefined,
          filter: params.filter as { type?: ElementType; author?: string; updated_after?: string } | undefined,
          options: params.options as { force?: boolean; dry_run?: boolean; include_private?: boolean } | undefined,
        });
      }

      default:
        throw new Error(`Unknown Portfolio method: ${method}`);
    }
  }

  /**
   * Dispatch Auth operations to GitHubAuthHandler
   */
  private async dispatchAuth(
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const handler = this.handlers.authHandler;
    if (!handler) {
      throw new Error('Auth operations not available: GitHubAuthHandler not configured');
    }

    switch (method) {
      case 'setup':
        return handler.setupGitHubAuth();

      case 'check':
        return handler.checkGitHubAuth();

      case 'clear':
        return handler.clearGitHubAuth();

      case 'configureOAuth':
        return handler.configureOAuth(params.client_id as string | undefined);

      case 'oauthHelperStatus':
        return handler.getOAuthHelperStatus(params.verbose as boolean | undefined);

      default:
        throw new Error(`Unknown Auth method: ${method}`);
    }
  }

  /**
   * Dispatch Config operations to ConfigHandler and BuildInfoService
   */
  private async dispatchConfig(
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    return this.configDispatcher.dispatch(method, params);
  }

  /**
   * Dispatch EnhancedIndex operations to EnhancedIndexHandler
   */
  private async dispatchEnhancedIndex(
    method: string,
    params: Record<string, unknown>,
    handlers:HandlerRegistry = this.fixedHandlers,
  ): Promise<unknown> {
    const handler = handlers.enhancedIndexHandler;
    if (!handler) {
      throw new Error('EnhancedIndex operations not available: EnhancedIndexHandler not configured');
    }

    switch (method) {
      case 'findSimilar':
        return handler.findSimilarElements({
          elementName: params.element_name as string,
          elementType: params.element_type as string | undefined,
          limit: (params.limit as number | undefined) ?? 10,
          threshold: (params.threshold as number | undefined) ?? 0.5,
        });

      case 'getRelationships':
        return handler.getElementRelationships({
          elementName: params.element_name as string,
          elementType: params.element_type as string | undefined,
          relationshipTypes: params.relationship_types as string[] | undefined,
        });

      case 'searchByVerb':
        return handler.searchByVerb({
          verb: params.verb as string,
          limit: (params.limit as number | undefined) ?? 20,
        });

      case 'getStats':
        return handler.getRelationshipStats();

      default:
        throw new Error(`Unknown EnhancedIndex method: ${method}`);
    }
  }

  /**
   * Dispatch Persona operations to PersonaHandler
   */
  private async dispatchPersona(
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    const handler = this.handlers.personaHandler;
    if (!handler) {
      throw new Error('Persona operations not available: PersonaHandler not configured');
    }

    if (method === 'import') {
      // Issue #323: Validate source parameter before use
      const source = validateRequiredString(
        params,
        'source',
        'URL or file path to import persona from'
      );
      return handler.importPersona(source, params.overwrite as boolean | undefined, 'typed');
    }
    throw new Error(`Unknown Persona method: ${method}`);
  }

  private challengeIsForDeadlockRelief(challenge: { reason: string } | undefined): boolean {
    return typeof challenge?.reason === 'string' && challenge.reason.startsWith(DEADLOCK_RELIEF_REASON);
  }

  private reserveDeadlockReliefRequest(): void {
    this.checkDeadlockReliefVerificationLimit(
      'challenge issuance',
      'MCPAQLHandler.issueDeadlockReliefChallenge',
    );
    const issuanceLimiter = this.resolveDeadlockReliefIssuanceLimiter();
    const issuanceStatus = issuanceLimiter.tryConsume();
    if (!issuanceStatus.allowed) {
      this.verificationMetrics.recordRateLimited();
      SecurityMonitor.logSecurityEvent({
        type: 'RATE_LIMIT_EXCEEDED',
        severity: 'HIGH',
        source: 'MCPAQLHandler.issueDeadlockReliefChallenge',
        details: 'Deadlock relief challenge issuance rate-limited',
        additionalData: {
          sessionId: this.gatekeeper.sessionId,
          retryAfterMs: issuanceStatus.retryAfterMs,
          remainingTokens: issuanceStatus.remainingTokens,
          resetTime: issuanceStatus.resetTime.toISOString(),
        },
      });
      throw new VerificationError(
        GatekeeperErrorCode.VERIFICATION_FAILED,
        'Too many deadlock relief challenges requested. Please wait before requesting another code.',
      );
    }
  }

  private issueDeadlockReliefChallenge(): {
    pending: true;
    challenge_id: string;
    message: string;
    warning: string;
  } {
    const store = this.handlers.verificationStore;
    if (!store) {
      throw new Error('Verification system not available. Ensure the server is properly configured.');
    }
    this.reserveDeadlockReliefRequest();
    const challengeId = randomUUID();
    const code = generateDisplayCode();
    store.set(challengeId, {
      code,
      expiresAt: Date.now() + DEADLOCK_RELIEF_TIMEOUT_MS,
      reason: DEADLOCK_RELIEF_REASON,
    });

    this.handlers.verificationNotifier?.showCode(code, DEADLOCK_RELIEF_DIALOG_REASON);

    SecurityMonitor.logSecurityEvent({
      type: 'DANGER_ZONE_TRIGGERED',
      severity: 'MEDIUM',
      source: 'MCPAQLHandler.issueDeadlockReliefChallenge',
      details: `Deadlock relief challenge issued for session ${this.gatekeeper.sessionId}`,
      additionalData: {
        challengeId,
        sessionId: this.gatekeeper.sessionId,
      },
    });

    return {
      pending: true,
      challenge_id: challengeId,
      message: 'Deadlock relief requires human confirmation. A verification code has been displayed to the user.',
      warning: 'Completing this flow will deactivate all active elements for the current session and clear persisted activation state.',
    };
  }

  private async completeDeadlockRelief(challengeId: string, code: string, handlers: HandlerRegistry = this.fixedHandlers) {
    this.verificationMetrics.recordAttempt();
    const attemptTimestamp = Date.now();
    this.checkDeadlockReliefVerificationLimit(
      'challenge completion',
      'MCPAQLHandler.completeDeadlockRelief',
    );

    const store = this.handlers.verificationStore;
    if (!store) {
      throw new VerificationError(
        GatekeeperErrorCode.VERIFICATION_FAILED,
        'Verification system not available. Ensure the server is properly configured.',
      );
    }

    try {
      validateChallengeIdFormat(challengeId);
    } catch (error) {
      this.verificationMetrics.recordInvalidFormat();
      this.recordDeadlockReliefRejectedAttempt('invalid_format');
      throw error;
    }

    const challenge = store.get(challengeId);
    if (!challenge) {
      this.verificationMetrics.recordExpired();
      this.recordDeadlockReliefRejectedAttempt('expired_or_not_found');
      throw new VerificationError(
        GatekeeperErrorCode.VERIFICATION_TIMEOUT,
        'Deadlock relief challenge not found. It may have expired or already been used. Retry release_deadlock to receive a new code.',
      );
    }

    if (!this.challengeIsForDeadlockRelief(challenge)) {
      this.recordDeadlockReliefRejectedAttempt('wrong_challenge_type');
      throw new VerificationError(
        GatekeeperErrorCode.VERIFICATION_FAILED,
        'This challenge is not for deadlock relief. Use the matching verification flow for the requested operation.',
      );
    }

    const valid = store.verify(challengeId, code);
    if (!valid) {
      this.verificationMetrics.recordFailure();
      this.recordDeadlockReliefRejectedAttempt('wrong_code');
      throw new VerificationError(
        GatekeeperErrorCode.VERIFICATION_FAILED,
        'Verification failed: incorrect code. The code has been consumed (one-time use). Retry release_deadlock to receive a new code.',
      );
    }

    const verifyDurationMs = attemptTimestamp - (challenge.expiresAt - DEADLOCK_RELIEF_TIMEOUT_MS);
    this.verificationMetrics.recordSuccess(verifyDurationMs > 0 ? verifyDurationMs : undefined);

    return this.performDeadlockRelief(challengeId, handlers);
  }

  private async performDeadlockRelief(challengeId: string, handlers: HandlerRegistry) {
    const reset = await handlers.elementCRUD.releaseDeadlock();

    SecurityMonitor.logSecurityEvent({
      type: 'VERIFICATION_SUCCEEDED',
      severity: 'MEDIUM',
      source: 'MCPAQLHandler.completeDeadlockRelief',
      details: `Deadlock relief completed for session ${this.gatekeeper.sessionId}`,
      additionalData: {
        challengeId,
        sessionId: this.gatekeeper.sessionId,
        deactivatedCount: reset.deactivated.length,
        failedCount: reset.failed.length,
      },
    });

    const snapshotSuffix = reset.snapshotFile
      ? ` A recovery snapshot was saved to ${reset.snapshotFile}.`
      : '';
    const message = reset.failed.length > 0
      ? `Deadlock relief completed with ${reset.failed.length} deactivation failure(s). Review the failed list, likely deadlock cause, and recovery snapshot before reactivating elements.`
      : `Deadlock relief completed. All active elements for this session were deactivated and persisted activation state was cleared.${snapshotSuffix}`;

    return {
      released: true as const,
      challenge_id: challengeId,
      ...reset,
      message,
    };
  }

  private checkDeadlockReliefVerificationLimit(context: string, source: string): void {
    if (!this.resolveVerificationRateLimiter().isLimited()) {
      return;
    }
    this.verificationMetrics.recordRateLimited();
    SecurityMonitor.logSecurityEvent({
      type: 'VERIFICATION_FAILED',
      severity: 'HIGH',
      source,
      details: `Deadlock relief verification rate-limited (${context})`,
      additionalData: {
        sessionId: this.gatekeeper.sessionId,
        reason: 'rate_limited',
      },
    });
    throw new VerificationError(
      GatekeeperErrorCode.VERIFICATION_FAILED,
      'Too many failed verification attempts. Please wait before trying deadlock relief again.',
    );
  }

  private recordDeadlockReliefRejectedAttempt(reason: string): void {
    const rateLimitExceeded = this.resolveVerificationRateLimiter().recordFailure();
    SecurityMonitor.logSecurityEvent({
      type: 'VERIFICATION_FAILED',
      severity: 'HIGH',
      source: 'MCPAQLHandler.completeDeadlockRelief',
      details: `Deadlock relief verification failed (${reason})`,
      additionalData: {
        sessionId: this.gatekeeper.sessionId,
        reason,
        rateLimitExceeded,
      },
    });
  }

  /**
   * Dispatch Gatekeeper operations for confirmation management.
   *
   * Issue #452: Handles the confirm_operation flow where users approve
   * operations that require confirmation per Gatekeeper policy.
   *
   * Flow:
   * 1. Gatekeeper.enforce() returns confirmationPending: true
   * 2. LLM calls confirm_operation with the operation name
   * 3. This method records the confirmation in the session
   * 4. LLM retries the original operation, which now passes via Layer 3
   */
  private async dispatchGatekeeper(
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    return this.requireOrdinary(this.gatekeeperHandler).dispatch(method, params);
  }

  /**
   * Dispatch Logging operations (Issue #528 - CRUDE migration)
   *
   * Routes query_logs through the unified CRUDE pipeline instead of
   * a standalone MCP tool, providing operation routing, gatekeeper
   * policy enforcement, and structured response format.
   */
  private dispatchLogging(
    method: string,
    params: Record<string, unknown>
  ): unknown {
    if (!this.handlers.memorySink) {
      throw new Error('MemoryLogSink not available — logging query requires memory sink');
    }

    if (method === 'query') {
      const options = validateLogQueryParams(params);
      // Session-scoped log filtering: auto-inject the calling session's ID
      // when no explicit sessionId is provided, and reject cross-session
      // queries when a session context is active.
      const callerSessionId = this.contextTracker?.getSessionContext?.()?.sessionId;
      if (callerSessionId) {
        // Enforce session boundary — callers cannot read other sessions' logs
        if (options.sessionId && options.sessionId !== callerSessionId) {
          throw new Error('Cannot query logs for a different session');
        }
        options.sessionId = callerSessionId;
      }
      const result = this.handlers.memorySink.query(options);
      return { _type: 'LogQueryResult', ...result };
    }
    throw new Error(`Unknown Logging method: ${method}`);
  }

  /**
   * Dispatch Metrics operations.
   *
   * Routes query_metrics through the unified CRUDE pipeline, providing
   * operation routing, gatekeeper policy enforcement, and structured response format.
   *
   * Note: Metrics are server-global (CPU, memory, cache hit rates, operation
   * counts) and are not session-scoped. All sessions can view all metrics.
   * This is intentional for operational monitoring in single-operator deployments.
   */
  private dispatchMetrics(
    method: string,
    params: Record<string, unknown>
  ): unknown {
    if (!this.handlers.metricsSink) {
      return {
        _type: 'MetricQueryResult',
        snapshots: [],
        total: 0,
        hasMore: false,
        message: 'Metrics collection is not enabled. Set DOLLHOUSE_METRICS_ENABLED=true to activate.',
      };
    }

    if (method === 'query') {
      const options = validateMetricQueryParams(params);
      const result = this.handlers.metricsSink.query(options);
      return { _type: 'MetricQueryResult', ...result };
    }
    throw new Error(`Unknown Metrics method: ${method}`);
  }

  /**
   * Extract URL query parameters from operation params.
   * Serializes all params except 'tab' as string key-value pairs.
   * @see Issue #1765 - URL parameter support for portfolio browser
   */
  private static extractUrlParams(params: Record<string, unknown>): Record<string, string> | undefined {
    const urlParams: Record<string, string> = {};
    for (const [key, value] of Object.entries(params)) {
      if (key === 'tab' || value === undefined || value === null || value === '') continue;
      urlParams[key] = MCPAQLHandler.serializeParamValue(value);
    }
    return Object.keys(urlParams).length > 0 ? urlParams : undefined;
  }

  /** Serialize a param value to a URL-safe string. */
  private static serializeParamValue(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return value.toString();
    return JSON.stringify(value);
  }

  /**
   * Dispatch Browser operations.
   *
   * Starts the portfolio web server (if not running) and opens the
   * system browser. Returns the URL and any warnings if the browser
   * could not be opened automatically.
   *
   * @param method - The browser method to dispatch ('open')
   * @returns MCP response with URL and optional warning
   * @see Issue #774
   */
  private async dispatchBrowser(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (method !== 'open') {
      throw new Error(`Unknown Browser method: ${method}`);
    }

    const { openPortfolioBrowser } = await import('../../web/server.js');
    const portfolioDir = this.handlers.portfolioManager.getBaseDir();

    const tab = typeof params?.tab === 'string' ? params.tab : undefined;
    const urlParams = params ? MCPAQLHandler.extractUrlParams(params) : undefined;

    // Issue #796: Pass MCPAQLHandler to web server for gateway routing.
    // Issue #1850: Pass sinks so fallback server has full console functionality.
    const result = await openPortfolioBrowser({
      portfolioDir,
      mcpAqlHandler: this,
      tab,
      urlParams,
      memorySink: this.handlers.memorySink,
      metricsSink: this.handlers.metricsSink,
    });

    const status = result.alreadyRunning ? 'already running' : 'started';
    const browserStatus = result.browserOpened ? 'opened' : 'could not open automatically';
    const warning = result.warning ? `\n\n⚠️ ${result.warning}` : '';
    const tabNote = tab ? ` (${tab} tab)` : '';

    return {
      content: [{
        type: 'text',
        text: `Portfolio browser ${status} at ${result.url}${tabNote} — browser ${browserStatus}${warning}`,
      }],
    };
  }

  /**
   * Look up the CRUDE endpoint for a given operation name.
   * Used by dispatchGatekeeper to determine the correct endpoint context.
   */
  private getEndpointForOperation(operation: string): CRUDEndpoint {
    const route = this.operations.getRoute(operation);
    if (!route) {
      throw new Error(`Unknown operation: ${operation}`);
    }
    return route.endpoint;
  }

  /**
   * Score the risk of an MCP-AQL operation for auto-confirm audit trails.
   *
   * Returns a score from 0-100 based on operation characteristics:
   * - DELETE endpoint operations: base 80 (destructive, data loss)
   * - EXECUTE endpoint operations: base 60 (unpredictable side effects)
   * - UPDATE endpoint operations: base 40 (modifies existing data)
   * - CREATE endpoint operations: base 20 (additive, low risk)
   *
   * Modifiers:
   * - Operations with canBeElevated: false get +10 (structurally dangerous)
   * - Operations targeting gatekeeper fields get +10 (privilege escalation vector)
   *
   * @param operation - The operation name
   * @param endpoint - The CRUDE endpoint
   * @param params - Operation parameters (for field inspection)
   * @returns Risk score 0-100
   */
  private scoreOperationRisk(
    operation: string,
    endpoint: string,
    params?: Record<string, unknown>
  ): number {
    // Base score by endpoint type
    const baseScores: Record<string, number> = {
      DELETE: 80,
      EXECUTE: 60,
      UPDATE: 40,
      CREATE: 20,
      READ: 0,
    };
    let score = baseScores[endpoint] ?? 40;

    // Modifier: non-elevatable operations are structurally more dangerous
    if (!canOperationBeElevated(operation)) {
      score += 10;
    }

    // Modifier: operations targeting gatekeeper fields (privilege escalation vector)
    if (params && operation === 'edit_element') {
      const inputObj = params.input as Record<string, unknown> | undefined;
      if (inputObj?.gatekeeper !== undefined ||
          (inputObj?.metadata as Record<string, unknown> | undefined)?.gatekeeper !== undefined) {
        score += 10;
      }
    }

    return Math.min(score, 100);
  }

  /**
   * Dispatch Execute operations for execution lifecycle management (Issue #244)
   *
   * Execute operations handle runtime state of executable elements:
   * - execute: Start a new execution
   * - getState: Query current execution state
   * - updateState: Record progress, findings, step completion
   * - complete: Signal successful completion
   * - continue: Resume from saved state
   * - abort: Cancel an ongoing execution
   *
   * These operations are non-idempotent by nature (unlike CRUD operations).
   * Currently routes to AgentManager, but designed for future extensibility
   * to workflows, pipelines, and other executable element types.
   */
  private async dispatchExecute(
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    return this.requireOrdinary(this.agentExecutionHandler).dispatch(method, params);
  }

  /**
   * Get the current correlation ID from the underlying ContextTracker.
   * Exposed for use by UnifiedEndpoint and other wrappers.
   * Issue #301.
   */
  getCorrelationId(): string | undefined {
    return this.contextTracker?.getCorrelationId();
  }

  // ============================================================================
  // Result Helper Methods
  // ============================================================================

  /**
   * Build response metadata with correlation ID and timing.
   * Issue #301: Request IDs and distributed tracing support.
   */
  private buildMeta(startTime: number): ResponseMeta {
    return {
      requestId: this.contextTracker?.getCorrelationId() ?? 'unknown',
      durationMs: Number.parseFloat((performance.now() - startTime).toFixed(2)),
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Create a successful operation result
   */
  private success(data: unknown, startTime: number): OperationSuccess {
    return {
      success: true,
      data,
      _meta: this.buildMeta(startTime),
    };
  }

  /**
   * Create a failed operation result
   */
  private failure(error: string, startTime: number): OperationFailure {
    return {
      success: false,
      error,
      _meta: this.buildMeta(startTime),
    };
  }

  private static readonly IDENTITY_EXEMPT_OPS = new Set([
    'set_user_identity', 'get_user_identity', 'clear_user_identity',
    'confirm_operation', 'verify_challenge', 'approve_cli_permission',
    'introspect', 'get_build_info', 'get_logs',
  ]);

  private checkOperationIdentity(operation: string): string | null {
    return this.requiresIdentityCheck(operation) ? this.checkHttpIdentity() : null;
  }

  private requiresIdentityCheck(operation: string): boolean {
    // Let route validation reject unavailable operations before identity handling.
    if (!this.operations.getRoute(operation)) return false;
    // Integration discovery owns its identity checks through the authorized catalog.
    if (this.operations.getIntegrationHandler(operation)) return false;
    if (MCPAQLHandler.IDENTITY_EXEMPT_OPS.has(operation)) return false;
    if (!this.handlers.isDbMode) return false;
    // DOLLHOUSE_USER set = operator established identity at startup
    if (process.env.DOLLHOUSE_USER?.trim()) return false;
    const session = this.contextTracker?.getSessionContext?.();
    if (!session) return false;
    // Per-session DB override from future auth
    const state = this.handlers.activationRegistry?.get(session.sessionId);
    if (state?.dbUserId) return false;
    return true;
  }

  private checkHttpIdentity(): string | null {
    return 'No user identity set. Set the DOLLHOUSE_USER environment variable ' +
      'when starting the server to establish your identity. ' +
      'Example: DOLLHOUSE_USER=your-name node dist/index.js';
  }

}
