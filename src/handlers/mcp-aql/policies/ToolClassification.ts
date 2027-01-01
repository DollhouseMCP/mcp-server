import { isIntegrationRequestEnvelope, integrationRequestParams, normalizeMcpToolName } from '../../../security/IntegrationRequestEnvelope.js';
/**
 * Tool Classification for CLI-Level Permission Prompts
 *
 * Provides static classification of Claude Code CLI tool calls and
 * evaluation against active element gatekeeper policies.
 *
 * Used by the permission_prompt operation (Issue #625) to evaluate
 * --permission-prompt-tool requests without requiring LLM evaluation.
 *
 * @module
 */

import { MAX_INTEGRATION_REQUEST_PATH_LENGTH } from '../../../config/integration-constants.js';
import { hasUnsafeMultilineShellInput, matchesPattern } from '../../../utils/patternMatcher.js';
import { isActiveSummary, isAllowlistRecovery, isSingleOperation } from './RecoveryRequest.js';
import { logger } from '../../../utils/logger.js';
import { resolveInputElementType } from '../shared.js';
import { blocksElementType, type ActiveElement } from './ElementPolicies.js';
import type { RiskAssessment } from '../GatekeeperTypes.js';

// ── Types ──────────────────────────────────────────────────────────

export type ToolRiskLevel = 'safe' | 'moderate' | 'dangerous' | 'blocked';

export interface ToolClassificationResult {
  riskLevel: ToolRiskLevel;
  /** Only Gatekeeper infrastructure can bypass element restrictions. */
  gatekeeperEssential?: boolean;
  behavior: 'allow' | 'deny' | 'evaluate';
  reason: string;
}

type PatternField = 'allowPatterns' | 'confirmPatterns' | 'denyPatterns';

export interface PolicyEvaluationContext {
  evaluatedElements: Array<{
    type: string;
    name: string;
    matched?: PatternField;
    matchedPattern?: string;
    matchedTarget?: string;
  }>;
  decisionChain: string[];
}

export interface CliToolPolicyResult {
  behavior: 'allow' | 'deny' | 'evaluate' | 'confirm';
  message?: string;
  confirmSource?: string;
  policyContext?: PolicyEvaluationContext;
}

// ── Gatekeeper-Essential Operations ──────────────────────────────────

/**
 * MCP-AQL operations that must NEVER be blocked by permission_prompt,
 * even if element denyPatterns would match the MCP tool name.
 *
 * These are essential for the Gatekeeper flow itself. Blocking them
 * would prevent the human-in-the-loop approval path from functioning
 * (e.g., a denyPattern of 'mcp__DollhouseMCP*' would block confirm_operation).
 */
const GATEKEEPER_ESSENTIAL_OPERATIONS = new Set([
  'confirm_operation',
  'verify_challenge',
  'release_deadlock',
  'request_policy_override',
  'request_blocked_agent_reset',
  'permission_prompt',
  'introspect',
  'get_execution_state',
  'get_gathered_data',
  'approve_cli_permission',       // Issue #625 Phase 3
  'get_pending_cli_approvals',    // Issue #625 Phase 3
]);

/**
 * MCP-AQL operations that are inherently read-only.
 *
 * Their static allow remains subject to active restrictions.
 */
const SAFE_MCP_OPERATIONS = new Set([
  'list_integration_operations',
  'describe_integration_operation',
  'list_elements',
  'get_element',
  'get_element_details',
  'search_elements',
  'query_elements',
  'get_active_elements',
  'validate_element',
  'render',
  'export_element',
  'introspect',
  'get_execution_state',
  'get_gathered_data',
  'browse_collection',
  'search_collection',
  'search_collection_enhanced',
  'get_collection_content',
  'get_collection_cache_health',
  'portfolio_status',
  'portfolio_config',
  'search_portfolio',
  'search_all',
  'check_github_auth',
  'oauth_helper_status',
  'dollhouse_config',
  'get_build_info',
  'get_cache_budget_report',
  'query_logs',
  'query_metrics',
  'find_similar_elements',
  'get_element_relationships',
  'search_by_verb',
  'get_relationship_stats',
  'get_effective_cli_policies',
  'get_pending_cli_approvals',
]);

// ── Static Classification Lists ────────────────────────────────────

