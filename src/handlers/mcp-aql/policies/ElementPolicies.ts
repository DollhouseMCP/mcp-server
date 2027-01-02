import { resolveOperationName } from '../OperationRouter.js';
import { retiredNotices } from './RetiredTools.js';
/**
 * Element Policies
 *
 * Handles element-based access control for the Gatekeeper.
 * Allows ANY DollhouseMCP element to define policies in its metadata
 * that override or restrict the default operation policies.
 *
 * Policy Resolution Order:
 * 1. Active element deny list (highest priority - blocks operation)
 * 2. Active element confirm list (requires confirmation)
 * 3. Active element allow list (auto-approves)
 * 4. Operation default permission (fallback)
 */

import { formatOperationCall } from '../../../utils/operationCall.js';
import { type OperationRegistry } from '../OperationRegistry.js';
import {
  PermissionLevel,
  type ElementGatekeeperPolicy,
  type CliApprovalPolicy,
  type GatekeeperDecision,
  GatekeeperErrorCode,
} from '../GatekeeperTypes.js';
import { getDefaultPermissionLevel, canOperationBeElevated, getOperationPolicy } from './OperationPolicies.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { logger } from '../../../utils/logger.js';
import { MAX_GLOB_PATTERN_LENGTH } from '../../../utils/patternMatcher.js';
import type { PersistedActivationIdentity } from '../../../state/IActivationStateStore.js';

/**
 * Metadata structure for elements with Gatekeeper policies.
 * The 'gatekeeper' field is optional and contains policy definitions.
 */
export interface ElementMetadataWithPolicy {
  name: string;
  description?: string;
  gatekeeper?: ElementGatekeeperPolicy;
  [key: string]: unknown;
}

/**
 * Active element for policy evaluation.
 * Represents an element currently active in the session.
 */
export interface ActiveElement {
  type: string;
  name: string;
  metadata: ElementMetadataWithPolicy;
  executionIdentity?: PersistedActivationIdentity;
  /** Rule-free owners from this session's live snapshot, for standalone deactivation only. */
  recoveryOwners?: ActiveElement[];
}

export interface GatekeeperPolicyDiagnostics {
  valid: false;
  enforceable: false;
  message: string;
}

/**
 * Result of element policy resolution.
 * Contains the effective permission level and policy source.
 */
export interface ElementPolicyResult {
  /** Effective permission level after element policy application */
  permissionLevel: PermissionLevel;
  /** Which element's policy determined this result */
  sourceElement?: string;
  /** Durable source identity when the policy belongs to an executing agent. */
  sourceIdentity?: PersistedActivationIdentity;
  /** The specific policy field that matched (allow/confirm/deny) */
  matchedPolicy?: 'allow' | 'confirm' | 'deny' | 'scope_restriction';
  /** Whether the operation was blocked by scope restrictions */
  scopeBlocked?: boolean;
  /**
   * Elements that wanted to auto-approve this operation but were overridden
   * by a higher-priority confirm or deny policy from another element.
   * Issue #674: allow cannot override confirm.
   */
  conflictingElements?: Array<{ name: string; wantedLevel: PermissionLevel }>;
}

type MatchedElementPolicy = NonNullable<ElementPolicyResult['matchedPolicy']>;

interface ElementPolicyResolutionState {
  readonly defaultLevel: PermissionLevel;
  permissionLevel: PermissionLevel;
  sourceElement?: string;
  sourceIdentity?: PersistedActivationIdentity;
  matchedPolicy?: MatchedElementPolicy;
  scopeBlocked: boolean;
  confirmedByElement: boolean;
  conflictingElements: Array<{ name: string; wantedLevel: PermissionLevel }>;
}

export function blocksElementType(policy: ElementGatekeeperPolicy, type: string): boolean {
  const { allowedTypes, blockedTypes } = policy.scopeRestrictions ?? {};
  return Boolean((allowedTypes && !allowedTypes.includes(type)) || blockedTypes?.includes(type));
}

function applyScopeRestriction(
  state: ElementPolicyResolutionState,
  element: ActiveElement,
  policy: ElementGatekeeperPolicy,
  targetElementType?: string,
): boolean {
  if (!targetElementType || !blocksElementType(policy, targetElementType)) return false;

  state.scopeBlocked = true;
  state.sourceElement = element.name;
  state.sourceIdentity = element.executionIdentity;
  state.matchedPolicy = 'scope_restriction';
  return true;
}

/** Stored names can predate canonical spelling. Never interpret them as globs. */
function matchesOperation(names: string[] | undefined, operation: string, routes: OperationRegistry['routes']): boolean {
  return names?.some(name => resolveOperationName(name, routes) === operation) ?? false;
}

