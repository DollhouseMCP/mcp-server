/**
 * Permission evaluation for PreToolUse hooks across all AI platforms.
 *
 * Provides the `evaluate_permission` MCP-AQL READ operation, enabling
 * Claude Code, Cursor, Gemini CLI, Windsurf, and Codex to use
 * DollhouseMCP as their permission evaluation backend via hooks.
 *
 * Four-stage evaluation pipeline:
 * 1. Rate limiting — prevents abuse
 * 2. Static tool classification — built-in denies are final; allows await ownership and element policies
 * 3. Ownership policy — who authored the PR/issue a GitHub mutation targets (Issue #3153)
 * 4. Element policy evaluation — active element gatekeeper policies
 *
 * Returns platform-specific response formats so each platform's hook
 * script receives the JSON shape it expects.
 */

import { resolveCliApprovalPolicy } from './OperationSummary.js';
import type { RateLimiter } from '../../utils/RateLimiter.js';
import type { ToolClassificationResult, CliToolPolicyResult } from './policies/ToolClassification.js';
import type { ActiveElement } from './policies/ElementPolicies.js';
import type { OwnershipDecision } from './policies/OwnershipPolicy.js';

export const PERMISSION_RATE_LIMIT_OUTAGE = {
  status: 'outage',
  code: 'rate_limited',
  reason: 'Permission evaluation is rate-limited.',
} as const;

/** Context handed to the ownership policy for cache scoping and `gh` repo inference. */
export interface OwnershipEvaluationInput {
  sessionId?: string;
  cwd?: string;
}

/** Minimal surface of OwnershipPolicyService the hook pipeline depends on. */
export interface OwnershipPolicyEvaluator {
  evaluate(
    toolName: string,
    toolInput: Record<string, unknown>,
    context: OwnershipEvaluationInput,
  ): Promise<OwnershipDecision | undefined>;
}

/** Error thrown when permission evaluation fails at a specific stage */
export class PermissionEvaluationError extends Error {
  public readonly stage: 'rate_limit' | 'classification' | 'policy' | 'element_fetch';
  public readonly toolName: string;

  constructor(
    message: string,
    stage: 'rate_limit' | 'classification' | 'policy' | 'element_fetch',
    toolName: string,
    cause?: unknown,
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = 'PermissionEvaluationError';
    this.stage = stage;
    this.toolName = toolName;
  }
}

/** Dependencies injected from MCPAQLHandler */
export interface EvaluatePermissionDeps {
  permissionPromptLimiter: RateLimiter;
  classifyTool: (toolName: string, toolInput: Record<string, unknown>) => ToolClassificationResult;
  evaluateCliToolPolicy: (toolName: string, toolInput: Record<string, unknown>, elements: ActiveElement[]) => CliToolPolicyResult;
  getActiveElements: (sessionId?: string) => Promise<ActiveElement[]>;
  /** Authorship-aware GitHub ownership policy (Issue #3153). Optional: absent = stage skipped. */
  ownershipPolicy?: OwnershipPolicyEvaluator;
}

/**
 * Run the ownership policy, converting a thrown error into a fail-closed
 * confirm so a broken lookup can never silently allow a mutation.
 */
export async function evaluateOwnershipStage(
  policy: OwnershipPolicyEvaluator | undefined,
  toolName: string,
  input: Record<string, unknown>,
  context: OwnershipEvaluationInput,
): Promise<OwnershipDecision | undefined> {
  if (!policy) return undefined;
  try {
    return await policy.evaluate(toolName, input, context);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      behavior: 'confirm',
      reason: `Ownership policy evaluation failed (${message.slice(0, 160)}); confirm before modifying GitHub state`,
      policySource: 'ownership_policy',
    };
  }
}

/** Optional reason field, only included when reason is provided */
function withReason(obj: Record<string, unknown>, reason?: string, key = 'reason'): Record<string, unknown> {
  return reason ? { ...obj, [key]: reason } : obj;
}

/** Gemini: maps 'ask' to 'deny' (no interactive support) */
function formatGemini(decision: string, reason?: string): Record<string, unknown> {
  return withReason({ decision: decision === 'ask' ? 'deny' : decision }, reason);
}