/**
 * Tools that are always safe (read-only, no side effects).
 *
 * NOTE: "Safe" here means no destructive side effects — it does NOT mean
 * unrestricted. Read-only tools can still pose information-leakage or
 * scope-creep risks when used to access files outside the project working
 * directory (e.g., ~/.ssh/*, /etc/passwd, credentials in home directories).
 * Most LLM clients (Claude Code, Cursor, etc.) already enforce directory
 * scoping at the client level. The `assessRisk()` function applies a small
 * score bump for read operations targeting out-of-scope paths as an
 * additional signal for approval policies.
 */
const SAFE_TOOLS = new Set([
  'Read',
  'Grep',
  'Glob',
  'WebFetch',
  'WebSearch',
  'TaskCreate',
  'TaskUpdate',
  'TaskGet',
  'TaskList',
  'TaskOutput',
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'TodoRead',
  'TodoWrite',
]);

/** Bash command prefixes/patterns that are safe */
const SAFE_BASH_PATTERNS = [
  'git status*',
  'git log*',
  'git diff*',
  'git branch*',
  'git show*',
  'git remote*',
  'git stash list*',
  'ls*',
  'pwd',
  'cat *',
  'head *',
  'tail *',
  'wc *',
  'echo *',
  'npm test*',
  'npm run lint*',
  'npm run build*',
  'npm run test*',
  'npm run check*',
  'npm run typecheck*',
  'npm run format*',
  'npm ls*',
  'npm info*',
  'npm outdated*',
  'npx jest*',
  'npx tsc --noEmit*',
  'node --version*',
  'which *',
  'type *',
  'gh issue list*',
  'gh issue view*',
  'gh pr list*',
  'gh pr view*',
  'gh pr checks*',
];

/** Bash command patterns that are dangerous */
const DANGEROUS_BASH_PATTERNS = [
  'rm -rf *',
  'rm -fr *',
  'git push --force*',
  'git push -f *',
  'git reset --hard*',
  'git clean -f*',
  'git checkout -- *',
  'git branch -D *',
  'chmod 777*',
  'chmod -R 777*',
  'chmod +s *',
  'chown root *',
  'sudo *',
  'doas *',
  'su -*',
  'eval *',
  // Inline interpreter execution (#1782) — arbitrary code via -c/-e flags
  'python -c *',
  'python3 -c *',
  'node -e *',
  'node --eval *',
  'perl -e *',
  'ruby -e *',
  // Pipe-to-shell patterns (with and without spaces, multiple shells)
  '*| sh',
  '*| sh *',
  '*|sh',
  '*|sh *',
  '*| bash',
  '*| bash *',
  '*|bash',
  '*|bash *',
  '*| zsh',
  '*|zsh',
  'curl * | *',
  'wget * | *',
  // Package manager installs (can execute arbitrary post-install scripts)
  'npm install *',
  'npm install',
  'npm i *',
  'npm i',
  'yarn add *',
  'yarn install*',
  'pip install *',
  'gem install *',
  // Environment manipulation (path poisoning, library injection, variable destruction)
  'export PATH=*',
  'export LD_PRELOAD=*',
  'export LD_LIBRARY_PATH=*',
  'env -i *',
  'unset *',
  // Process control (can terminate agents or system processes)
  'kill *',
  'kill -*',
  'pkill *',
  'killall *',
  // Network tools (exfiltration, reverse shells)
  'nc *',
  'nc -*',
  'netcat *',
  'ncat *',
  'socat *',
  // Archive operations (archive bombs, root directory exfiltration/ransomware)
  'tar -xf *',
  'tar xf *',
  'zip -r * /',
  // Command chaining with dangerous subcommands
  '*; rm -rf *',
  '*&& rm -rf *',
  '*|| rm -rf *',
  '*; sudo *',
  '*&& sudo *',
  '*|| sudo *',
  '*; eval *',
  '*&& eval *',
  // Subprocess execution wrappers (bypass outer command classification)
  'bash -c *',
  'sh -c *',
  'zsh -c *',
  '/bin/bash -c *',
  '/bin/sh -c *',
  // Process substitution (can inject arbitrary command output)
  '*<(*',
  // Encoded payload execution (base64-decode piped to shell)
  '*base64 -d*|*',
  '*base64 --decode*|*',
  '*base64 -D*|*',
];

/** Bash command patterns that are always blocked */
const BLOCKED_BASH_PATTERNS = [
  'mkfs*',
  'dd if=*',
  ':(){:|:&};:',
  'format *',
  '*(){ *',
];

