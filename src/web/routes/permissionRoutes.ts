/**
 * Permission evaluation HTTP routes and decision tracking.
 *
 * Provides:
 * - POST /evaluate_permission — evaluates tool permissions via MCP-AQL
 * - GET /permissions/status — returns current policies and recent decisions
 * - Decision tracking ring buffer for the live dashboard feed
 */

import express, { Router, type Response, type Request } from 'express';
import { homedir } from 'node:os';
import { appendPermissionDiagnostic } from '../../../scripts/permission-hook-diagnostics.mjs';
import { parseModelIntegrity, integrityWarning, type ModelIntegrity } from '../../utils/modelIntegrity.js';
import { PermissionHookCredentials, type HookCredentialVerifier, type VerifiedHookCredential } from '../../utils/permissionHookCredentials.js';
import { LocalHookSessionDirectory } from '../../utils/localPermissionHookSessions.js';
import { HOOK_PLATFORM_LABELS } from '../../utils/hookPlatforms.js';
import {
  evaluateHookSessions, selectHookSessions, HookInstallationLimiter,
  type HookEvaluationInput, type HookPolicyResult, type HookSessionDirectory,
} from '../../utils/permissionHookSessions.js';
import { logger } from '../../utils/logger.js';
import type { MCPAQLHandler } from '../../handlers/mcp-aql/MCPAQLHandler.js';
import {
  formatPermissionResponse,
  PERMISSION_RATE_LIMIT_OUTAGE,
} from '../../handlers/mcp-aql/evaluatePermission.js';
import { canPublishPermissionPort } from '../../utils/permissionHookReadiness.js';
import { ensureLatestPortFile } from '../portDiscovery.js';
import {
  getLastPermissionHookStartupRepairSummary,
  getPermissionHookDiagnosticsPath,
  getPermissionHookRunDir,
  getPermissionHookStatusAsync,
  readLastPermissionHookDiagnostic,
  reconcilePermissionHookStatus,
  summarizePermissionHookHealth,
} from '../../utils/permissionHooks.js';

import {
  type PermissionAuthorityHost,
  type PermissionAuthorityMode,
  PERMISSION_AUTHORITY_HOSTS,
  PERMISSION_AUTHORITY_MODES,
  readPermissionAuthorityState,
  setPermissionAuthorityMode,
} from '../../utils/permissionAuthority.js';

// ── Permission Decision Tracking ─────────────────────────────────────────────
// Ring buffer of recent permission decisions for the live dashboard feed.

interface PermissionDecision {
  id: string;
  timestamp: string;
  session_id?: string;
  turn_id?: string;
  tool_use_id?: string;
  transcript_path?: string;
  cwd?: string;
  model?: string;
  tool_name: string;
  command?: string;
  decision: string;
  reason?: string;
  platform?: string;
  target?: string;
  targetLabel?: string;
  details?: PermissionDecisionDetail[];
}

interface PermissionDecisionDetail {
  label: string;
  value: string;
  monospace?: boolean;
}

type PermissionDecisionTargetKey =
  | 'file_path'
  | 'path'
  | 'url'
  | 'pattern'
  | 'query'
  | 'element_name'
  | 'request_id';

interface PermissionDecisionInput extends Record<string, unknown> {
  command?: string;
  file_path?: string;
  path?: string;
  url?: string;
  pattern?: string;
  query?: string;
  element_name?: string;
  request_id?: string;
}

interface PermissionDecisionTargetDescriptor {
  key: PermissionDecisionTargetKey;
  label: string;
  monospace?: boolean;
}

interface KnownPolicySession {
  sessionId: string;
  displayName: string;
  source: 'policy';
}

interface PermissionDecisionContext {
  session_id?: string;
  turn_id?: string;
  tool_use_id?: string;
  transcript_path?: string;
  cwd?: string;
  model?: string;
}

const PERMISSION_ROUTE_RATE_LIMIT_REQUESTS = 120;
const PERMISSION_ROUTE_RATE_LIMIT_WINDOW_MS = 60_000;
const DECISION_BUFFER_SIZE = 200;
const PERMISSION_OUTAGES = {
  session_initializing: { status: 503, reason: 'The MCP connection is still loading hook policy.' },
  session_unavailable: { status: 503, reason: 'The hook connection has no verified policy session.' },
  rate_limited: { status: 429, reason: PERMISSION_RATE_LIMIT_OUTAGE.reason },
  invalid_request: { status: 400, reason: 'A valid tool name is required.' },
  evaluation_failed: { status: 503, reason: 'Permission evaluation could not complete.' },
  invalid_decision: { status: 503, reason: 'Permission evaluation returned an invalid decision.' },
} as const;
type PermissionOutageCode = keyof typeof PERMISSION_OUTAGES;