function applyConfirmPolicy(
  state: ElementPolicyResolutionState,
  element: ActiveElement,
  policy: ElementGatekeeperPolicy,
  operation: string,
  routes: OperationRegistry['routes'],
): void {
  if (state.scopeBlocked
      || !matchesOperation(policy.confirm, operation, routes)
      || state.permissionLevel === PermissionLevel.DENY) return;

  state.permissionLevel = state.defaultLevel === PermissionLevel.CONFIRM_SINGLE_USE
    ? PermissionLevel.CONFIRM_SINGLE_USE : PermissionLevel.CONFIRM_SESSION;
  state.confirmedByElement = true;
  state.sourceElement = element.name;
  state.sourceIdentity = element.executionIdentity;
  state.matchedPolicy = 'confirm';
}

function applyAllowPolicy(
  state: ElementPolicyResolutionState,
  element: ActiveElement,
  policy: ElementGatekeeperPolicy,
  operation: string,
  routes: OperationRegistry['routes'],
): void {
  if (state.scopeBlocked
      || !matchesOperation(policy.allow, operation, routes)
      || !canOperationBeElevated(operation)) return;

  if (state.confirmedByElement) {
    state.conflictingElements.push({
      name: element.name,
      wantedLevel: PermissionLevel.AUTO_APPROVE,
    });
    return;
  }

  state.permissionLevel = PermissionLevel.AUTO_APPROVE;
  state.sourceElement = element.name;
  state.sourceIdentity = element.executionIdentity;
  state.matchedPolicy = 'allow';
}

function optionalConflicts(
  conflicts: ElementPolicyResolutionState['conflictingElements'],
): ElementPolicyResult['conflictingElements'] {
  return conflicts.length > 0 ? conflicts : undefined;
}

/**
 * Resolve the effective permission level for an operation
 * considering all active elements and their policies.
 *
 * @param operation - The operation to check
 * @param activeElements - Currently active elements with their metadata
 * @param targetElementType - Optional element type being operated on
 * @returns The resolved policy result
 */
export function resolveElementPolicy(
  operation: string,
  activeElements: ActiveElement[],
  targetElementType: string | undefined,
  operations: OperationRegistry
): ElementPolicyResult {
  operation = resolveOperationName(operation, operations.routes);
  const defaultLevel = getDefaultPermissionLevel(operation, operations);
  const state: ElementPolicyResolutionState = {
    defaultLevel,
    permissionLevel: defaultLevel,
    scopeBlocked: false,
    confirmedByElement: false,
    conflictingElements: [],
  };

  for (const element of activeElements) {
    const policy = element.metadata.gatekeeper;
    if (!policy) continue;

    if (matchesOperation(policy.deny, operation, operations.routes)) {
      return {
        permissionLevel: PermissionLevel.DENY,
        sourceElement: element.name,
        sourceIdentity: element.executionIdentity,
        matchedPolicy: 'deny',
        conflictingElements: optionalConflicts(state.conflictingElements),
      };
    }

    if (applyScopeRestriction(state, element, policy, targetElementType)) continue;
    applyConfirmPolicy(state, element, policy, operation, operations.routes);
    applyAllowPolicy(state, element, policy, operation, operations.routes);
  }

  if (state.scopeBlocked) {
    return {
      permissionLevel: PermissionLevel.DENY,
      sourceElement: state.sourceElement,
      sourceIdentity: state.sourceIdentity,
      matchedPolicy: 'scope_restriction',
      scopeBlocked: true,
    };
  }

  return {
    permissionLevel: state.permissionLevel,
    sourceElement: state.sourceElement,
    sourceIdentity: state.sourceIdentity,
    matchedPolicy: state.matchedPolicy,
    conflictingElements: optionalConflicts(state.conflictingElements),
  };
}

function createDenyDecision(
  operation: string,
  result: ElementPolicyResult,
  targetElementType?: string,
): GatekeeperDecision {
  const { permissionLevel, sourceElement, scopeBlocked } = result;
  const agentName = sourceElement ?? '<agent name>';
  const abortCall = formatOperationCall('abort_execution', { element_name: agentName });
  if (scopeBlocked) {
    return {
      allowed: false,
      permissionLevel,
      errorCode: GatekeeperErrorCode.SCOPE_RESTRICTION,
      reason: `Operation "${operation}" is not allowed on element type "${targetElementType}" due to scope restrictions in active element "${sourceElement}"`,
      suggestion: `If "${sourceElement}" is an executing agent, call ${abortCall}. Otherwise, deactivate the element or use a different element type`,
      policySource: 'element_policy',
      sourceIdentity: result.sourceIdentity,
    };
  }

  return {
    allowed: false,
    permissionLevel,
    errorCode: GatekeeperErrorCode.ELEMENT_POLICY_VIOLATION,
    reason: `Operation "${operation}" is blocked by active element "${sourceElement}"'s deny policy`,
    suggestion: `If "${sourceElement}" is an executing agent, call ${abortCall}. Otherwise, deactivate the element to proceed`,
    policySource: 'element_policy',
    sourceIdentity: result.sourceIdentity,
  };
}