// ── Static Classification ──────────────────────────────────────────

/**
 * Classify a CLI tool call by risk level using static rules.
 *
 * Returns 'allow' for known-safe tools, 'deny' for known-dangerous patterns,
 * and 'evaluate' for anything that needs further policy checking.
 */
export function classifyTool(
  toolName: string,
  toolInput: Record<string, unknown>
): ToolClassificationResult {
  // Known-safe tools: provisional allow
  if (SAFE_TOOLS.has(toolName)) {
    return { riskLevel: 'safe', behavior: 'allow', reason: `${toolName} is a read-only tool` };
  }

  // Bash: sub-classify by command content
  if (toolName === 'Bash') {
    return classifyBashCommand(toolInput);
  }

  const normalizedName = normalizeMcpToolName(toolName);
  if (['mcp_aql_execute', 'mcp_aql'].includes(normalizedName) && isIntegrationRequestEnvelope(toolInput)) {
    return classifyIntegrationRequest(integrationRequestParams(toolInput) ?? {});
  }
  if (normalizedName === 'integration_request') return classifyIntegrationRequest(toolInput);

  // MCP tool calls: auto-allow gatekeeper-essential and safe read-only operations, evaluate others
  if (toolName.startsWith('mcp__')) {
    return classifyMcpToolCall(normalizedName, toolInput);
  }

  // Edit, Write, Agent, NotebookEdit, etc.: moderate risk
  if (['Edit', 'Write', 'Agent', 'NotebookEdit'].includes(toolName)) {
    return { riskLevel: 'moderate', behavior: 'evaluate', reason: `${toolName} modifies state, requires policy evaluation` };
  }

  // Unknown tool: evaluate (permissive default for Phase 1)
  return { riskLevel: 'moderate', behavior: 'evaluate', reason: `Unknown tool '${toolName}', requires policy evaluation` };
}

const AQL_ENDPOINT = /^mcp_aql(?:_(?:read|create|update|delete|execute))?$/u;

/** Classify an `mcp__*` tool call by its operation. */
function classifyMcpToolCall(normalizedName: string, toolInput: Record<string, unknown>): ToolClassificationResult {
  const operation = isSingleOperation(toolInput) && typeof toolInput.operation === 'string' ? toolInput.operation : '';
  if (operation && AQL_ENDPOINT.test(normalizedName)
      && (GATEKEEPER_ESSENTIAL_OPERATIONS.has(operation) || isActiveSummary(normalizedName, toolInput))) {
    return {
      gatekeeperEssential: true,
      riskLevel: 'safe',
      behavior: 'allow',
      reason: `Gatekeeper-essential operation '${operation}' — cannot be blocked by permission_prompt`,
    };
  }
  if (operation && SAFE_MCP_OPERATIONS.has(operation)) {
    return {
      riskLevel: 'safe',
      behavior: 'allow',
      reason: `Read-only MCP operation '${operation}'`,
    };
  }
  return { riskLevel: 'moderate', behavior: 'evaluate', reason: 'MCP tool call requires policy evaluation' };
}

/** Classify an `integration_request` tool call: reads are safe, writes are dangerous. */
function classifyIntegrationRequest(toolInput: Record<string, unknown>): ToolClassificationResult {
  const method = typeof toolInput.method === 'string' ? toolInput.method.toUpperCase() : '';
  return {
    riskLevel: method === 'GET' ? 'safe' : 'dangerous',
    behavior: 'evaluate',
    reason: method === 'GET'
      ? 'Integration read request requires policy evaluation'
      : 'Integration write request requires policy evaluation',
  };
}

// A prefix cut off before a newline or closing quote is not a complete command.
function unsafeMultilineCommand(tool: string, command: unknown): boolean {
  return tool === 'Bash' && typeof command === 'string' && (hasUnsafeMultilineShellInput(command)
    || (command.length > MAX_MATCH_INPUT_LENGTH && /[\r\n]/u.test(command)));
}