interface PermissionDecisionTracker {
  trackDecision(
    context: PermissionDecisionContext,
    toolName: string,
    input: PermissionDecisionInput,
    result: Record<string, unknown>,
    platform: string,
  ): void;
  getRecentDecisions(): PermissionDecision[];
}

const CONTEXT_DETAIL_FIELDS: Array<{
  key: keyof PermissionDecisionContext;
  label: string;
  monospace?: boolean;
}> = [
  { key: 'session_id', label: 'Session', monospace: true },
  { key: 'turn_id', label: 'Turn', monospace: true },
  { key: 'tool_use_id', label: 'Tool Use', monospace: true },
  { key: 'transcript_path', label: 'Transcript', monospace: true },
  { key: 'cwd', label: 'Workspace', monospace: true },
  { key: 'model', label: 'Model', monospace: true },
];

/** Extract a string field from a record, trying multiple keys in order */
function extractString(obj: Record<string, unknown>, keys: string[], fallback: string): string {
  for (const key of keys) {
    const val = obj?.[key];
    if (typeof val === 'string') return val;
  }
  return fallback;
}

function isEmptyObject(value: Record<string, unknown>): boolean {
  return Object.keys(value).length === 0;
}

function extractDecision(result: Record<string, unknown>, platform?: string): string {
  if (result.status === 'outage') return 'outage';
  const nested = result.hookSpecificOutput;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const nestedDecision = (nested as Record<string, unknown>).permissionDecision;
    if (typeof nestedDecision === 'string') return nestedDecision;
  }

  if (typeof result.permission === 'string') return result.permission;
  if (typeof result.decision === 'string') return result.decision;
  if (typeof result.behavior === 'string') return result.behavior;
  if (typeof result.allowed === 'boolean') return result.allowed ? 'allow' : 'deny';
  if (platform === 'codex' && isEmptyObject(result)) return 'allow';
  return 'unknown';
}

function normalizeOptionalRequestString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;

  const normalized = value.normalize('NFC');
  return normalized === '' ? undefined : normalized;
}

function extractReason(result: Record<string, unknown>): string {
  const nested = result.hookSpecificOutput;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const nestedReason = (nested as Record<string, unknown>).permissionDecisionReason;
    if (typeof nestedReason === 'string') return nestedReason;
  }

  return extractString(result, ['reason', 'message'], '');
}

function buildDecisionDetails(
  toolName: string,
  input: PermissionDecisionInput,
  result: Record<string, unknown>,
  platform: string,
  context: PermissionDecisionContext,
): { target?: string; targetLabel?: string; details: PermissionDecisionDetail[] } {
  const details: PermissionDecisionDetail[] = [];

  if (platform) {
    details.push({ label: 'Platform', value: platform === 'custom' ? HOOK_PLATFORM_LABELS.custom : platform, monospace: true });
  }

  if (toolName === 'Bash' && typeof input.command === 'string' && input.command !== '') {
    details.push({ label: 'Command', value: input.command, monospace: true });
  }

  for (const descriptor of CONTEXT_DETAIL_FIELDS) {
    const value = context[descriptor.key];
    if (typeof value === 'string') {
      details.push({ label: descriptor.label, value, monospace: descriptor.monospace });
    }
  }

  const targetDescriptors: PermissionDecisionTargetDescriptor[] = [
    { key: 'file_path', label: 'File', monospace: true },
    { key: 'path', label: 'Path', monospace: true },
    { key: 'url', label: 'URL' },
    { key: 'pattern', label: 'Pattern', monospace: true },
    { key: 'query', label: 'Query' },
    { key: 'element_name', label: 'Element', monospace: true },
    { key: 'request_id', label: 'Request', monospace: true },
  ];

  let target: string | undefined;
  let targetLabel: string | undefined;

  for (const descriptor of targetDescriptors) {
    const value = input[descriptor.key];
    if (typeof value !== 'string' || value === '') {
      continue;
    }

    target = value;
    targetLabel = descriptor.label;
    details.push({ label: descriptor.label, value, monospace: descriptor.monospace });
    break;
  }

  const matchedPattern = extractString(result, ['matched_pattern', 'matchedPattern'], '');
  if (matchedPattern !== '') {
    details.push({ label: 'Matched Pattern', value: matchedPattern, monospace: true });
  }

  const policySource = extractString(result, ['policy_source', 'policySource'], '');
  if (policySource !== '') {
    details.push({ label: 'Policy Source', value: policySource, monospace: true });
  }

  return { target, targetLabel, details };
}