function confirmationRationale(
  operation: string,
  result: ElementPolicyResult,
): string {
  const policy = getOperationPolicy(operation);
  if (result.sourceElement && result.matchedPolicy === 'confirm') {
    const policyDetail = policy?.rationale ? ` ${policy.rationale}` : '';
    return `Active element "${result.sourceElement}" policy requires confirmation for this operation.${policyDetail}`;
  }
  return policy?.rationale ?? 'This operation modifies data and requires human approval before proceeding';
}

function conflictNote(conflictingElements?: ElementPolicyResult['conflictingElements']): string {
  if (!conflictingElements?.length) return '';

  const names = conflictingElements.map(element => `"${element.name}"`).join(', ');
  const verb = conflictingElements.length === 1 ? 'is' : 'are';
  return ` (Note: ${names} would auto-approve this but ${verb} overridden by the confirm policy.)`;
}

function createConfirmationDecision(
  operation: string,
  result: ElementPolicyResult,
): GatekeeperDecision {
  const levelLabel = result.permissionLevel === PermissionLevel.CONFIRM_SINGLE_USE
    ? 'requires confirmation each time'
    : 'requires confirmation once per session';
  const rationale = confirmationRationale(operation, result);

  return {
    allowed: false,
    permissionLevel: result.permissionLevel,
    errorCode: GatekeeperErrorCode.CONFIRMATION_REQUIRED,
    reason: `Operation "${operation}" ${levelLabel}. ${rationale}${conflictNote(result.conflictingElements)}`,
    suggestion: 'Use the confirmation dialog to approve this operation',
    confirmationPending: true,
    policySource: result.sourceElement ? 'element_policy' : 'operation_default',
    sourceIdentity: result.sourceIdentity,
  };
}

/**
 * Create a Gatekeeper decision from element policy resolution.
 *
 * @param operation - The operation that was checked
 * @param result - The element policy resolution result
 * @param targetElementType - Optional element type being operated on
 * @returns A GatekeeperDecision object
 */
export function createDecisionFromPolicy(
  operation: string,
  result: ElementPolicyResult,
  targetElementType?: string
): GatekeeperDecision {
  if (result.permissionLevel === PermissionLevel.DENY) {
    return createDenyDecision(operation, result, targetElementType);
  }

  if (result.permissionLevel === PermissionLevel.CONFIRM_SESSION ||
      result.permissionLevel === PermissionLevel.CONFIRM_SINGLE_USE) {
    return createConfirmationDecision(operation, result);
  }

  return {
    allowed: true,
    permissionLevel: result.permissionLevel,
    reason: result.sourceElement
      ? `Operation "${operation}" auto-approved by element "${result.sourceElement}"`
      : `Operation "${operation}" auto-approved by default policy`,
    policySource: result.sourceElement ? 'element_policy' : 'operation_default',
    sourceIdentity: result.sourceIdentity,
  };
}

function policyFieldError<T extends Error>(path: string, error: T): T {
  return Object.assign(error, {policyPath: path});
}

function parseScopeRestrictions(value: unknown): ElementGatekeeperPolicy['scopeRestrictions'] {
  if (!value) return undefined;
  if (typeof value !== 'object') {
    throw policyFieldError('scopeRestrictions', new TypeError('Invalid gatekeeper policy: scopeRestrictions must be an object'));
  }

  const restrictions = value as Record<string, unknown>;
  return {
    allowedTypes: validateStringArray(restrictions.allowedTypes, 'scopeRestrictions.allowedTypes'),
    blockedTypes: validateStringArray(restrictions.blockedTypes, 'scopeRestrictions.blockedTypes'),
  };
}