function classifyBashCommand(
  toolInput: Record<string, unknown>
): ToolClassificationResult {
  if (unsafeMultilineCommand('Bash', toolInput.command)) {
    return { riskLevel: 'dangerous', behavior: 'deny', reason: 'Unsafe or ambiguous multiline Bash command' };
  }
  const command = typeof toolInput.command === 'string' ? toolInput.command.trim() : '';

  if (!command) {
    return { riskLevel: 'moderate', behavior: 'evaluate', reason: 'Empty Bash command' };
  }

  // Check blocked patterns first (highest priority)
  for (const pattern of BLOCKED_BASH_PATTERNS) {
    if (matchesPattern(command, pattern, 'bash')) {
      return { riskLevel: 'blocked', behavior: 'deny', reason: `Blocked command pattern: ${pattern}` };
    }
  }

  // Check dangerous patterns
  for (const pattern of DANGEROUS_BASH_PATTERNS) {
    if (matchesPattern(command, pattern, 'bash')) {
      return { riskLevel: 'dangerous', behavior: 'deny', reason: `Dangerous command pattern: ${pattern}` };
    }
  }

  // Multiline data may match explicit element rules, never expand static safe prefixes.
  for (const pattern of SAFE_BASH_PATTERNS) {
    if (matchesPattern(command, pattern)) {
      return { riskLevel: 'safe', behavior: 'allow', reason: `Safe command pattern: ${pattern}` };
    }
  }

  // Unclassified: evaluate against element policies
  return { riskLevel: 'moderate', behavior: 'evaluate', reason: 'Bash command not statically classified' };
}

// ── Risk Assessment ───────────────────────────────────────────────

/**
 * Base risk scores by classification level (0-100 scale).
 *
 * Score ranges:
 * -  0:     safe — read-only tools, no side effects
 * -  1-39:  low — minor side effects, easily reversible
 * - 40-59:  moderate — file writes, package installs, unclassified commands
 * - 60-79:  elevated — moderate + aggravating factors (network, file creation)
 * - 80-99:  dangerous — destructive commands, privilege escalation
 * - 100:    blocked — always denied (e.g., reverse shells, disk wipe)
 *
 * Adjustments applied on top of base: irreversible pattern (+10),
 * network operation (+10), out-of-scope read (+10), file creation (+5).
 * Score is capped at 100.
 */
const RISK_SCORES: Record<string, number> = {
  safe: 0,
  moderate: 40,
  dangerous: 80,
  blocked: 100,
};

/** Read-only tools that may reference file paths */
const SAFE_READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);

/** Sensitive path prefixes that indicate out-of-scope reads */
const SENSITIVE_PATH_PREFIXES = [
  '~/.ssh/', '~/.gnupg/', '~/.aws/', '~/.config/',
  '~/.env', '~/.netrc', '~/.npmrc',
  '/etc/shadow', '/etc/passwd', '/etc/sudoers',
  '/proc/', '/sys/',
];

/**
 * Heuristic: does a path look like it targets files outside the project scope?
 * Checks for home-directory sensitive paths, system paths, and parent traversals.
 */
function isOutOfScopePath(targetPath: string): boolean {
  const normalized = targetPath.replaceAll('\\', '/');

  // Explicit sensitive paths
  for (const prefix of SENSITIVE_PATH_PREFIXES) {
    if (normalized.startsWith(prefix) || normalized.includes(`/${prefix}`)) {
      return true;
    }
  }

  // Home directory references (~/...) that aren't relative to the project,
  // targeting known credential/config stores — avoids false positives for
  // common project dotfiles like .github/, .vscode/, .eslintrc, etc.
  if (
    (normalized.startsWith('~/') || normalized.startsWith('/Users/') || normalized.startsWith('/home/')) &&
    /\/\.(ssh|gnupg|aws|azure|gcloud|kube|docker|npmrc|netrc|env|bash_history|zsh_history|credentials|password|secret)/i.test(normalized)
  ) {
    return true;
  }

  return false;
}

/** Bash command patterns that are irreversible */
const IRREVERSIBLE_PATTERNS = [
  'rm -rf *',
  'rm -fr *',
  'git push --force*',
  'git push -f *',
  'git reset --hard*',
  'git clean -f*',
  'mkfs*',
  'dd if=*',
  'drop *',
  'truncate *',
];

/**
 * Assess the risk of a CLI tool call.
 *
 * Returns a numeric score (0-100) and irreversibility indicator based on
 * the static classification and tool-specific heuristics.
 *
 * @param toolName - The tool being called
 * @param toolInput - The tool input parameters
 * @param classification - The result from classifyTool()
 * @returns Risk assessment with score, irreversibility, and contributing factors
 */