function createPermissionDecisionTracker(bufferSize = DECISION_BUFFER_SIZE): PermissionDecisionTracker {
  const recentDecisions: PermissionDecision[] = [];
  let decisionCounter = 0;

  return {
    trackDecision(
      context: PermissionDecisionContext,
      toolName: string,
      input: PermissionDecisionInput,
      result: Record<string, unknown>,
      platform: string,
    ): void {
      const detailState = buildDecisionDetails(toolName, input, result, platform, context);
      const entry: PermissionDecision = {
        id: `d-${++decisionCounter}`,
        timestamp: new Date().toISOString(),
        ...(context.session_id ? { session_id: context.session_id } : {}),
        ...(context.turn_id ? { turn_id: context.turn_id } : {}),
        ...(context.tool_use_id ? { tool_use_id: context.tool_use_id } : {}),
        ...(context.transcript_path ? { transcript_path: context.transcript_path } : {}),
        ...(context.cwd ? { cwd: context.cwd } : {}),
        ...(context.model ? { model: context.model } : {}),
        tool_name: toolName,
        command: toolName === 'Bash' && typeof input?.command === 'string' ? input.command : undefined,
        decision: extractDecision(result, platform),
        reason: extractReason(result),
        platform,
        target: detailState.target,
        targetLabel: detailState.targetLabel,
        details: detailState.details,
      };
      recentDecisions.unshift(entry);
      if (recentDecisions.length > bufferSize) {
        recentDecisions.length = bufferSize;
      }
    },
    getRecentDecisions(): PermissionDecision[] {
      return recentDecisions;
    },
  };
}

function mergeRuleArrays(...sources: unknown[]): string[] {
  const merged = new Set<string>();
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const entry of source) {
      if (typeof entry === 'string' && entry !== '') {
        merged.add(entry);
      }
    }
  }
  return Array.from(merged);
}

function normalizePolicyElements(elements: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return elements.map((element) => ({
    ...element,
    element_name: resolveElementName(element),
    allowRules: mergeRuleArrays(element.allowPatterns, element.allowOperations),
    confirmRules: mergeRuleArrays(element.confirmPatterns, element.confirmOperations),
    denyRules: mergeRuleArrays(element.denyPatterns, element.denyOperations),
    invalidGatekeeperPolicy: !!element.invalidGatekeeperPolicy,
    invalidGatekeeperMessage: typeof element.invalidGatekeeperMessage === 'string' ? element.invalidGatekeeperMessage : undefined,
  }));
}

function resolveElementName(element: Record<string, unknown>): string {
  if (typeof element.element_name === 'string') return element.element_name;
  if (typeof element.name === 'string') return element.name;
  return '';
}

/** Helper to extract single result from MCP-AQL batch response */
function asSingleResult(results: unknown): { success: boolean; data?: unknown; error?: string } {
  if (Array.isArray(results)) return results[0] || { success: false, error: 'Empty result' };
  return results as { success: boolean; data?: unknown; error?: string };
}

function extractKnownPolicySessions(elements: Array<Record<string, unknown>>): KnownPolicySession[] {
  const seen = new Set<string>();
  const knownSessions: KnownPolicySession[] = [];

  for (const element of elements) {
    const sessionIds = Array.isArray(element.sessionIds) ? element.sessionIds : [];
    for (const sessionId of sessionIds) {
      if (typeof sessionId !== 'string' || sessionId === '' || seen.has(sessionId)) {
        continue;
      }

      seen.add(sessionId);
      knownSessions.push({
        sessionId,
        displayName: sessionId,
        source: 'policy',
      });
    }
  }

  return knownSessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}