function parseRequiredApproval(value: unknown): ('moderate' | 'dangerous')[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw policyFieldError('externalRestrictions.approvalPolicy.requireApproval', new TypeError('Invalid gatekeeper policy: externalRestrictions.approvalPolicy.requireApproval must be an array'));
  }

  const validLevels = new Set(['moderate', 'dangerous']);
  for (const [index, level] of value.entries()) {
    if (typeof level !== 'string' || !validLevels.has(level)) {
      throw policyFieldError(`externalRestrictions.approvalPolicy.requireApproval[${index}]`, new Error(`Invalid gatekeeper policy: externalRestrictions.approvalPolicy.requireApproval contains invalid value "${level}". Must be "moderate" or "dangerous".`));
    }
  }
  return value as ('moderate' | 'dangerous')[];
}

function parseDefaultApprovalScope(value: unknown): 'single' | 'tool_session' | undefined {
  if (value === undefined) return undefined;
  if (value !== 'single' && value !== 'tool_session') {
    throw policyFieldError('externalRestrictions.approvalPolicy.defaultScope', new Error(
      'Invalid gatekeeper policy: externalRestrictions.approvalPolicy.defaultScope must be ' +
      `"single" or "tool_session", got ${JSON.stringify(value)}`,
    ));
  }
  return value;
}

function parseApprovalTtl(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw policyFieldError('externalRestrictions.approvalPolicy.ttlSeconds', new TypeError('Invalid gatekeeper policy: externalRestrictions.approvalPolicy.ttlSeconds must be a number'));
  }
  if (value < 30 || value > 3600) {
    throw policyFieldError('externalRestrictions.approvalPolicy.ttlSeconds', new Error(`Invalid gatekeeper policy: externalRestrictions.approvalPolicy.ttlSeconds must be between 30 and 3600, got ${value}`));
  }
  return value;
}

function parseApprovalPolicy(value: unknown): CliApprovalPolicy | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null) {
    throw policyFieldError('externalRestrictions.approvalPolicy', new TypeError('Invalid gatekeeper policy: externalRestrictions.approvalPolicy must be an object'));
  }

  const policy = value as Record<string, unknown>;
  return {
    requireApproval: parseRequiredApproval(policy.requireApproval),
    defaultScope: parseDefaultApprovalScope(policy.defaultScope),
    ttlSeconds: parseApprovalTtl(policy.ttlSeconds),
  };
}

function parseExternalRestrictions(value: unknown): ElementGatekeeperPolicy['externalRestrictions'] {
  if (!value) return undefined;
  if (typeof value !== 'object') {
    throw policyFieldError('externalRestrictions', new TypeError('Invalid gatekeeper policy: externalRestrictions must be an object'));
  }

  const restrictions = value as Record<string, unknown>;
  if (!restrictions.description || typeof restrictions.description !== 'string') {
    throw policyFieldError('externalRestrictions.description', new TypeError('Invalid gatekeeper policy: externalRestrictions.description is required and must be a non-empty string'));
  }

  const denyPatterns = validateStringArray(restrictions.denyPatterns, 'externalRestrictions.denyPatterns');
  const confirmPatterns = validateStringArray(restrictions.confirmPatterns, 'externalRestrictions.confirmPatterns');
  const allowPatterns = validateStringArray(restrictions.allowPatterns, 'externalRestrictions.allowPatterns');
  validateOptionalPatternStrings(denyPatterns, 'externalRestrictions.denyPatterns');
  validateOptionalPatternStrings(confirmPatterns, 'externalRestrictions.confirmPatterns');
  validateOptionalPatternStrings(allowPatterns, 'externalRestrictions.allowPatterns');

  return {
    description: restrictions.description,
    denyPatterns,
    confirmPatterns,
    allowPatterns,
    approvalPolicy: parseApprovalPolicy(restrictions.approvalPolicy),
  };
}

function validateOptionalPatternStrings(patterns: string[] | undefined, fieldName: string): void {
  if (patterns) validatePatternStrings(patterns, fieldName);
}

/**
 * Parse and validate a Gatekeeper policy from element metadata.
 *
 * @param metadata - The element metadata to parse
 * @returns The parsed policy, or undefined if no policy is defined
 * @throws Error if the policy is malformed
 */
export function parseElementPolicy(
  metadata: unknown
): ElementGatekeeperPolicy | undefined {
  if (!metadata || typeof metadata !== 'object') {
    return undefined;
  }

  const meta = metadata as Record<string, unknown>;
  const gatekeeper = meta.gatekeeper;

  if (!gatekeeper) {
    return undefined;
  }

  if (typeof gatekeeper !== 'object' || gatekeeper === null) {
    throw policyFieldError('', new TypeError('Invalid gatekeeper policy: must be an object'));
  }

  const policy = gatekeeper as Record<string, unknown>;

  // Validate and extract allow list
  const allow = validateStringArray(policy.allow, 'allow');
  const confirm = validateStringArray(policy.confirm, 'confirm');
  const deny = validateStringArray(policy.deny, 'deny');

  return {
    allow,
    confirm,
    deny,
    scopeRestrictions: parseScopeRestrictions(policy.scopeRestrictions),
    externalRestrictions: parseExternalRestrictions(policy.externalRestrictions),
  };
}