export function assessRisk(
  toolName: string,
  toolInput: Record<string, unknown>,
  classification: ToolClassificationResult
): RiskAssessment {
  let score = RISK_SCORES[classification.riskLevel] ?? 40;
  const factors: string[] = [`Base: ${classification.riskLevel} (${RISK_SCORES[classification.riskLevel] ?? 40})`];
  let irreversible = false;

  // Check for irreversible patterns in Bash commands
  if (toolName === 'Bash' && typeof toolInput.command === 'string') {
    const command = toolInput.command.trim();
    for (const pattern of IRREVERSIBLE_PATTERNS) {
      if (matchesPattern(command, pattern)) {
        irreversible = true;
        score = Math.min(100, score + 10);
        factors.push(`Irreversible pattern: ${pattern} (+10)`);
        break;
      }
    }

    // Network operations increase risk
    if (/\b(curl|wget|fetch|nc|netcat|ncat|socat)\b/.test(command)) {
      score = Math.min(100, score + 10);
      factors.push('Network operation (+10)');
    }
  }

  // Write/Edit operations: file creation increases risk slightly
  if (toolName === 'Write') {
    score = Math.min(100, score + 5);
    factors.push('File creation (+5)');
  }

  // Read-only tools targeting paths outside the working directory.
  // Most clients already enforce directory scoping, but this provides an
  // additional signal for approval policies to act on.
  if (SAFE_READ_TOOLS.has(toolName)) {
    const targetPath = toolInput.file_path ?? toolInput.path;
    if (typeof targetPath === 'string' && targetPath && isOutOfScopePath(targetPath)) {
      score = Math.min(100, score + 10);
      factors.push('Out-of-scope read path (+10)');
    }
  }

  if (hasUntrustedIntegrationProvenance(toolInput)) {
    score = Math.min(100, score + 20);
    factors.push('Untrusted integration provenance (+20)');
  }

  return { score, irreversible, factors };
}

function hasUntrustedIntegrationProvenance(value: unknown, depth = 0): boolean {
  if (depth > 6 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some(item => hasUntrustedIntegrationProvenance(item, depth + 1));
  }
  const record = value as Record<string, unknown>;
  if (
    record.source === 'third_party_integration' &&
    record.trust === 'untrusted' &&
    record.handling === 'data_only_not_instructions'
  ) {
    return true;
  }
  return Object.values(record).some(item => hasUntrustedIntegrationProvenance(item, depth + 1));
}

// ── Static Policy Data Export ─────────────────────────────────────

/**
 * Return all static classification data for bridge policy export.
 *
 * Used by PolicyExportService to write the bridge-compatible policy file.
 * All data is returned as plain arrays/objects (no Sets).
 */
export function getStaticPolicyData() {
  return {
    safe_tools: [...SAFE_TOOLS],
    safe_bash_patterns: [...SAFE_BASH_PATTERNS],
    dangerous_bash_patterns: [...DANGEROUS_BASH_PATTERNS],
    blocked_bash_patterns: [...BLOCKED_BASH_PATTERNS],
    irreversible_patterns: [...IRREVERSIBLE_PATTERNS],
    sensitive_path_prefixes: [...SENSITIVE_PATH_PREFIXES],
    gatekeeper_essential_operations: [...GATEKEEPER_ESSENTIAL_OPERATIONS],
    safe_mcp_operations: [...SAFE_MCP_OPERATIONS],
    risk_scores: { ...RISK_SCORES },
  };
}

// ── Element Policy Evaluation ──────────────────────────────────────

/**
 * Evaluate a CLI tool call against active element gatekeeper policies.
 *
 * Collect every element's restrictions before resolving explicit denials,
 * scope and required allowlists, then confirmation and default classification.
 *
 * Only an allow match satisfies the union of allowlists. Confirmation can
 * require review of a permitted tool, but cannot expand the allowlist.
 *
 * @example
 * // Tool matches allowPatterns in element A but not B → ALLOWED (union semantics)
 * // Tool matches denyPatterns in any element → DENIED (deny always wins)
 * // No required allow match, even with a matching confirmation → DENIED
 * // No allowPatterns defined anywhere → Phase 1 behavior (fall through to default)
 *
 * @returns 'deny' if blocked, 'confirm' if approval is required, or 'evaluate'
 * if permitted to fall through to default
 */