/** Antigravity preserves interactive ask decisions. */
function formatAntigravity(decision: string, reason?: string): Record<string, unknown> {
  return withReason({ decision }, reason);
}

/** Cursor: uses 'permission' field instead of 'decision' */
function formatCursor(decision: string, reason?: string): Record<string, unknown> {
  return withReason({ permission: decision }, reason);
}

/** Windsurf: uses boolean 'allowed' field */
function formatWindsurf(decision: string, reason?: string): Record<string, unknown> {
  return withReason({ allowed: decision === 'allow' }, reason);
}

/** Codex PreToolUse currently supports block/deny only; allow is empty stdout. */
function formatCodex(decision: string, reason?: string): Record<string, unknown> {
  if (decision === 'allow') {
    return {};
  }

  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision === 'ask' ? 'deny' : decision,
      ...(reason ? { permissionDecisionReason: reason } : {}),
    },
  };
}

/** Claude Code (default): uses hookSpecificOutput.permissionDecision for PreToolUse */
function formatClaudeCode(decision: string, reason?: string): Record<string, unknown> {
  return {
    hookSpecificOutput: withReason({
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
    }, reason, 'permissionDecisionReason'),
  };
}

/** Platform formatter lookup */
const platformFormatters: Record<string, (decision: string, reason?: string) => Record<string, unknown>> = {
  antigravity: formatAntigravity,
  gemini: formatGemini,
  cursor: formatCursor,
  windsurf: formatWindsurf,
  codex: formatCodex,
  vscode: formatClaudeCode,
  claude_code: formatClaudeCode,
  custom: formatClaudeCode,
};

/** Known platform identifiers */
export const SUPPORTED_PLATFORMS = Object.keys(platformFormatters);

function warnOnUnknownPlatform(platform: string): void {
  void import('../../utils/logger.js')
    .then(({ logger }) => {
      logger.warn(
        `[evaluatePermission] Unknown platform "${platform}", defaulting to claude_code format. Supported: ${SUPPORTED_PLATFORMS.join(', ')}`,
      );
    })
    .catch((error) => {
      console.warn(
        '[evaluatePermission] Failed to load logger while handling unknown platform "%s".',
        platform,
        error,
      );
    });
}

/**
 * Format permission evaluation response for platform-specific hook scripts.
 * Each platform expects a different JSON shape from its hook response.
 *
 * Unknown platforms default to claude_code format with a warning log.
 */
export function formatPermissionResponse(
  decision: 'allow' | 'deny' | 'ask',
  platform: string,
  _input: Record<string, unknown>,
  reason?: string,
): Record<string, unknown> {
  if (Object.hasOwn(platformFormatters, platform)) return platformFormatters[platform](decision, reason);
  warnOnUnknownPlatform(platform);
  return formatClaudeCode(decision, reason);
}

/**
 * Evaluate a CLI permission request for PreToolUse hooks.
 *
 * @param params - Tool name, input, and target platform
 * @param deps - Injected dependencies from MCPAQLHandler
 * @returns Platform-formatted permission decision or a rate-limit outage
 */
export async function evaluatePermission(
  params: { tool_name?: unknown; input?: unknown; platform?: unknown; session_id?: unknown; cwd?: unknown },
  deps: EvaluatePermissionDeps,
): Promise<Record<string, unknown>> {
  const toolName = typeof params.tool_name === 'string' ? params.tool_name : '';
  const inputRaw = params.input;
  const input = (inputRaw && typeof inputRaw === 'object')
    ? inputRaw as Record<string, unknown>
    : {};
  const platform = typeof params.platform === 'string' ? params.platform : 'claude_code';
  const sessionId = typeof params.session_id === 'string' && params.session_id.trim() !== ''
    ? params.session_id
    : undefined;
  const cwd = typeof params.cwd === 'string' && params.cwd.trim() !== '' ? params.cwd : undefined;

  // Rate limit
  const rateStatus = deps.permissionPromptLimiter.checkLimit();
  if (!rateStatus.allowed) {
    return { ...PERMISSION_RATE_LIMIT_OUTAGE };
  }
  deps.permissionPromptLimiter.consumeToken();

  const outcome = await decidePermission(toolName, input, { sessionId, cwd }, deps);
  return formatPermissionResponse(outcome.decision, platform, input, outcome.reason);
}