/**
 * Validate authored gatekeeper input before save.
 *
 * Authoring-time validation is stricter than load-time sanitization: it should
 * reject misplaced policy blocks instead of silently saving an element that
 * later appears active but has non-enforceable external restrictions.
 */
export function getGatekeeperAuthoringErrors(record: Record<string, unknown> | undefined): string[] {
  return getGatekeeperAuthoringIssues(record).map(issue => issue.message);
}

function policyIssuePath(error: unknown): string {
  return error instanceof Error && 'policyPath' in error && typeof error.policyPath === 'string' ? error.policyPath : '';
}

/** Retain parser-owned field locations for authored policy refusals. */
export function getGatekeeperAuthoringIssues(record: Record<string, unknown> | undefined, authored?: Record<string, unknown>): {path: string; message: string}[] {
  if (!record || typeof record !== 'object') return [];
  const issues: {path: string; message: string}[] = [];
  if (Object.hasOwn(record, 'externalRestrictions')) issues.push({path:'externalRestrictions',
    message:'Invalid gatekeeper policy: externalRestrictions must be nested under gatekeeper.externalRestrictions'});
  if (record.gatekeeper !== undefined) {
    try {
      const policy = parseElementPolicy({gatekeeper:record.gatekeeper});
      const fields = (authored?.gatekeeper as ElementGatekeeperPolicy | undefined)?.externalRestrictions;
      if (fields) issues.push(...retiredNotices(policy?.externalRestrictions)
        .filter(n => n.explicit && Object.hasOwn(fields, n.field))
        .map(n => ({ path: 'gatekeeper.externalRestrictions.' + n.field, message: n.message })));
    } catch (error) {
      const field = policyIssuePath(error);
      issues.push({path:field ? `gatekeeper.${field}` : 'gatekeeper', message:error instanceof Error ? error.message : String(error)});
    }
  }
  return issues;
}

/**
 * Validate that a value is an array of strings.
 *
 * @param value - The value to validate
 * @param fieldName - The field name for error messages
 * @returns The validated array, or undefined
 */
function validateStringArray(
  value: unknown,
  fieldName: string
): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!Array.isArray(value)) {
    throw policyFieldError(fieldName, new TypeError(`Invalid gatekeeper policy: ${fieldName} must be an array`));
  }

  if (!value.every((item): item is string => typeof item === 'string')) {
    throw policyFieldError(fieldName, new TypeError(`Invalid gatekeeper policy: ${fieldName} must contain only strings`));
  }

  const index = value.findIndex(item => /\p{Bidi_Control}/u.test(item));
  if (index !== -1) {
    const path = `${fieldName}[${index}]`;
    throw policyFieldError(path, new Error(`Invalid gatekeeper policy: ${path} must not contain bidirectional controls`));
  }

  return value;
}

/**
 * Validate pattern strings for length and non-emptiness.
 *
 * @param patterns - Array of pattern strings to validate
 * @param fieldName - Field name for error messages
 * @throws Error if any pattern is empty or exceeds MAX_GLOB_PATTERN_LENGTH
 */
function validatePatternStrings(
  patterns: string[],
  fieldName: string
): void {
  for (const [index, pattern] of patterns.entries()) {
    if (!pattern) {
      throw policyFieldError(`${fieldName}[${index}]`, new Error(`Invalid gatekeeper policy: ${fieldName} contains an empty pattern string`));
    }
    if (pattern.length > MAX_GLOB_PATTERN_LENGTH) {
      throw policyFieldError(`${fieldName}[${index}]`, new Error(`Invalid gatekeeper policy: ${fieldName} pattern exceeds maximum length of ${MAX_GLOB_PATTERN_LENGTH} characters`));
    }
  }
}

/**
 * Known CLI tool names used in externalRestrictions patterns.
 * Bare tool names match the whole tool. A colon scopes a pattern to its input.
 */
const KNOWN_TOOL_PREFIXES = new Set([
  'Bash', 'Edit', 'Write', 'Read', 'Glob', 'Grep',
  'WebFetch', 'WebSearch', 'NotebookEdit',
]);

/**
 * Regex characters that have no meaning in glob syntax.
 * Users who include these likely intend regex but the matcher only supports * and ?.
 */
const REGEX_SYNTAX_PATTERN = /[|(){}[\]\\+^$]/;