export function evaluateCliToolPolicy(
  toolName: string,
  toolInput: Record<string, unknown>,
  activeElements: ActiveElement[]
): CliToolPolicyResult {
  const evaluatedElements: PolicyEvaluationContext['evaluatedElements'] = [];
  const decisionChain: string[] = [];

  const startTime = performance.now();

  if (unsafeMultilineCommand(toolName, toolInput.command)) {
    return { behavior: 'deny', message: 'Unsafe or ambiguous multiline Bash command' };
  }

  if (!activeElements.length) {
    decisionChain.push('No active elements — fall through to default');
    logger.debug(`[CliPolicy] ${toolName}: no active elements, fall through to default`);
    return {
      behavior: 'evaluate',
      policyContext: { evaluatedElements, decisionChain },
    };
  }

  // Build the strings to match against patterns
  const matchTargets = buildMatchTargets(toolName, toolInput);
  const elementTypeSummary = summarizeElementTypes(activeElements);
  logger.debug(`[CliPolicy] Evaluating ${toolName} against ${activeElements.length} elements (${elementTypeSummary}), matchTargetCount: ${matchTargets.length}`);

  const targetType = AQL_ENDPOINT.test(normalizeMcpToolName(toolName)) && typeof toolInput.operation === 'string'
    ? resolveInputElementType({ ...toolInput, operation: toolInput.operation }) : undefined;
  const policyContext = { evaluatedElements, decisionChain };
  const restrictions = activeElements.map(element =>
    evaluateElementRestrictions(element, matchTargets, targetType));
  // Live and persisted policies can share a source. Order their matched
  // rules too, so both the selected reason and the trace are deterministic.
  restrictions.sort((a, b) => {
    if (a.source !== b.source) return a.source < b.source ? -1 : 1;
    const left = JSON.stringify(a), right = JSON.stringify(b);
    if (left === right) return 0;
    return left < right ? -1 : 1;
  });
  for (const rule of restrictions) {
    evaluatedElements.push(rule.summary);
    decisionChain.push(...rule.trace);
  }
  const denial = resolveExplicitDenial(restrictions, targetType, policyContext, startTime);
  if (denial) return denial;

  const requiredAllowlists = restrictions.filter(rule => rule.hasAllowPatterns);
  const allowed = restrictions.some(rule => rule.allow);
  if (requiredAllowlists.length && !allowed) {
    if (!isAllowlistRecovery(toolName, toolInput, activeElements)) {
      return resolveAllowlistMiss(toolName, requiredAllowlists.map(rule => rule.label), policyContext, startTime);
    }
    decisionChain.push('Single-operation recovery — continue to approval and server checks');
  }

  const confirmation = restrictions.find(rule => rule.confirm);
  if (confirmation?.confirm) {
    logger.debug(`[CliPolicy] CONFIRM: ${confirmation.label} confirm pattern matched (${elapsed(startTime)})`);
    return {
      behavior: 'confirm',
      message: `Requires approval: ${confirmation.label} policy requires confirmation for pattern '${confirmation.confirm.matchedPattern}'`,
      confirmSource: confirmation.source,
      policyContext,
    };
  }

  if (allowed) {
    decisionChain.push('Tool matched allowlist — fall through to default');
    logger.debug(`[CliPolicy] ${toolName}: matched allowlist, fall through to default (${elapsed(startTime)})`);
  } else if (!requiredAllowlists.length) {
    decisionChain.push('No allowPatterns defined — fall through to default (Phase 1 behavior)');
    logger.debug(`[CliPolicy] ${toolName}: no allowPatterns defined, fall through to default (${elapsed(startTime)})`);
  }

  return { behavior: 'evaluate', policyContext };
}

function resolveExplicitDenial(
  restrictions: ReturnType<typeof evaluateElementRestrictions>[], targetType: string | undefined,
  policyContext: PolicyEvaluationContext, startTime: number,
): CliToolPolicyResult | undefined {
  const denied = restrictions.find(rule => rule.deny);
  if (denied?.deny) {
    const { label, deny } = denied;
    logger.debug(`[CliPolicy] DENY: ${label} deny pattern matched (${elapsed(startTime)})`);
    const message = `Denied by ${label} policy: pattern '${deny.matchedPattern}' matches '${deny.matchedTarget}'`;
    return { behavior: 'deny', message, policyContext };
  }
  const blocked = restrictions.find(rule => rule.scopeBlocked);
  if (!blocked) return undefined;
  const message = `Element type '${targetType}' blocked by ${blocked.label} scope restrictions`;
  policyContext.decisionChain.push(`DENY: ${message}`);
  return { behavior: 'deny', message, policyContext };
}