type PolicyDeps = Omit<EvaluatePermissionDeps, 'permissionPromptLimiter'>;

export interface PermissionOutcome {
  decision: 'allow' | 'deny' | 'ask';
  /** External denials are final. Only an ask can be satisfied with a grant. */
  denialKind?: 'hard';
  classification: ToolClassificationResult;
  ownership?: OwnershipDecision;
  elements: ActiveElement[];
  elementDecision?: CliToolPolicyResult;
  reason?: string;
  policySource?: string;
  denyReason?: string;
}

/** One policy decision for hooks, reports and prompts. Only the prompt can spend a grant. */
export async function decidePermission(
  toolName: string,
  input: Record<string, unknown>,
  context: OwnershipEvaluationInput,
  deps: PolicyDeps,
): Promise<PermissionOutcome> {
  const classification = deps.classifyTool(toolName, input);
  if (classification.behavior === 'deny') {
    return { classification, elements: [], decision: 'deny', denialKind: 'hard', reason: classification.reason };
  }

  const ownership = await evaluateOwnershipStage(deps.ownershipPolicy, toolName, input, context);
  if (ownership?.behavior === 'deny') {
    return { classification, ownership, elements: [], decision: 'deny', denialKind: 'hard', reason: ownership.reason };
  }
  if (classification.gatekeeperEssential && ownership?.behavior !== 'confirm') {
    return { classification, elements: [], decision: 'allow' };
  }

  const elements = await fetchActiveElements(deps, toolName, context.sessionId);
  const elementDecision = deps.evaluateCliToolPolicy(toolName, input, elements);
  const result = { classification, ownership, elements, elementDecision };
  if (elementDecision.behavior === 'deny') {
    return { ...result, decision: 'deny', denialKind: 'hard', reason: elementDecision.message,
      ...(elementDecision.denySource && { policySource: elementDecision.denySource }) };
  }
  if (ownership?.behavior === 'confirm') {
    return { ...result, decision: 'ask', reason: ownership.reason, policySource: ownership.policySource };
  }
  if (elementDecision.behavior === 'confirm' && !elementDecision.retiredConfirmation) {
    return { ...result, decision: 'ask', reason: elementDecision.message || 'Requires confirmation per element policy',
      policySource: elementDecision.confirmSource || 'unknown' };
  }

  const { riskLevel, reason } = classification;
  if ((riskLevel === 'moderate' || riskLevel === 'dangerous') &&
      resolveCliApprovalPolicy(elements).requireApproval?.includes(riskLevel)) {
    const policySource = elements
      .filter(el => el.metadata.gatekeeper?.externalRestrictions?.approvalPolicy?.requireApproval?.length)
      .map(el => `${el.type}:${el.name}`)
      .sort((a, b) => {
        if (a === b) return 0;
        return a < b ? -1 : 1;
      })
      .join(', ') || 'env:DOLLHOUSE_CLI_APPROVAL_POLICY';
    return { ...result, decision: 'ask', reason, policySource,
      denyReason: `Tool '${toolName}' classified as ${riskLevel}: ${reason}` };
  }
  if (elementDecision.retiredConfirmation) {
    return { ...result, decision: 'ask', reason: elementDecision.message, policySource: elementDecision.confirmSource };
  }
  return { ...result, decision: 'allow' };
}

async function fetchActiveElements(deps: PolicyDeps, toolName: string, sessionId?: string): Promise<ActiveElement[]> {
  try {
    return await deps.getActiveElements(sessionId);
  } catch (err) {
    throw new PermissionEvaluationError(
      `Failed to fetch active elements for policy evaluation: ${err instanceof Error ? err.message : String(err)}`,
      'element_fetch', toolName, err,
    );
  }
}