/**
 * Analyze externalRestrictions patterns for common mistakes and suspicious syntax.
 *
 * Returns non-fatal warnings to help LLMs and users write effective patterns.
 * Does NOT throw — validation errors are handled by {@link validatePatternStrings}.
 *
 * Checks performed (Issue #1664):
 * - Missing tool prefix (pattern doesn't start with ToolName:)
 * - Overly broad patterns (bare `*` or `ToolName:*`)
 * - Regex syntax that won't work in glob matching
 * - Leading/trailing whitespace
 *
 * @param patterns - Array of pattern strings to analyze
 * @param fieldName - Field name for warning messages
 * @returns Array of warning messages (empty if no issues found)
 */
export function analyzePatternSyntax(
  patterns: string[],
  fieldName: string
): string[] {
  const warnings: string[] = [];
  for (const pattern of patterns) {
    analyzeOnePattern(pattern, fieldName, warnings);
  }
  return warnings;
}

/**
 * Analyze a single pattern string and append any warnings found.
 * Extracted from {@link analyzePatternSyntax} to reduce cognitive complexity.
 */
function analyzeOnePattern(
  pattern: string,
  fieldName: string,
  warnings: string[]
): void {
  // Check leading/trailing whitespace
  if (pattern !== pattern.trim()) {
    warnings.push(
      `${fieldName} pattern '${pattern}' has leading/trailing whitespace — this may prevent expected matches`
    );
  }

  // Check for bare wildcard (matches everything)
  if (pattern === '*') {
    warnings.push(
      `${fieldName} pattern '*' matches everything — this is likely unintentional`
    );
    return;
  }

  // Check for tool prefix and related issues
  const colonIndex = pattern.indexOf(':');
  if (colonIndex === -1) {
    if (!KNOWN_TOOL_PREFIXES.has(pattern) && !pattern.startsWith('mcp_')) {
      warnings.push(
        `${fieldName} pattern '${pattern}' has no tool prefix. Bare patterns match tool names only. ` +
        `Use 'Bash:' or 'Edit:' to match commands or paths.`
      );
    }
  } else {
    checkToolPrefix(pattern, colonIndex, fieldName, warnings);
  }

  // Check for regex syntax that won't work in glob
  const regexChars = new Set<string>();
  for (const ch of pattern) {
    if (REGEX_SYNTAX_PATTERN.test(ch)) regexChars.add(ch);
  }
  if (regexChars.size > 0) {
    warnings.push(
      `${fieldName} pattern '${pattern}' contains regex syntax '${[...regexChars].join(', ')}' — ` +
      `only glob wildcards (* and ?) are supported`
    );
  }
}

/**
 * Check tool prefix validity and broadness for a pattern that contains ':'.
 */
function checkToolPrefix(
  pattern: string,
  colonIndex: number,
  fieldName: string,
  warnings: string[]
): void {
  const prefix = pattern.slice(0, colonIndex);
  const afterColon = pattern.slice(colonIndex + 1);

  // Check for unknown tool prefix
  if (!KNOWN_TOOL_PREFIXES.has(prefix) && !prefix.startsWith('mcp_')) {
    warnings.push(
      `${fieldName} pattern '${pattern}' uses unknown tool prefix '${prefix}'. ` +
      `Known prefixes: ${[...KNOWN_TOOL_PREFIXES].join(', ')}. MCP tools use 'mcp_' prefix.`
    );
  }

  // Check for overly broad ToolName:* pattern
  if (afterColon === '*') {
    warnings.push(
      `${fieldName} pattern '${pattern}' matches ALL ${prefix} operations — verify this is intentional`
    );
  }
}

/**
 * Validate and sanitize a gatekeeper policy during element deserialization.
 *
 * Returns a validated {@link ElementGatekeeperPolicy} if the raw data is
 * structurally valid, or `undefined` if the data is absent, falsy, or
 * malformed. Malformed policies are logged as security events and stripped
 * so they never reach the enforcement pipeline.
 *
 * Use this at every deserialization boundary (manager `parseMetadata` /
 * `sanitizeMetadata` / `parseMemoryFile`) to guarantee that only well-formed
 * policies survive loading.
 *
 * @param rawPolicy - The raw gatekeeper value from parsed YAML/JSON
 * @param elementName - Element name for diagnostic logging
 * @param elementType - Element type for diagnostic logging
 * @returns Validated policy or undefined
 *
 * @since Issue #524 — Runtime validation for all element types
 */