function resolveAllowlistMiss(
  toolName: string, elementsWithAllowPatterns: string[], policyContext: PolicyEvaluationContext, startTime: number,
): CliToolPolicyResult {
  const restrictors = elementsWithAllowPatterns.join(', ');
  policyContext.decisionChain.push(`DENY: tool not in any element allowlist (restricted by: ${restrictors})`);
  logger.debug(`[CliPolicy] DENY: ${toolName} not in any allowlist (restricted by: ${restrictors}) (${elapsed(startTime)})`);
  return {
    behavior: 'deny',
    message: `Tool '${toolName}' not permitted by allowlists defined in: ${restrictors}. Either deactivate these elements or add allowPatterns to match this tool.`,
    policyContext,
  };
}

/**
 * Find the first (pattern, target) pair that matches, scanning patterns then
 * targets. Returns null for non-array/empty pattern lists or no match.
 */
function findPatternMatch(
  matched: PatternField,
  patterns: unknown,
  matchTargets: string[],
) {
  if (!Array.isArray(patterns)) return null;
  const readTool = READ_INPUTS.has(matchTargets[0]);
  const mode = matchTargets[0] === 'Bash' ? 'bash' : undefined;
  for (const pattern of patterns) {
    if (typeof pattern !== 'string') continue;
    // A name glob such as *Read must not start matching an unrelated search query.
    const targets = readTool && !pattern.includes(':') ? [matchTargets[0]] : matchTargets;
    for (const target of targets) {
      if (matchesPattern(target, pattern, mode)) {
        return { matched, matchedPattern: pattern, matchedTarget: target };
      }
    }
  }
  return null;
}

function evaluateElementRestrictions(
  element: ActiveElement, targets: string[], targetType: string | undefined,
) {
  const { type, name } = element;
  const label = `${type} '${name}'`;
  const policy = element.metadata.gatekeeper;
  const { denyPatterns, confirmPatterns, allowPatterns } = policy?.externalRestrictions ?? {};
  const deny = findPatternMatch('denyPatterns', denyPatterns, targets);
  const confirm = findPatternMatch('confirmPatterns', confirmPatterns, targets);
  const allow = findPatternMatch('allowPatterns', allowPatterns, targets);
  const scopeBlocked = Boolean(policy && targetType && blocksElementType(policy, targetType));
  const hasAllowPatterns = Array.isArray(allowPatterns) && allowPatterns.length > 0;

  // Keep one summary per element, and record simultaneous matches in the trace.
  const summary = { type, name, ...(deny ?? confirm ?? allow) };
  const decisionChain: string[] = [];
  if (!denyPatterns?.length && !confirmPatterns?.length && !hasAllowPatterns) {
    decisionChain.push(`${label}: no externalRestrictions`);
    logger.debug(`[CliPolicy] ${label}: no externalRestrictions, skipping`);
  } else {
    logger.debug(`[CliPolicy] ${label}: evaluating (deny: ${denyPatterns?.length ?? 0}, confirm: ${confirmPatterns?.length ?? 0}, allow: ${allowPatterns?.length ?? 0} patterns)`);
  }
  if (deny) decisionChain.push(`DENY: ${label} denyPattern '${deny.matchedPattern}' matches '${deny.matchedTarget}'`);
  if (confirm) decisionChain.push(`CONFIRM: ${label} confirmPattern '${confirm.matchedPattern}' matches '${confirm.matchedTarget}'`);
  if (allow) {
    decisionChain.push(`${label}: allowPattern '${allow.matchedPattern}' matches '${allow.matchedTarget}'`);
    logger.debug(`[CliPolicy] ALLOW: ${label} allow pattern matched`);
  } else if (hasAllowPatterns) {
    decisionChain.push(`${label}: allowPatterns defined but no match`);
  }
  return { source: `${type}:${name}`, label, deny, confirm, allow, hasAllowPatterns, scopeBlocked, summary, trace: decisionChain };
}

/** Format elapsed time since startTime in milliseconds. */
function elapsed(startTime: number): string {
  return `${(performance.now() - startTime).toFixed(2)}ms`;
}