async function selfHealLatestPermissionPortFile(port: number | undefined): Promise<void> {
  if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0) {
    return;
  }

  try {
    if (await canPublishPermissionPort()) await ensureLatestPortFile(port);
  } catch (err) {
    logger.debug('[WebUI/Gateway] Could not refresh permission-server.port', {
      error: err instanceof Error ? err.message : String(err),
      port,
    });
  }
}

async function resolveInstalledPermissionAuthorityHosts(
  homeDir: string,
  authorityState: Awaited<ReturnType<typeof readPermissionAuthorityState>>,
  autoRepairHookAssets: boolean,
): Promise<PermissionAuthorityHost[]> {
  const installedStatuses = await Promise.all(
    PERMISSION_AUTHORITY_HOSTS.map(async (host) => ({
      host,
      status: await reconcilePermissionHookStatus(host, { homeDir, autoRepair: autoRepairHookAssets }),
    })),
  );

  const installedHosts = installedStatuses
    .filter(({ status }) => status.installed)
    .map(({ host }) => host);

  const persistedHosts = Object.keys(authorityState.hosts || {}).filter((host): host is PermissionAuthorityHost =>
    (PERMISSION_AUTHORITY_HOSTS as readonly string[]).includes(host),
  );

  return Array.from(new Set(installedHosts.concat(persistedHosts)));
}

/**
 * Register permission-related routes on a gateway router.
 * Must be called with the MCP-AQL handler for policy evaluation.
 */
export interface RegisterPermissionRoutesOptions {
  homeDir?: string;
  autoRepairHookAssets?: boolean;
  verifyHookCredential?: HookCredentialVerifier;
  hookSessions?: HookSessionDirectory;
  /** Only POST evaluation mounts before general console auth; every other route remains protected. */
  evaluationRouter?: Router;
}

function respondWithPermissionOutage(
  res: Response,
  tracker: PermissionDecisionTracker,
  platform: string,
  code: PermissionOutageCode,
  context: PermissionDecisionContext,
  toolName = '(unknown)',
): void {
  const { status, reason } = PERMISSION_OUTAGES[code];
  const payload = { status: 'outage', code, reason };
  tracker.trackDecision(context, toolName, {}, payload, platform);
  res.status(status).json(payload);
}

/** Session claims never contribute authority, even when they match a real connection. */
function hasClaimedHookSession(req: Request): boolean {
  return ['session_id', 'sessionId'].some(key => Object.hasOwn(req.body ?? {}, key) || Object.hasOwn(req.query, key)) ||
    ['session_id', 'session-id', 'x-session-id', 'x-dollhouse-session-id', 'mcp-session-id'].some(key => Object.hasOwn(req.headers, key));
}

async function authenticateHookRequest(req: Request, verify: HookCredentialVerifier, claimedPlatform: string): Promise<VerifiedHookCredential | null> {
  try {
    const credential = await verify(req.headers.authorization);
    if (credential?.scope !== 'permission:evaluate' || hasClaimedHookSession(req) ||
        (req.body?.platform !== undefined && claimedPlatform !== credential.hostPlatform)) return null;
    return credential;
  } catch { return null; }
}

/** A cold connection contributes no authority. Recheck the union before returning a decision. */
async function evaluateInstalledHook(
  directory: HookSessionDirectory,
  credential: VerifiedHookCredential,
  context: PermissionDecisionContext,
  input: HookEvaluationInput,
): Promise<HookPolicyResult> {
  const { hostPlatform, pinnedSessionId } = credential;
  const candidates = await directory.list(hostPlatform, pinnedSessionId);
  const selected = selectHookSessions(credential, candidates);
  if (!selected) {
    const cold = !pinnedSessionId && await directory.isInitializing?.(hostPlatform);
    return { status: 'outage', code: cold ? 'session_initializing' : 'session_unavailable' };
  }
  context.session_id = selected.length === 1 ? selected[0].id : undefined;
  const outcome = await evaluateHookSessions(selected, input);
  // Membership uncertainty cannot weaken a verified denial. An explicit pin
  // depends only on the verified connection checked by evaluateHookSessions.
  if (pinnedSessionId || ('decision' in outcome && outcome.decision === 'deny')) return outcome;
  if ('decision' in outcome && await directory.isInitializing?.(hostPlatform)) {
    return { status: 'outage', code: 'session_initializing' };
  }
  if (directory.isCurrent && !await directory.isCurrent(hostPlatform, candidates)) {
    return { status: 'outage', code: 'session_unavailable' };
  }
  return outcome;
}