/**
 * Gatekeeper infrastructure operations — two related sets with distinct purposes.
 *
 * UNGATABLE_OPERATIONS: Operations that must NEVER appear in element policy lists.
 * These are internal plumbing or critical lifecycle/recovery operations — gating
 * them breaks verification, deadlock recovery, execution abort, CLI approval, or
 * permission evaluation flows.
 * Stripped from ALL policy lists (allow, confirm, deny) during sanitization.
 *
 * GATEKEEPER_INFRA_OPERATIONS: Operations that skip Layer 2 (element policy
 * resolution) during primary enforcement. This is a SUPERSET of UNGATABLE_OPERATIONS
 * — it adds confirm_operation, which IS a valid policy target (deny = nuclear sandbox)
 * but must not be gated through the normal enforce() path (that creates the
 * cascading confirmation loop from Issue #758). confirm_operation's element policies
 * are enforced through a separate check in the confirm handler instead.
 *
 * Relationship: GATEKEEPER_INFRA_OPERATIONS = UNGATABLE_OPERATIONS + confirm_operation
 * This derivation is explicit in code to prevent the sets from drifting apart.
 */
const UNGATABLE_OPERATIONS = new Set([
  'verify_challenge',
  'release_deadlock',
  'request_policy_override',
  'request_blocked_agent_reset',
  'abort_execution',
  'approve_cli_permission',
  'permission_prompt',
]);

/** Derived from UNGATABLE_OPERATIONS + confirm_operation. See block comment above. */
const GATEKEEPER_INFRA_OPERATIONS = new Set([
  ...UNGATABLE_OPERATIONS,
  'confirm_operation',
]);

/**
 * Check if an operation is a gatekeeper infrastructure operation that should
 * skip element policy evaluation in the primary enforcement path.
 * Exported for use by MCPAQLHandler. Issue #758.
 */
export function isGatekeeperInfraOperation(operation: string): boolean {
  return GATEKEEPER_INFRA_OPERATIONS.has(operation);
}

/**
 * Check if any active elements deny confirm_operation (nuclear sandbox).
 * Returns the denying element name if found, undefined otherwise.
 */
export function findConfirmDenyingElement(
  activeElements: Array<{ name: string; type: string; metadata: Record<string, unknown> }>
): { name: string; type: string } | undefined {
  for (const element of activeElements) {
    const gatekeeper = element.metadata?.gatekeeper as Record<string, unknown> | undefined;
    const denyList = gatekeeper?.deny;
    if (Array.isArray(denyList) && denyList.includes('confirm_operation')) {
      return { name: element.name, type: element.type };
    }
  }
  return undefined;
}

/**
 * Check if any active elements have confirm_operation in their confirm list (advisory).
 * Returns the element names that request additional scrutiny.
 */
export function findConfirmAdvisoryElements(
  activeElements: Array<{ name: string; type: string; metadata: Record<string, unknown> }>
): Array<{ name: string; type: string }> {
  const advisories: Array<{ name: string; type: string }> = [];
  for (const element of activeElements) {
    const gatekeeper = element.metadata?.gatekeeper as Record<string, unknown> | undefined;
    const confirmList = gatekeeper?.confirm;
    if (Array.isArray(confirmList) && confirmList.includes('confirm_operation')) {
      advisories.push({ name: element.name, type: element.type });
    }
  }
  return advisories;
}

/**
 * Strip ungatable operations from a policy list and log warnings.
 * Returns the filtered list (may be empty).
 *
 * Note: confirm_operation is NOT stripped from deny lists — it's a legitimate
 * sandbox mechanism. It IS stripped from allow/confirm lists since those are
 * handled through advisory messaging, not through enforce().
 */
function stripUngatable(
  operations: string[] | undefined,
  listName: string,
  elementName: string,
  elementType: string,
): string[] | undefined {
  if (!operations?.length) return operations;

  // confirm_operation in deny lists = nuclear sandbox (preserve)
  // confirm_operation in confirm lists = advisory marker (preserve — inert in enforce path,
  //   read at runtime by findConfirmAdvisoryElements(). Safe because skipElementPolicies
  //   prevents resolveElementPolicy() from ever evaluating confirm_operation as an operation.)
  // confirm_operation in allow lists = redundant with route default AUTO_APPROVE (strip)
  const opsToStrip = listName === 'allow'
    ? new Set([...UNGATABLE_OPERATIONS, 'confirm_operation'])
    : UNGATABLE_OPERATIONS;

  const stripped = operations.filter(op => {
    if (opsToStrip.has(op)) {
      logger.warn(
        `[Gatekeeper] Stripped "${op}" from ${listName} list in ${elementType} "${elementName}" — ` +
        `gatekeeper infrastructure operations cannot be gated by element policies (Issue #758)`
      );
      return false;
    }
    return true;
  });
  return stripped.length > 0 ? stripped : undefined;
}