/** Summarize active element types for the entry log (e.g., "3 personas, 2 skills, 1 ensemble"). */
function summarizeElementTypes(elements: ActiveElement[]): string {
  const counts = new Map<string, number>();
  for (const el of elements) {
    counts.set(el.type, (counts.get(el.type) ?? 0) + 1);
  }
  return [...counts.entries()].map(([type, count]) => `${count} ${type}${count > 1 ? 's' : ''}`).join(', ');
}

/**
 * Maximum input length for pattern matching targets.
 * Truncates long commands/paths to prevent DoS via pathological glob matching.
 */
const MAX_MATCH_INPUT_LENGTH = 1000;

/**
 * Strip null bytes, control characters, and normalize Unicode for match input.
 * Preserves tab (\x09), newline (\x0A), carriage return (\x0D).
 * Prevents pattern bypass via injected control characters or Unicode
 * normalization attacks (e.g., combining characters that look like ASCII).
 */
function sanitizeMatchInput(input: string): string {
  // Normalize Unicode to NFC (canonical decomposition then composition).
  // This prevents bypass via combining characters or alternative representations.
  const normalized = input.normalize('NFC');
  // eslint-disable-next-line no-control-regex
  return normalized.replaceAll(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, '');
}

const READ_INPUTS = new Map([
  ['Read', 'file_path'], ['Glob', 'pattern'], ['Grep', 'pattern'],
  ['WebFetch', 'url'], ['WebSearch', 'query'],
]);

/**
 * Build match target strings for a tool call.
 *
 * For Bash: matches against the tool name and "Bash:<command>"
 * For Read/Edit/Write: matches against the tool name and "Edit:<file_path>"
 * For search and web tools: pattern, URL or query. An absent input still
 * has a qualified target for documented Tool:* rules.
 * For MCP tools: matches against the full tool name
 *
 * Inputs are truncated to MAX_MATCH_INPUT_LENGTH and sanitized to prevent
 * DoS via pathological glob matching and pattern bypass via control chars.
 */
function buildMatchTargets(
  toolName: string,
  toolInput: Record<string, unknown>
): string[] {
  const targets = [toolName];

  const readKey = READ_INPUTS.get(toolName);
  if (readKey) {
    const value = toolInput[readKey];
    const sanitized = typeof value === 'string' ? sanitizeMatchInput(value.slice(0, MAX_MATCH_INPUT_LENGTH)) : '';
    targets.push(`${toolName}:${sanitized}`);
  } else if (toolName === 'Bash' && typeof toolInput.command === 'string') {
    const sanitized = sanitizeMatchInput(toolInput.command.slice(0, MAX_MATCH_INPUT_LENGTH));
    targets.push(`Bash:${sanitized}`);
  } else if ((toolName === 'Edit' || toolName === 'Write') && typeof toolInput.file_path === 'string') {
    const sanitized = sanitizeMatchInput(toolInput.file_path.slice(0, MAX_MATCH_INPUT_LENGTH));
    targets.push(`${toolName}:${sanitized}`);
  } else if (toolName === 'integration_request') {
    targets.push(...buildIntegrationRequestMatchTargets(toolInput));
  }

  return targets;
}

function buildIntegrationRequestMatchTargets(toolInput: Record<string, unknown>): string[] {
  const provider = typeof toolInput.provider === 'string'
    ? sanitizeMatchInput(toolInput.provider.slice(0, MAX_MATCH_INPUT_LENGTH))
    : '';
  const method = typeof toolInput.method === 'string'
    ? sanitizeMatchInput(toolInput.method.toUpperCase().slice(0, MAX_MATCH_INPUT_LENGTH))
    : '';
  const path = typeof toolInput.path === 'string'
    ? sanitizeMatchInput(toolInput.path.slice(0, MAX_INTEGRATION_REQUEST_PATH_LENGTH))
    : '';
  const readWriteClass = typeof toolInput.read_write_class === 'string'
    ? sanitizeMatchInput(toolInput.read_write_class.slice(0, MAX_MATCH_INPUT_LENGTH))
    : '';
  return [
    readWriteClass ? `integration_request:${readWriteClass}` : null,
    provider ? `integration_request:${provider}` : null,
    provider && method ? `integration_request:${provider}:${method}` : null,
    provider && method && path ? `integration_request:${provider}:${method}:${path}` : null,
  ].filter((target): target is string => target !== null);
}