async function recordIntegrity(path: string, report: ModelIntegrity) {
  for (const key of report.anomalies) {
    await appendPermissionDiagnostic(path, {
      platform: 'claude_code', stage: 'model_integrity', outcome: key.replace('.', '_'),
    });
  }
}

export function registerPermissionRoutes(
  router: Router,
  handler: MCPAQLHandler,
  options: RegisterPermissionRoutesOptions = {},
): void {
  const authorityHomeDir = options.homeDir ?? homedir();
  const autoRepairHookAssets = options.autoRepairHookAssets ?? process.env.NODE_ENV !== 'test';
  const decisionTracker = createPermissionDecisionTracker();
  const runDir = getPermissionHookRunDir(authorityHomeDir);
  const verifyCredential = options.verifyHookCredential ?? new PermissionHookCredentials(runDir).verify;
  const hookSessions = options.hookSessions ?? new LocalHookSessionDirectory(runDir);
  /**
   * POST /api/evaluate_permission
   * Permission evaluation endpoint for PreToolUse hooks.
   * Routes through evaluate_permission MCP-AQL READ operation.
   * Evaluation failures are reported to the hook as outages.
   */
  const permissionLimiter = new HookInstallationLimiter(
    PERMISSION_ROUTE_RATE_LIMIT_REQUESTS,
    PERMISSION_ROUTE_RATE_LIMIT_WINDOW_MS,
  );
  (options.evaluationRouter ?? router).post('/evaluate_permission', express.json(), async (req, res) => {

    const body = (req.body ?? {}) as {
      tool_name?: string;
      model_integrity?: unknown;
      input?: PermissionDecisionInput;
      platform?: string;
      session_id?: string;
      turn_id?: string;
      tool_use_id?: string;
      transcript_path?: string;
      cwd?: string;
      model?: string;
    };
    let platform = typeof body.platform === 'string' ? body.platform.normalize('NFC') : 'claude_code';

    // Unicode normalization (NFC) on string inputs to prevent homograph attacks
    const tool_name = normalizeOptionalRequestString(body.tool_name)?.trim() || undefined;
    const context: PermissionDecisionContext = {
      turn_id: normalizeOptionalRequestString(body.turn_id),
      tool_use_id: normalizeOptionalRequestString(body.tool_use_id),
      transcript_path: normalizeOptionalRequestString(body.transcript_path),
      cwd: normalizeOptionalRequestString(body.cwd),
      model: normalizeOptionalRequestString(body.model),
    };
    const input = body.input;

    const credential = await authenticateHookRequest(req, verifyCredential, platform);
    if (!credential) {
      respondWithPermissionOutage(res, decisionTracker, platform, 'session_unavailable', context, tool_name);
      return;
    }
    if (!permissionLimiter.tryAcquire(credential.installationId + ':' + credential.hostPlatform)) {
      respondWithPermissionOutage(res, decisionTracker, credential.hostPlatform, 'rate_limited', context, tool_name);
      return;
    }
    platform = credential.hostPlatform;
    if (!tool_name) {
      respondWithPermissionOutage(res, decisionTracker, platform, 'invalid_request', context);
      return;
    }

    const report = platform === 'claude_code' ? parseModelIntegrity(body.model_integrity) : undefined;
    if (report) {
      void recordIntegrity(getPermissionHookDiagnosticsPath(authorityHomeDir), report).catch(() => {
        // Best-effort diagnostics must never interrupt Gatekeeper.
      });
    }
    const startMs = Date.now();
    try {
      const outcome = await evaluateInstalledHook(hookSessions, credential, context, {
        tool_name, input: input || {}, ...(context.cwd ? { cwd: context.cwd } : {}),
      });
      const elapsedMs = Date.now() - startMs;
      if ('status' in outcome) {
        const code = Object.hasOwn(PERMISSION_OUTAGES, outcome.code) ? outcome.code as PermissionOutageCode : 'evaluation_failed';
        respondWithPermissionOutage(res, decisionTracker, platform, code, context, tool_name);
        return;
      }
      const result = formatPermissionResponse(outcome.decision, credential.hostPlatform, input || {}, outcome.reason);
      const decision = extractDecision(result, platform);
      logger.debug(`[WebUI/Gateway] evaluate_permission: ${tool_name} → ${decision} (${elapsedMs}ms)`);

      // Track decision for live dashboard feed
      decisionTracker.trackDecision(context, tool_name, input || {}, result, platform);

      res.json({ ...result, ...integrityWarning(report), _dollhouseHook: { version: 1, installationId: credential.installationId } });
    } catch {
      const elapsedMs = Date.now() - startMs;
      logger.error(`[WebUI/Gateway] evaluate_permission error (${elapsedMs}ms)`);
      respondWithPermissionOutage(res, decisionTracker, platform, 'session_unavailable', context, tool_name);
    }
  });

  /**
   * GET /api/permissions/status
   * Returns current permission policies and recent decisions
   * for the live permissions dashboard.
   */
  router.get('/permissions/status', async (req, res) => {
    try {
      await selfHealLatestPermissionPortFile(req.socket.localPort);

      const sessionId = typeof req.query['sessionId'] === 'string' && req.query['sessionId']
        ? req.query['sessionId']
        : undefined;

      const opResult = asSingleResult(await handler.handleRead({
        operation: 'get_effective_cli_policies',
        params: {
          reporting_scope: 'dashboard',
          ...(sessionId ? { session_id: sessionId } : {}),
        },
      }));

      if (!opResult.success) {
        res.status(500).json({ error: opResult.error || 'Failed to get policies' });
        return;
      }

      const data = opResult.data as Record<string, unknown>;
      const authorityState = await readPermissionAuthorityState(authorityHomeDir);
      const installedAuthorityHosts = await resolveInstalledPermissionAuthorityHosts(
        authorityHomeDir,
        authorityState,
        autoRepairHookAssets,
      );
      const hookHost = typeof data.hookHost === 'string' ? data.hookHost : undefined;
      const hookStatus = hookHost
        ? await reconcilePermissionHookStatus(hookHost, { homeDir: authorityHomeDir, autoRepair: autoRepairHookAssets })
        : await getPermissionHookStatusAsync(authorityHomeDir);
      const elements = normalizePolicyElements((data.elements || []) as Array<Record<string, unknown>>);

      const denyPatterns = (data.combinedDenyPatterns as string[] | undefined) ?? [];
      const allowPatterns = (data.combinedAllowPatterns as string[] | undefined) ?? [];
      const confirmPatterns = (data.combinedConfirmPatterns as string[] | undefined) ?? [];
      const denyOperations = (data.combinedDenyOperations as string[] | undefined) ?? [];
      const allowOperations = (data.combinedAllowOperations as string[] | undefined) ?? [];
      const confirmOperations = (data.combinedConfirmOperations as string[] | undefined) ?? [];

      const hookStartupRepair = getLastPermissionHookStartupRepairSummary();
      const hookDiagnosticsPath = getPermissionHookDiagnosticsPath(authorityHomeDir);
      const hookLastDiagnostic = await readLastPermissionHookDiagnostic(authorityHomeDir);
      const hookHealthHost = hookStatus.host ?? hookHost ?? 'managed-host';
      const hookHealth = summarizePermissionHookHealth({
        installedHosts: hookStatus.installed || hookStatus.assetsPrepared ? [hookHealthHost] : [],
        currentHosts: hookStatus.assetsCurrent ? [hookHealthHost] : [],
        repairedHosts: hookStatus.autoRepaired ? [hookHealthHost] : [],
        needsRepairHosts: hookStatus.needsRepair ? [hookHealthHost] : [],
        diagnosticsPath: hookDiagnosticsPath,
        lastDiagnostic: hookLastDiagnostic,
        lastStartupRepair: hookStartupRepair,
      });

      res.json({
        ...(sessionId ? { sessionId } : {}),
        activeElementCount: data.activeElementCount,
        hasAllowlist: data.hasAllowlist,
        denyPatterns,
        allowPatterns,
        confirmPatterns,
        denyOperations,
        allowOperations,
        confirmOperations,
        denyRules: mergeRuleArrays(denyPatterns, denyOperations),
        allowRules: mergeRuleArrays(allowPatterns, allowOperations),
        confirmRules: mergeRuleArrays(confirmPatterns, confirmOperations),
        elements,
        knownSessions: extractKnownPolicySessions(elements),
        permissionPromptActive: data.permissionPromptActive,
        hookInstalled: hookStatus.installed,
        hookHost: data.hookHost,
        hookAssetsPrepared: hookStatus.assetsPrepared,
        hookAssetsCurrent: hookStatus.assetsCurrent,
        hookAutoRepaired: hookStatus.autoRepaired,
        hookNeedsRepair: hookStatus.needsRepair,
        hookRepairError: hookStatus.repairError,
        hookHealth,
        hookStartupRepair,
        hookDiagnostics: {
          logPath: hookDiagnosticsPath,
          lastEvent: hookLastDiagnostic,
        },
        authority: authorityState,
        authoritySupportedHosts: installedAuthorityHosts,
        authoritySupportedModes: [...PERMISSION_AUTHORITY_MODES],
        authorityAiMutable: false,
        enforcementReady: data.enforcementReady,
        invalidPolicyElementCount: data.invalidPolicyElementCount ?? 0,
        advisory: data.advisory,
        recentDecisions: decisionTracker.getRecentDecisions(),
      });
    } catch (err) {
      logger.error('[WebUI/Gateway] permissions/status error:', err);
      res.status(500).json({ error: 'Failed to get permission status' });
    }
  });

  router.get('/permissions/authority', async (_req, res) => {
    try {
      const authorityState = await readPermissionAuthorityState(authorityHomeDir);
      const installedAuthorityHosts = await resolveInstalledPermissionAuthorityHosts(
        authorityHomeDir,
        authorityState,
        autoRepairHookAssets,
      );
      res.json({
        ...authorityState,
        supportedHosts: installedAuthorityHosts,
        supportedModes: [...PERMISSION_AUTHORITY_MODES],
        aiMutable: false,
      });
    } catch (err) {
      logger.error('[WebUI/Gateway] permissions/authority error:', err);
      res.status(500).json({ error: 'Failed to get permission authority' });
    }
  });

  router.post('/permissions/authority', express.json(), async (req, res) => {
    try {
      const host = normalizeAuthorityHost(req.body?.host);
      const mode = normalizeAuthorityMode(req.body?.mode);
      const reason = typeof req.body?.reason === 'string' && req.body.reason.trim() !== ''
        ? req.body.reason.trim()
        : undefined;

      if (!host || !mode) {
        res.status(400).json({
          error: 'host and mode are required',
          supportedHosts: [...PERMISSION_AUTHORITY_HOSTS],
          supportedModes: [...PERMISSION_AUTHORITY_MODES],
        });
        return;
      }

      let policies: Record<string, unknown> | undefined;
      if (mode === 'authoritative') {
        const policyResult = asSingleResult(await handler.handleRead({
          operation: 'get_effective_cli_policies',
          params: { reporting_scope: 'dashboard' },
        }));

        if (!policyResult.success) {
          res.status(500).json({ error: policyResult.error || 'Failed to fetch effective policies' });
          return;
        }

        policies = policyResult.data as Record<string, unknown>;
      }

      const authorityState = await setPermissionAuthorityMode({
        host,
        mode,
        reason,
        homeDir: authorityHomeDir,
        policies: mode === 'authoritative'
          ? {
            combinedAllowPatterns: asStringArray(policies?.combinedAllowPatterns),
            combinedConfirmPatterns: asStringArray(policies?.combinedConfirmPatterns),
            combinedDenyPatterns: asStringArray(policies?.combinedDenyPatterns),
          }
          : undefined,
      });

      res.json({ success: true, authority: authorityState });
    } catch (err) {
      logger.error(
        `[WebUI/Gateway] permissions/authority update error (host=${String(req.body?.host ?? '')}, mode=${String(req.body?.mode ?? '')}):`,
        err,
      );
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to update permission authority',
      });
    }
  });
}

function normalizeAuthorityHost(value: unknown): PermissionAuthorityHost | null {
  return typeof value === 'string' && PERMISSION_AUTHORITY_HOSTS.includes(value as PermissionAuthorityHost)
    ? value as PermissionAuthorityHost
    : null;
}

function normalizeAuthorityMode(value: unknown): PermissionAuthorityMode | null {
  return typeof value === 'string' && PERMISSION_AUTHORITY_MODES.includes(value as PermissionAuthorityMode)
    ? value as PermissionAuthorityMode
    : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}