export function sanitizeGatekeeperPolicy(
  rawPolicy: unknown,
  elementName: string,
  elementType: string,
  diagnosticsTarget?: Record<string, unknown>,
): ElementGatekeeperPolicy | undefined {
  if (rawPolicy === undefined || rawPolicy === null) {
    return undefined;
  }

  try {
    // Wrap in a metadata envelope so parseElementPolicy can extract it
    const validated = parseElementPolicy({ gatekeeper: rawPolicy });
    clearGatekeeperDiagnostics(diagnosticsTarget ?? rawPolicy);
    if (validated) {
      // Issue #758: Strip gatekeeper infrastructure operations from element policies
      // to prevent cascading confirmation loops
      validated.allow = stripUngatable(validated.allow, 'allow', elementName, elementType);
      validated.confirm = stripUngatable(validated.confirm, 'confirm', elementName, elementType);
      validated.deny = stripUngatable(validated.deny, 'deny', elementName, elementType);

      logger.debug(`Loaded gatekeeper policy for ${elementType} "${elementName}"`, {
        allow: validated.allow?.length ?? 0,
        confirm: validated.confirm?.length ?? 0,
        deny: validated.deny?.length ?? 0,
        hasScopeRestrictions: !!validated.scopeRestrictions,
      });
    }
    return validated;
  } catch (error) {
    const message = formatGatekeeperDiagnosticMessage(error instanceof Error ? error.message : String(error));
    SecurityMonitor.logSecurityEvent({
      type: 'YAML_PARSING_WARNING',
      severity: 'MEDIUM',
      source: `${elementType}.deserialize`,
      details: `Malformed gatekeeper policy in "${elementName}" stripped during load: ${message}`,
    });
    logger.warn(`Stripped malformed gatekeeper policy from ${elementType} "${elementName}": ${message}`);
    attachGatekeeperDiagnostics(diagnosticsTarget ?? rawPolicy, message);
    return undefined;
  }
}

function formatGatekeeperDiagnosticMessage(message: string): string {
  const normalized = message.trim();
  const guidance = getGatekeeperFixGuidance(normalized);
  return guidance ? `${normalized} Fix: ${guidance}` : normalized;
}

function getGatekeeperFixGuidance(message: string): string | undefined {
  if (message.includes('externalRestrictions must be nested under gatekeeper.externalRestrictions')) {
    return 'Move externalRestrictions under gatekeeper.externalRestrictions and keep allowPatterns, confirmPatterns, and denyPatterns inside that nested object.';
  }

  if (message.includes('externalRestrictions.description is required')) {
    return 'Add gatekeeper.externalRestrictions.description with a short explanation, for example description: "Read-only shell policy".';
  }

  if (message.includes('must be an array') || message.includes('must contain only strings')) {
    return 'Use YAML arrays of strings, for example denyPatterns: ["Bash:rm *"] or allow: ["list_elements"].';
  }

  if (message.includes('scopeRestrictions must be an object')) {
    return 'Use scopeRestrictions as an object, for example scopeRestrictions: { allowedTypes: ["persona", "skill"] }.';
  }

  if (message.includes('must be an object')) {
    return 'Use gatekeeper as an object, for example gatekeeper: { deny: ["delete_element"] }.';
  }

  return 'Compare the element against the gatekeeper examples from introspection or the security docs, then reactivate it after fixing the structure.';
}

export function attachGatekeeperDiagnostics(target: unknown, message: string): void {
  if (!target || typeof target !== 'object') {
    return;
  }

  (target as Record<string, unknown>).gatekeeperDiagnostics = {
    valid: false,
    enforceable: false,
    message,
  } satisfies GatekeeperPolicyDiagnostics;
}

export function clearGatekeeperDiagnostics(target: unknown): void {
  if (!target || typeof target !== 'object') {
    return;
  }

  delete (target as Record<string, unknown>).gatekeeperDiagnostics;
}

export function getGatekeeperDiagnostics(target: unknown): GatekeeperPolicyDiagnostics | undefined {
  if (!target || typeof target !== 'object') {
    return undefined;
  }

  const diagnostics = (target as Record<string, unknown>).gatekeeperDiagnostics;
  if (!diagnostics || typeof diagnostics !== 'object') {
    return undefined;
  }

  const record = diagnostics as Record<string, unknown>;
  if (record.valid === false && record.enforceable === false && typeof record.message === 'string' && record.message.trim() !== '') {
    return {
      valid: false,
      enforceable: false,
      message: record.message,
    };
  }

  return undefined;
}
