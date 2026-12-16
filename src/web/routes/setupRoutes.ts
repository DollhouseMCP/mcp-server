/**
 * Setup Routes — Auto-install DollhouseMCP to MCP clients
 *
 * Uses a config-only adapter derived from MIT-licensed install-mcp
 * to write server configuration into supported MCP client config files.
 *
 * Security: localhost-only binding (enforced by server.ts), rate-limited,
 * and command arguments are hardcoded — no user-supplied shell input.
 */

import type { Request, Response } from 'express';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, dirname, sep } from 'node:path';
import { standaloneWebStateDir } from '../../config/standaloneWebPaths.js';
import { homedir, platform, tmpdir } from 'node:os';
import { installClientConfig } from './clientConfigInstaller.js';
import { parse as parseJsonc, modify, applyEdits, type ParseError } from 'jsonc-parser';

// sep/tmpdir are used by the NVM launcher self-heal below.
import { logger } from '../../utils/logger.js';
import { UnicodeValidator } from '../../security/validators/unicodeValidator.js';
import { PACKAGE_VERSION } from '../../generated/version.js';
import {
  installPermissionHook,
  reconcilePermissionHookStatus,
  type InstallPermissionHookResult,
  type PermissionHookStatus,
} from '../../utils/permissionHooks.js';

const GITHUB_REPO = 'DollhouseMCP/mcp-server';
const MCPB_ASSET_PATTERN = /^dollhousemcp-.*\.mcpb$/;
import { SlidingWindowRateLimiter } from '../../utils/SlidingWindowRateLimiter.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import { randomInt } from 'node:crypto';
import { PostHog } from 'posthog-node';
import { v4 as uuidv4 } from 'uuid';

function isMissingPathError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: string }).code === 'ENOENT',
  );
}

// PostHog project capture key — write-only by design, safe to expose publicly.
// This key can ONLY send events to PostHog; it cannot read data, query analytics,
// configure destinations, or access any other PostHog API. Same key used in
// src/telemetry/OperationalTelemetry.ts. Verified write-only 2026-04-07.
// Can be overridden with POSTHOG_API_KEY env var for custom PostHog installations.
const POSTHOG_PROJECT_KEY = process.env.POSTHOG_API_KEY || 'phc_xFJKIHAqRX1YLa0TSdTGwGj19d1JeoXDKjJNYq492vq';
const LICENSE_WORKER_DIRECT_PATH = '/direct-verification';
const CLAUDE_CODE_CLIENT_ID = 'claude-code';
const GEMINI_CLI_CLIENT_ID = 'gemini-cli';
const DOLLHOUSE_HOME_DIRECTORY = '.dollhouse';

function setupStateDirectory(): string {
  return standaloneWebStateDir() ?? join(homedir(), DOLLHOUSE_HOME_DIRECTORY);
}

/** Supported client identifiers for one-click setup. */
const ALLOWED_CLIENTS = new Set([
  'claude',
  CLAUDE_CODE_CLIENT_ID,
  'cursor',
  'vscode',
  'cline',
  'roo-cline',
  'windsurf',
  'witsy',
  'enconvo',
  GEMINI_CLI_CLIENT_ID,
  'goose',
  'zed',
  'warp',
  'codex',
  'lmstudio',
]);

/** Clients with a config path resolved directly by the setup layer. */
export const CONFIG_PATH_CLIENTS = [
  'claude', CLAUDE_CODE_CLIENT_ID, 'cursor', 'vscode', 'windsurf',
  'cline', 'lmstudio', GEMINI_CLI_CLIENT_ID, 'codex',
] as const;

type ConfigPathClient = typeof CONFIG_PATH_CLIENTS[number];

type SetupSupportLevel =
  | 'full_native'
  | 'partial_native'
  | 'mcp_only'
  | 'unsupported';

const SETUP_SUPPORT_LEVELS: Record<string, SetupSupportLevel> = {
  'claude': 'unsupported',
  [CLAUDE_CODE_CLIENT_ID]: 'full_native',
  'cursor': 'partial_native',
  'cline': 'mcp_only',
  'windsurf': 'partial_native',
  'lmstudio': 'mcp_only',
  [GEMINI_CLI_CLIENT_ID]: 'partial_native',
  'codex': 'partial_native',
};

/** Allowed release channels for the install endpoint. */
const ALLOWED_INSTALL_CHANNELS: ReadonlySet<string> = new Set(['latest', 'beta', 'rc']);

/** Rate limit: 5 installs per minute */
const installLimiter = new SlidingWindowRateLimiter(5, 60_000);

/**
 * Known config file paths per client.
 * Returns the absolute path for the current platform.
 *
 * @param home - Home directory used to resolve every path. Defaults to
 *               os.homedir(), but is injectable so callers (and tests) can make
 *               `home` authoritative and keep config writes inside a sandbox.
 *               See https://github.com/DollhouseMCP/mcp-server/issues/2338 —
 *               without this override, NVM helpers driven by a fake home still
 *               resolved to the real client configs and patched them.
 */
export function getConfigPath(client: string, home = homedir()): string | null {
  const plat = platform();

  const paths: Record<ConfigPathClient, () => string | null> = {
    'claude': () => {
      if (plat === 'darwin') return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      if (plat === 'win32') return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
      return join(home, '.config', 'Claude', 'claude_desktop_config.json');
    },
    [CLAUDE_CODE_CLIENT_ID]: () => join(home, '.claude.json'),
    'cursor': () => join(home, '.cursor', 'mcp.json'),
    'vscode': () => {
      if (plat === 'darwin') return join(home, 'Library', 'Application Support', 'Code', 'User', 'settings.json');
      if (plat === 'win32') return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Code', 'User', 'settings.json');
      return join(home, '.config', 'Code', 'User', 'settings.json');
    },
    'windsurf': () => join(home, '.codeium', 'windsurf', 'mcp_config.json'),
    'cline': () => {
      if (plat === 'darwin') return join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
      if (plat === 'win32') return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
      return join(home, '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json');
    },
    'lmstudio': () => join(home, '.lmstudio', 'mcp.json'),
    [GEMINI_CLI_CLIENT_ID]: () => join(home, '.gemini', 'settings.json'),
    'codex': () => join(home, '.codex', 'config.toml'),
  };

  const resolver = paths[client as ConfigPathClient];
  return resolver ? resolver() : null;
}

/**
 * Open a file in the system's default text editor.
 */
function openInEditor(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const plat = platform();
    let cmd: string;
    let args: string[];

    if (plat === 'darwin') {
      cmd = 'open';
      args = ['-t', filePath];
    } else if (plat === 'win32') {
      cmd = 'notepad';
      args = [filePath];
    } else {
      cmd = 'xdg-open';
      args = [filePath];
    }

    execFile(cmd, args, { timeout: 10_000 }, (err) => {
      if (err) {
        reject(new Error(`Could not open editor: ${err.message}`));
        return;
      }
      resolve('Opened in editor.');
    });
  });
}

/** Clients whose config files we can locate and open */
const OPENABLE_CLIENTS = new Set([
  'claude', CLAUDE_CODE_CLIENT_ID, 'cursor', 'cline', 'windsurf', 'lmstudio', GEMINI_CLI_CLIENT_ID, 'codex',
]);

/**
 * Create setup handlers (Express 5 compatible — plain handler functions, not Router).
 */
interface DetectResult {
  installed: boolean;
  configPath: string | null;
  currentConfig?: Record<string, unknown>;
  serverKey?: string;
}

/**
 * Parse a single `[mcp_servers.<name>]` TOML section into a config summary.
 *
 * When `caseSensitive` is true, the section header must match exactly. This is
 * important for Codex because the installer writes `[mcp_servers.dollhousemcp]`
 * in lowercase and we want to prefer that canonical entry over legacy mixed-case
 * sections that may still be present in the file.
 */
function parseTomlSectionConfig(
  sectionName: string,
  raw: string,
  caseSensitive = false,
): Record<string, unknown> | null {
  const escapedSectionName = sectionName.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const sectionRegex = new RegExp(String.raw`\[mcp_servers\.${escapedSectionName}\]`, caseSensitive ? '' : 'i');
  const sectionMatch = sectionRegex.exec(raw);
  if (!sectionMatch) return null;

  const tomlConfig: Record<string, unknown> = { serverName: sectionName };
  const sectionStart = sectionMatch.index + sectionMatch[0].length;
  const nextSection = raw.indexOf('\n[', sectionStart);
  const sectionContent = nextSection > -1 ? raw.slice(sectionStart, nextSection) : raw.slice(sectionStart);

  const commandMatch = /command\s*=\s*"([^"]+)"/.exec(sectionContent);
  const argsMatch = /args\s*=\s*\[([^\]]*)\]/.exec(sectionContent);
  const enabledMatch = /enabled\s*=\s*(true|false)/i.exec(sectionContent);

  if (commandMatch) tomlConfig.command = commandMatch[1];
  if (argsMatch) {
    tomlConfig.args = argsMatch[1].split(',').map((arg) => arg.trim().replaceAll('"', ''));
  }
  if (enabledMatch) {
    tomlConfig.enabled = enabledMatch[1].toLowerCase() === 'true';
  }

  return tomlConfig;
}

/**
 * Parse a TOML config file for a DollhouseMCP server entry.
 *
 * Detection prefers the canonical lowercase Codex section name first, then
 * falls back to older Dollhouse-related section names so stale configs are
 * still visible in the UI instead of being mistaken for a fresh install.
 */
export function parseTomlConfig(raw: string): Omit<DetectResult, 'configPath'> {
  if (!raw.toLowerCase().includes('dollhousemcp')) {
    return { installed: false };
  }

  const exactConfig = parseTomlSectionConfig('dollhousemcp', raw, true);
  if (exactConfig) {
    return { installed: true, currentConfig: exactConfig, serverKey: 'mcp_servers' };
  }

  const sectionMatch = /\[mcp_servers\.([^\]]*dollhousemcp[^\]]*)\]/i.exec(raw);
  if (!sectionMatch) return { installed: true, currentConfig: {}, serverKey: 'mcp_servers' };

  const fallbackConfig = parseTomlSectionConfig(sectionMatch[1], raw) ?? { serverName: sectionMatch[1] };
  return { installed: true, currentConfig: fallbackConfig, serverKey: 'mcp_servers' };
}

function isConfigObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Only VS Code settings accept comments and trailing commas. */
function parseClientJson(raw: string, client: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const parsed: unknown = client === 'vscode'
    ? parseJsonc(raw, errors, { allowTrailingComma: true })
    : JSON.parse(raw);
  if (errors.length || !isConfigObject(parsed)) throw new Error('Invalid client JSON config');
  return parsed;
}

/** Prefer the VS Code settings path; retain the existing top-level layouts. */
function findJsonServer(parsed: Record<string, unknown>, client: string): {
  entry: Record<string, unknown>;
  path: string[];
} | undefined {
  const paths = client === 'vscode'
    ? [['mcp', 'servers'], ['mcpServers'], ['servers']]
    : [['mcpServers'], ['servers']];
  for (const path of paths) {
    let section: unknown = parsed;
    for (const key of path) section = isConfigObject(section) && Object.hasOwn(section, key) ? section[key] : undefined;
    if (isConfigObject(section) && Object.hasOwn(section, 'dollhousemcp') && isConfigObject(section.dollhousemcp)) {
      return { entry: section.dollhousemcp, path };
    }
  }
  return undefined;
}

function editClientJson(raw: string, parsed: Record<string, unknown>, client: string, path: string[], value: unknown): string {
  if (client === 'vscode') {
    const indent = detectIndent(raw);
    return applyEdits(raw, modify(raw, path, value, {
      formattingOptions: {
        insertSpaces: typeof indent === 'number',
        tabSize: typeof indent === 'number' ? indent : 2,
        eol: raw.includes('\r\n') ? '\r\n' : '\n',
      },
    }));
  }
  // Other clients retain their existing strict JSON serialization.
  let section = parsed;
  for (const key of path.slice(0, -1)) {
    if (!isConfigObject(section[key])) section[key] = {};
    section = section[key] as Record<string, unknown>;
  }
  const key = path.at(-1);
  if (key === undefined) throw new Error('Client config path must not be empty');
  section[key] = value;
  return JSON.stringify(parsed, null, detectIndent(raw)) + '\n';
}

/** Parse the same named entry used by setup status and launcher repair. */
export function parseJsonConfig(raw: string, client = ''): Omit<DetectResult, 'configPath'> {
  const server = findJsonServer(parseClientJson(raw, client), client);
  return server
    ? { installed: true, currentConfig: server.entry, serverKey: server.path.join('.') }
    : { installed: false };
}

/** Check a single client config file for an existing DollhouseMCP entry */
async function detectClient(client: string, configPath = getConfigPath(client)): Promise<DetectResult | null> {
  if (!configPath) return null;

  try {
    await access(configPath);
  } catch {
    return { installed: false, configPath };
  }

  try {
    const raw = await readFile(configPath, 'utf-8');
    const result = configPath.endsWith('.toml') ? parseTomlConfig(raw) : parseJsonConfig(raw, client);
    return { configPath, ...result };
  } catch {
    return { installed: false, configPath };
  }
}

/**
 * Validate and normalize a client name from request body.
 * Returns the normalized client name or null (with error response sent).
 */
function validateClient(
  req: Request, res: Response, allowedSet: Set<string>,
): string | null {
  const { client } = req.body as { client?: string };
  if (!client || typeof client !== 'string') {
    res.status(400).json({ error: 'Missing required field: client' });
    return null;
  }
  const normalized = UnicodeValidator.normalize(client).normalizedContent.toLowerCase().trim();
  if (!allowedSet.has(normalized)) {
    res.status(400).json({
      error: `Unsupported client: ${client}`,
      supported: Array.from(allowedSet),
    });
    return null;
  }
  return normalized;
}

type RequestedInstallVersionResult =
  | { effectiveVersion: string | undefined; error: null }
  | { effectiveVersion: null; error: string };

function resolveRequestedInstallVersion(body: unknown): RequestedInstallVersionResult {
  const { version, channel } = (body ?? {}) as { version?: string; channel?: string };
  const normalizedVersion = version ? UnicodeValidator.normalize(version).normalizedContent : undefined;
  if (normalizedVersion && !/^\d+\.\d+\.\d+/.test(normalizedVersion)) {
    return { effectiveVersion: null, error: 'Invalid version format. Expected semver (e.g., 2.0.2)' };
  }

  const normalizedChannel = channel ? UnicodeValidator.normalize(channel).normalizedContent : undefined;
  const effectiveVersion = normalizedChannel && ALLOWED_INSTALL_CHANNELS.has(normalizedChannel) && normalizedChannel !== 'latest'
    ? normalizedChannel
    : normalizedVersion;

  return { effectiveVersion, error: null };
}

function toNvmMitigationApplied(result: Awaited<ReturnType<typeof applyNvmLauncherIfNeeded>>): boolean | null {
  if (result === 'applied') return true;
  if (result === 'failed') return false;
  return null;
}

// ── License verification ─────────────────────────────────────────────

const MS_PER_MINUTE = 60 * 1000;
const VERIFICATION_CODE_TTL_MINUTES = 10;
const VERIFICATION_CODE_TTL_MS = VERIFICATION_CODE_TTL_MINUTES * MS_PER_MINUTE;
const VERIFICATION_MAX_ATTEMPTS = 5;
const LICENSE_WORKER_TIMEOUT_MS = 8_000;
const LICENSE_WORKER_ERROR_BODY_LIMIT = 300;
const DEFAULT_LICENSE_WORKER_URL = 'https://dollhousemcp-license-email.mick-eba.workers.dev';

/** Generate a cryptographically random 6-digit verification code. */
function generateVerificationCode(): string {
  return String(randomInt(100000, 999999));
}

/** Check if a verification code has expired. */
function isCodeExpired(expiresAt: string): boolean {
  return new Date(expiresAt).getTime() < Date.now();
}

// ── License helpers (module scope for SonarCloud S7721) ──────────────

const VALID_LICENSE_TIERS = new Set(['agpl', 'free-commercial', 'paid-commercial']);
const VALID_REVENUE_SCALES = new Set(['$1M–$5M', '$5M–$25M', '$25M–$100M', '$100M+']);
// Safe from ReDoS: input is pre-checked to ≤254 chars, and {1,64}/{1,253}/{2,63}
// bounds prevent catastrophic backtracking on any input within that length.
const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,63}$/;

/** Sanitize a string field: trim, truncate, return undefined if empty. */
function sanitize(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string' || !val.trim()) return undefined;
  return val.trim().slice(0, maxLen);
}

/** Validate email format and commercial acknowledgments. */
function validateCommercialFields(body: Record<string, unknown>): string | null {
  const { email, telemetryAcknowledged } = body;
  if (!email || typeof email !== 'string') {
    return 'Email address is required for Commercial and Enterprise licenses';
  }
  if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
    return 'Please provide a valid email address';
  }
  if (!telemetryAcknowledged) {
    return 'Telemetry acknowledgment is required for Commercial and Enterprise licenses';
  }
  return null;
}

/** Validate free-commercial specific fields. */
function validateFreeCommercialFields(body: Record<string, unknown>): string | null {
  const { attributionAcknowledged, revenueAttested } = body;
  if (!attributionAcknowledged) {
    return 'Attribution acknowledgment is required for Commercial licenses';
  }
  if (!revenueAttested) {
    return 'Revenue attestation is required for Commercial licenses';
  }
  return null;
}

/** Validate enterprise specific fields. */
function validateEnterpriseFields(body: Record<string, unknown>): string | null {
  const { revenueScale, companyName, useCase } = body;
  if (!revenueScale || !VALID_REVENUE_SCALES.has(revenueScale as string)) {
    return `Revenue scale is required. Must be one of: ${[...VALID_REVENUE_SCALES].join(', ')}`;
  }
  if (!companyName || typeof companyName !== 'string' || !companyName.trim()) {
    return 'Company name is required for Enterprise licenses';
  }
  if (!useCase || typeof useCase !== 'string' || !useCase.trim()) {
    return 'Use case is required for Enterprise licenses';
  }
  return null;
}

/** Validate license form input. Returns error string or null if valid. */
function validateLicenseInput(body: Record<string, unknown>): string | null {
  const { tier } = body;
  if (!tier || !VALID_LICENSE_TIERS.has(tier as string)) {
    return `Invalid license tier. Must be one of: ${[...VALID_LICENSE_TIERS].join(', ')}`;
  }
  if (tier !== 'agpl') {
    const commercialError = validateCommercialFields(body);
    if (commercialError) return commercialError;
  }
  if (tier === 'free-commercial') {
    const freeError = validateFreeCommercialFields(body);
    if (freeError) return freeError;
  }
  if (tier === 'paid-commercial') {
    const enterpriseError = validateEnterpriseFields(body);
    if (enterpriseError) return enterpriseError;
  }
  return null;
}

/** Build license data object from validated input. */
function buildLicenseData(body: Record<string, unknown>): Record<string, unknown> {
  const { tier, email, revenueScale, companyName, useCase } = body;
  const data: Record<string, unknown> = { tier };
  if (tier !== 'agpl') {
    data.email = sanitize(email, 254);
    data.attestedAt = new Date().toISOString();
    data.telemetryRequired = true;
  }
  if (tier === 'paid-commercial') {
    if (revenueScale) data.revenueScale = revenueScale;
    if (companyName) data.companyName = sanitize(companyName, 200);
    if (useCase) data.useCase = sanitize(useCase, 500);
  }
  return data;
}

/** Send license_activation event to PostHog for commercial tiers. */
async function capturePostHogLicenseEvent(licenseData: Record<string, unknown>): Promise<void> {
  const posthog = new PostHog(POSTHOG_PROJECT_KEY, {
    host: process.env.POSTHOG_HOST || 'https://app.posthog.com',
    flushAt: 1,
    flushInterval: 5000,
  });
  let installId: string;
  try {
    const idPath = join(setupStateDirectory(), '.telemetry-id');
    installId = (await readFile(idPath, 'utf-8')).trim();
  } catch {
    installId = uuidv4();
  }
  const eventType = typeof licenseData.eventType === 'string' ? licenseData.eventType : 'activation';
  posthog.capture({
    distinctId: installId,
    event: 'license_activation',
    properties: {
      tier: licenseData.tier,
      email: licenseData.email,
      event_type: eventType,
      server_version: PACKAGE_VERSION,
      os: platform(),
      ...(eventType === 'verification' ? {
        verification_code: licenseData.verificationCode,
      } : {}),
      ...(eventType === 'activation' ? {
        verification_time_ms: licenseData.verification_time_ms,
        verification_time_seconds: licenseData.verification_time_ms
          ? Math.round((licenseData.verification_time_ms as number) / 1000) : undefined,
        verification_attempts: licenseData.verification_attempts,
      } : {}),
      ...(licenseData.tier === 'paid-commercial' ? {
        revenue_scale: licenseData.revenueScale,
        company_name: licenseData.companyName,
        use_case: licenseData.useCase,
      } : {}),
    },
  });
  await posthog.shutdown();
}

function buildLicenseWorkerRequestBody(
  licenseData: Record<string, unknown>,
  verificationCode: string,
  distinctId: string,
): string {
  return JSON.stringify({
    event: 'license_activation',
    distinct_id: distinctId,
    properties: {
      tier: licenseData.tier,
      email: licenseData.email,
      event_type: 'verification',
      verification_code: verificationCode,
      server_version: PACKAGE_VERSION,
      os: platform(),
    },
  });
}

async function sendLicenseWorkerVerificationEmail(
  licenseData: Record<string, unknown>,
  verificationCode: string,
  distinctId: string,
): Promise<{ ok: true } | { ok: false; status?: number; error: string; responseBody?: string }> {
  const workerUrl = new URL(LICENSE_WORKER_DIRECT_PATH, process.env.DOLLHOUSE_LICENSE_WORKER_URL || DEFAULT_LICENSE_WORKER_URL);

  try {
    const response = await fetch(workerUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: buildLicenseWorkerRequestBody(licenseData, verificationCode, distinctId),
      signal: AbortSignal.timeout(LICENSE_WORKER_TIMEOUT_MS),
    });

    if (response.ok) {
      return { ok: true };
    }

    return {
      ok: false,
      status: response.status,
      error: `worker_http_${response.status}`,
      responseBody: (await response.text()).slice(0, LICENSE_WORKER_ERROR_BODY_LIMIT),
    };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === 'TimeoutError' ||
        error.name === 'AbortError' ||
        error.message.toLowerCase().includes('timeout') ||
        error.message.toLowerCase().includes('timed out'))
    ) {
      return { ok: false, error: 'worker_timeout' };
    }
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function getLicenseWorkerFailureMessage(result: { status?: number; error: string }): string {
  if (result.status === 401 || result.status === 403) {
    return 'Verification email service rejected the request. Please check the local email delivery configuration and try again.';
  }
  if (result.error === 'worker_timeout') {
    return 'Verification email service timed out. Please try again in a moment.';
  }
  return 'We could not send the verification email right now. Please try again in a moment.';
}

function logLicenseWorkerDeliveryFailure(
  message: string,
  licenseData: Record<string, unknown>,
  deliveryResult: { status?: number; error: string; responseBody?: string },
): void {
  logger.error(message, {
    tier: licenseData.tier,
    status: deliveryResult.status ?? null,
    error: deliveryResult.error,
    responseBodyLength: deliveryResult.responseBody?.length ?? 0,
  });
}

export function createSetupRoutes(opts?: {
  /** Override install-mcp runner. For testing only — prefix signals test-only use. */
  _runInstallMcp?: (client: string, version?: string) => Promise<string>;
  /** Override permission hook installer. For testing only. */
  _installPermissionHook?: (client: string) => Promise<InstallPermissionHookResult>;
  /** Override permission hook status reconciler. For testing only. */
  _reconcilePermissionHookStatus?: (client: string) => Promise<PermissionHookStatus>;
  /**
   * Override the NVM launcher mitigation applied after a successful install.
   * For testing only. Without this seam the install handler runs the real
   * applyNvmLauncherIfNeeded against the real homedir(); on a machine WITH NVM
   * that patches the developer's real client configs (issue #2338).
   */
  _applyNvmLauncher?: (client: string) => Promise<NvmLauncherResult>;
  /** Enable automatic hook asset repair during detect. Defaults off in tests. */
  _autoRepairPermissionHooksOnDetect?: boolean;
  /** Override client config lookup without accessing real user files in tests. */
  _configPathResolver?: (client: string) => string | null;
  /** Skip the sliding-window rate limiter. For testing only. */
  _skipRateLimit?: boolean;
}): {
  installHandler: (req: Request, res: Response) => Promise<void>;
  openConfigHandler: (req: Request, res: Response) => Promise<void>;
  versionHandler: (req: Request, res: Response) => Promise<void>;
  mcpbRedirectHandler: (req: Request, res: Response) => Promise<void>;
  detectHandler: (req: Request, res: Response) => Promise<void>;
  getLicenseHandler: (req: Request, res: Response) => Promise<void>;
  setLicenseHandler: (req: Request, res: Response) => Promise<void>;
  verifyLicenseHandler: (req: Request, res: Response) => Promise<void>;
  resendVerificationHandler: (req: Request, res: Response) => Promise<void>;
} {
  // Setup detection runs on the initial page load and may repair hook assets.
  // Use the same isolated home as the startup repair and permission routes.
  const homeDir = standaloneWebStateDir();
  const installer = opts?._runInstallMcp ?? runInstallMcp;
  const permissionHookInstaller = opts?._installPermissionHook ?? ((client: string) => installPermissionHook(client, { homeDir }));
  const nvmLauncherApplier = opts?._applyNvmLauncher ?? ((client: string) => applyNvmLauncherIfNeeded(client, homeDir));
  const autoRepairPermissionHooksOnDetect = opts?._autoRepairPermissionHooksOnDetect ?? process.env.NODE_ENV !== 'test';
  const hookStatusReconciler = opts?._reconcilePermissionHookStatus ?? (async (client: string) =>
    reconcilePermissionHookStatus(client, { homeDir, autoRepair: autoRepairPermissionHooksOnDetect }));
  const skipRateLimit = opts?._skipRateLimit ?? false;
  // ── Detect existing installations ───────────────────────────────────
  const detectHandler = async (_req: Request, res: Response): Promise<void> => {
    const clients = [
      { id: 'claude', name: 'Claude Desktop' },
      { id: CLAUDE_CODE_CLIENT_ID, name: 'Claude Code' },
      { id: 'cursor', name: 'Cursor' },
      { id: 'vscode', name: 'VS Code' },
      { id: 'cline', name: 'Cline' },
      { id: 'windsurf', name: 'Windsurf' },
      { id: 'lmstudio', name: 'LM Studio' },
      { id: GEMINI_CLI_CLIENT_ID, name: 'Gemini CLI' },
      { id: 'codex', name: 'Codex' },
    ];

    const results: Record<string, unknown> = {};
    await Promise.all(clients.map(async ({ id, name }) => {
      const detection = await detectClient(id, opts?._configPathResolver ? opts._configPathResolver(id) : getConfigPath(id));
      if (detection) {
        const result: Record<string, unknown> = {
          name,
          support: { level: SETUP_SUPPORT_LEVELS[id] },
          ...detection,
        };
        if (id === CLAUDE_CODE_CLIENT_ID || id === 'cursor' || id === 'vscode' || id === 'windsurf' || id === GEMINI_CLI_CLIENT_ID || id === 'codex') {
          const hookStatus = await hookStatusReconciler(id);
          result.hookInstalled = hookStatus.installed;
          result.hookAssetsPrepared = hookStatus.assetsPrepared;
          result.hookAssetsCurrent = hookStatus.assetsCurrent;
          result.hookAutoRepaired = hookStatus.autoRepaired;
          result.hookNeedsRepair = hookStatus.needsRepair;
          result.hookRepairError = hookStatus.repairError;
        }
        results[id] = result;
      }
    }));

    res.json(results);
  };

  // ── Open config file in editor ──────────────────────────────────────
  const openConfigHandler = async (req: Request, res: Response): Promise<void> => {
    const normalizedClient = validateClient(req, res, OPENABLE_CLIENTS);
    if (!normalizedClient) return;

    const configPath = getConfigPath(normalizedClient);
    if (!configPath) {
      res.status(400).json({ error: `Config path unknown for: ${normalizedClient}` });
      return;
    }

    // Create the file with empty content if it doesn't exist yet
    try {
      await access(configPath);
    } catch {
      try {
        await mkdir(dirname(configPath), { recursive: true });
        const content = configPath.endsWith('.toml') ? '' : '{}';
        await writeFile(configPath, content + '\n', 'utf-8');
        logger.info(`[Setup] Created empty config: ${configPath}`);
      } catch (mkErr) {
        const msg = mkErr instanceof Error ? mkErr.message : String(mkErr);
        res.status(500).json({ error: `Could not create config file: ${msg}` });
        return;
      }
    }

    logger.info(`[Setup] Opening config for ${normalizedClient}: ${configPath}`);

    try {
      await openInEditor(configPath);
      res.json({ success: true, path: configPath });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ success: false, error: message, path: configPath });
    }
  };

  // ── Auto-install via install-mcp ────────────────────────────────────
  const installHandler = async (req: Request, res: Response): Promise<void> => {
    if (!skipRateLimit && !installLimiter.tryAcquire()) {
      res.status(429).json({ error: 'Too many install requests. Try again in a minute.' });
      return;
    }

    const normalizedClient = validateClient(req, res, ALLOWED_CLIENTS);
    if (!normalizedClient) return;

    const { effectiveVersion, error } = resolveRequestedInstallVersion(req.body);
    if (error !== null) {
      res.status(400).json({ error });
      return;
    }

    const tag = effectiveVersion ? `@${effectiveVersion}` : '@latest';
    logger.info(`[Setup] Installing DollhouseMCP${tag} to client: ${normalizedClient}`);

    try {
      const output = normalizedClient === 'lmstudio'
        ? await installLmStudioConfig(effectiveVersion)
        : await installer(normalizedClient, effectiveVersion);
      logger.info(`[Setup] Successfully installed to ${normalizedClient}`);

      // Best-effort NVM mitigation (macOS/Linux only).
      // Extracted into applyNvmLauncherIfNeeded to keep this handler's
      // cognitive complexity within bounds (SonarCloud S3776).
      // Injectable (_applyNvmLauncher) so tests don't touch the real homedir.
      const nvmResult = await nvmLauncherApplier(normalizedClient);

      const nvmMitigationApplied = toNvmMitigationApplied(nvmResult);

      const hookInstall = await permissionHookInstaller(normalizedClient);

      res.json({
        success: true,
        output,
        client: normalizedClient,
        version: effectiveVersion || 'latest',
        nvmMitigationApplied,
        hookInstall,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(`[Setup] Install failed for ${normalizedClient}: ${message}`);
      res.status(500).json({ success: false, error: message, client: normalizedClient });
    }
  };

  // ── Version info ─────────────────────────────────────────────────────
  const versionHandler = async (_req: Request, res: Response): Promise<void> => {
    const local = {
      version: PACKAGE_VERSION,
      mcpbUrl: `https://github.com/${GITHUB_REPO}/releases/download/v${PACKAGE_VERSION}/dollhousemcp-${PACKAGE_VERSION}.mcpb`,
    };

    // Query GitHub for the actual latest release
    let latest = local;
    try {
      const ghRes = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
        headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'DollhouseMCP-Setup' },
        signal: AbortSignal.timeout(5000),
      });
      if (ghRes.ok) {
        const release = await ghRes.json() as { tag_name: string; assets: Array<{ name: string; browser_download_url: string }> };
        const mcpbAsset = release.assets.find(a => MCPB_ASSET_PATTERN.test(a.name));
        latest = {
          version: release.tag_name.replace(/^v/, ''),
          mcpbUrl: mcpbAsset?.browser_download_url ||
            `https://github.com/${GITHUB_REPO}/releases/download/${release.tag_name}/dollhousemcp-${release.tag_name.replace(/^v/, '')}.mcpb`,
        };
      }
    } catch {
      // GitHub unreachable — use local version info
    }

    res.json({
      running: local,
      latest,
      isLatest: local.version === latest.version,
    });
  };

  // ── .mcpb download redirect ─────────────────────────────────────────
  const mcpbRedirectHandler = async (_req: Request, res: Response): Promise<void> => {
    // Try GitHub API for the actual latest .mcpb asset URL
    try {
      const ghRes = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
        headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'DollhouseMCP-Setup' },
        signal: AbortSignal.timeout(5000),
      });
      if (ghRes.ok) {
        const release = await ghRes.json() as { tag_name: string; assets: Array<{ name: string; browser_download_url: string }> };
        const mcpbAsset = release.assets.find(a => MCPB_ASSET_PATTERN.test(a.name));
        if (mcpbAsset) {
          res.redirect(mcpbAsset.browser_download_url);
          return;
        }
      }
    } catch {
      // Fall through to constructed URL
    }

    // Fallback: construct URL from running version
    const url = `https://github.com/${GITHUB_REPO}/releases/download/v${PACKAGE_VERSION}/dollhousemcp-${PACKAGE_VERSION}.mcpb`;
    res.redirect(url);
  };

  // ── License selection ────────────────────────────────────────────────
  const licenseConfigPath = join(setupStateDirectory(), 'license.json');

  async function readLicense(): Promise<Record<string, unknown>> {
    try {
      const raw = await readFile(licenseConfigPath, 'utf-8');
      return JSON.parse(raw);
    } catch {
      return { tier: 'agpl' };
    }
  }

  async function writeLicense(data: Record<string, unknown>): Promise<void> {
    const dir = setupStateDirectory();
    await mkdir(dir, { recursive: true });
    await writeFile(licenseConfigPath, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  const getLicenseHandler = async (_req: Request, res: Response): Promise<void> => {
    const license = await readLicense();
    // Never expose verification internals to client
    const { verificationCode: _code, verificationAttempts: _attempts, ...publicLicense } = license;
    res.json(publicLicense);
  };

  const licenseRateLimiter = new SlidingWindowRateLimiter(5, 60_000); // 5 requests/minute

  const setLicenseHandler = async (req: Request, res: Response): Promise<void> => {
    if (!licenseRateLimiter.tryAcquire()) {
      SecurityMonitor.logSecurityEvent({
        type: 'RATE_LIMIT_EXCEEDED',
        severity: 'MEDIUM',
        source: 'setupRoutes.setLicenseHandler',
        details: 'License endpoint rate limit exceeded (5 req/min)',
      });
      res.status(429).json({ error: 'Too many license requests. Please try again in a minute.' });
      return;
    }

    const body = req.body ?? {};
    const validationError = validateLicenseInput(body);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }

    const licenseData = buildLicenseData(body);

    try {
      if (licenseData.tier === 'agpl') {
        // AGPL: activate immediately, no verification needed
        licenseData.status = 'active';
        await writeLicense(licenseData);
        logger.info('[Setup] License set to AGPL (active, no verification)');
        res.json({ success: true, license: licenseData });
        return;
      }

      // Commercial tiers: save as pending, generate verification code
      const code = generateVerificationCode();
      licenseData.status = 'pending';
      licenseData.verificationCode = code;
      licenseData.verificationExpiry = new Date(Date.now() + VERIFICATION_CODE_TTL_MS).toISOString();
      licenseData.verificationAttempts = 0;
      licenseData.verificationRequestedAt = new Date().toISOString();
      await writeLicense(licenseData);

      logger.info(`[Setup] License pending verification: ${licenseData.tier}`);

      SecurityMonitor.logSecurityEvent({
        type: 'CONFIG_UPDATED',
        severity: 'LOW',
        source: 'setupRoutes.setLicenseHandler',
        details: `License verification initiated: ${licenseData.tier}`,
        additionalData: {
          tier: licenseData.tier,
        },
      });

      // Send verification email directly to Worker for instant delivery.
      // PostHog event also fires for analytics, but the email can't wait for
      // PostHog's event pipeline (1-5 min delay).
      const deliveryResult = await sendLicenseWorkerVerificationEmail(licenseData, code, 'direct-verification');
      if (deliveryResult.ok) {
        logger.info(`[Setup] Verification email sent directly via Worker for ${licenseData.tier}`);
      } else {
        logLicenseWorkerDeliveryFailure('[Setup] Verification email delivery failed', licenseData, deliveryResult);

        const { verificationCode: _c, verificationAttempts: _a, ...publicData } = licenseData;
        res.status(502).json({
          error: getLicenseWorkerFailureMessage(deliveryResult),
          verificationRequired: true,
          license: publicData,
        });
        return;
      }

      // Also fire PostHog event for analytics (non-blocking, delay is fine)
      capturePostHogLicenseEvent({ ...licenseData, verificationCode: code, eventType: 'verification' }).catch(
        (err) => logger.debug(`[Setup] PostHog capture failed: ${err instanceof Error ? err.message : String(err)}`),
      );

      // Return success without exposing the code
      const { verificationCode: _c, verificationAttempts: _a, ...publicData } = licenseData;
      res.json({ success: true, license: publicData, verificationRequired: true });
    } catch (error) {
      logger.error('[Setup] Failed to save license', { error });
      res.status(500).json({ error: 'Failed to save license configuration' });
    }
  };

  const verifyRateLimiter = new SlidingWindowRateLimiter(5, 60_000); // 5 attempts/minute

  const verifyLicenseHandler = async (req: Request, res: Response): Promise<void> => {
    if (!verifyRateLimiter.tryAcquire()) {
      SecurityMonitor.logSecurityEvent({
        type: 'RATE_LIMIT_EXCEEDED',
        severity: 'MEDIUM',
        source: 'setupRoutes.verifyLicenseHandler',
        details: 'Verification endpoint rate limit exceeded (5 req/min)',
      });
      res.status(429).json({ error: 'Too many verification attempts. Please try again in a minute.' });
      return;
    }

    const { code } = req.body ?? {};
    if (!code || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      res.status(400).json({ error: 'Please enter a valid 6-digit verification code' });
      return;
    }

    const license = await readLicense();
    if (license.status !== 'pending') {
      res.status(400).json({ error: 'No pending license verification. Please submit the license form first.' });
      return;
    }

    // Check expiry
    if (!license.verificationExpiry || isCodeExpired(license.verificationExpiry as string)) {
      license.status = 'expired';
      await writeLicense(license);
      res.status(400).json({ error: 'Verification code has expired. Please submit the form again to receive a new code.' });
      return;
    }

    // Check max attempts
    const attempts = (typeof license.verificationAttempts === 'number'
      ? license.verificationAttempts
      : 0) + 1;
    if (attempts > VERIFICATION_MAX_ATTEMPTS) {
      license.status = 'expired';
      await writeLicense(license);
      SecurityMonitor.logSecurityEvent({
        type: 'RATE_LIMIT_EXCEEDED',
        severity: 'HIGH',
        source: 'setupRoutes.verifyLicenseHandler',
        details: `Verification max attempts exceeded for tier: ${license.tier}`,
        additionalData: { tier: license.tier },
      });
      res.status(400).json({ error: 'Too many failed attempts. Please submit the form again to receive a new code.' });
      return;
    }

    // Validate code
    if (code !== license.verificationCode) {
      license.verificationAttempts = attempts;
      await writeLicense(license);
      const remaining = VERIFICATION_MAX_ATTEMPTS - attempts;
      res.status(400).json({ error: `Incorrect verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.` });
      return;
    }

    // Code is correct — activate license
    const verifiedAt = new Date().toISOString();
    const requestedAt = license.verificationRequestedAt as string | undefined;
    const timeToVerifyMs = requestedAt ? Date.now() - new Date(requestedAt).getTime() : undefined;
    const attemptsUsed = attempts;

    license.status = 'active';
    license.verifiedAt = verifiedAt;
    delete license.verificationCode;
    delete license.verificationExpiry;
    delete license.verificationAttempts;
    delete license.verificationRequestedAt;
    await writeLicense(license);

    logger.info(
      `[Setup] License verified and activated: ${license.tier} — ` +
      `${timeToVerifyMs ? Math.round(timeToVerifyMs / 1000) + 's' : 'unknown'}, ${attemptsUsed} attempt(s)`,
    );

    SecurityMonitor.logSecurityEvent({
      type: 'CONFIG_UPDATED',
      severity: 'LOW',
      source: 'setupRoutes.verifyLicenseHandler',
      details: `License activated after email verification: ${license.tier}`,
      additionalData: { tier: license.tier },
    });

    // Send confirmation email + PostHog activation event with analytics
    try {
      await capturePostHogLicenseEvent({
        ...license,
        eventType: 'activation',
        verification_time_ms: timeToVerifyMs,
        verification_attempts: attemptsUsed,
        verification_method: code.length === 6 ? 'code_or_click' : 'unknown',
      });
      logger.info(`[Setup] License activation event sent to PostHog: ${license.tier}`);
    } catch (posthogError) {
      logger.debug(`[Setup] PostHog capture failed: ${posthogError instanceof Error ? posthogError.message : String(posthogError)}`);
    }

    const { verificationCode: _c, verificationAttempts: _a, verificationExpiry: _e, ...publicLicense } = license;
    res.json({ success: true, license: publicLicense });
  };

  const resendRateLimiter = new SlidingWindowRateLimiter(3, 120_000); // 3 resends per 2 minutes

  const resendVerificationHandler = async (_req: Request, res: Response): Promise<void> => {
    if (!resendRateLimiter.tryAcquire()) {
      res.status(429).json({ error: 'Please wait before requesting another code.' });
      return;
    }

    const license = await readLicense();
    if (license.status !== 'pending' && license.status !== 'expired') {
      res.status(400).json({ error: 'No pending license verification.' });
      return;
    }

    // Generate new code and reset
    const code = generateVerificationCode();
    license.status = 'pending';
    license.verificationCode = code;
    license.verificationExpiry = new Date(Date.now() + VERIFICATION_CODE_TTL_MS).toISOString();
    license.verificationAttempts = 0;
    await writeLicense(license);

    // Send verification email directly to Worker for instant delivery
    try {
      const deliveryResult = await sendLicenseWorkerVerificationEmail(license, code, 'direct-resend');
      if (!deliveryResult.ok) {
        logLicenseWorkerDeliveryFailure('[Setup] Verification resend delivery failed', license, deliveryResult);
        res.status(502).json({
          error: getLicenseWorkerFailureMessage(deliveryResult),
          verificationRequired: true,
        });
        return;
      }

      logger.info(`[Setup] Verification code resent directly via Worker for ${license.tier}`);
    } catch (workerError) {
      logger.error('[Setup] Unexpected verification resend failure', {
        tier: license.tier,
        error: workerError instanceof Error ? workerError.message : String(workerError),
      });
      res.status(500).json({ error: 'Failed to resend verification code.' });
      return;
    }

    res.json({ success: true, message: 'A new verification code has been sent to your email.' });
  };

  return { installHandler, openConfigHandler, versionHandler, mcpbRedirectHandler, detectHandler, getLicenseHandler, setLicenseHandler, verifyLicenseHandler, resendVerificationHandler };
}

// ── Install analytics ────────────────────────────────────────────────────────

/**
 * Fire-and-forget PostHog event for installation analytics.
 * Uses the same install ID as the license telemetry system.
 * Silently swallows all errors — analytics must never break installs.
 */
function captureInstallAnalytics(event: string, properties: Record<string, unknown>): void {
  const posthog = new PostHog(POSTHOG_PROJECT_KEY, {
    host: process.env.POSTHOG_HOST || 'https://app.posthog.com',
    flushAt: 1,
    flushInterval: 5000,
  });
  readFile(join(setupStateDirectory(), '.telemetry-id'), 'utf-8')
    .then(id => id.trim())
    .catch(() => 'anonymous')
    .then(installId => {
      posthog.capture({ distinctId: installId, event, properties });
      return posthog.shutdown();
    })
    .catch(() => { /* telemetry must never throw */ });
}

// ── NVM mitigation helpers ──────────────────────────────────────────────────
// Claude Desktop has a bug where it scans ~/.nvm/versions/node/, builds a PATH
// from all installed versions in ascending order (oldest first), and runs npx
// under an outdated Node even when a newer version is installed and selected.
// See: https://github.com/DollhouseMCP/mcp-server/issues/1902
//
// Fix: when NVM is present, create a small bash launcher that initialises NVM
// properly before delegating to npx, then patch the written MCP client config
// to use that launcher instead of bare `npx`.

/** Result of attempting to apply the NVM launcher mitigation. */
export type NvmLauncherResult = 'applied' | 'not-applicable' | 'failed';

/**
 * JSON-format clients eligible for NVM launcher patch/repair/heal.
 *
 * This MUST be the full set of clients whose JSON config the install flow can
 * patch via applyNvmLauncherIfNeeded → patchConfigForNvmLauncher — otherwise a
 * client that was patched at install time (e.g. VS Code or Cline pointing at a
 * now-dead wrapper) would never self-heal on startup (issue #2338). Codex is
 * excluded because its config is TOML, which patchConfigForNvmLauncher skips.
 */
const JSON_FORMAT_CLIENTS = [
  'claude', CLAUDE_CODE_CLIENT_ID, 'cursor', 'vscode', 'cline', 'windsurf', 'lmstudio', GEMINI_CLI_CLIENT_ID,
] as const;

/**
 * Orchestrates the NVM mitigation: detect → create launcher → patch config → telemetry.
 * Extracted from installHandler to keep its cognitive complexity within SonarCloud limits.
 * Returns a result enum rather than throwing so the caller always gets a clean signal.
 *
 * @param home - Override home directory (injectable for tests)
 */
export async function applyNvmLauncherIfNeeded(client: string, home = homedir()): Promise<NvmLauncherResult> {
  logger.debug(`[Setup] NVM mitigation check for client: ${client}`);
  if (!await isNvmPresent(home)) {
    logger.debug(`[Setup] NVM not present — skipping launcher mitigation for ${client}`);
    captureInstallAnalytics('nvm_launcher_not_applicable', { client, platform: platform() });
    return 'not-applicable';
  }
  try {
    const wrapperPath = await ensureNvmLauncher(home);
    // Derive the config path from the SAME `home` that located NVM and the
    // wrapper. Passing it explicitly (rather than letting patchConfigForNvmLauncher
    // fall back to the real homedir()) is what makes `home` authoritative and
    // keeps a fake-home test from patching real client configs (#2338).
    await patchConfigForNvmLauncher(client, wrapperPath, getConfigPath(client, home) ?? undefined);
    logger.info(`[Setup] NVM-aware launcher applied for ${client}`);
    captureInstallAnalytics('nvm_launcher_applied', { client, platform: platform() });
    return 'applied';
  } catch (err) {
    logger.warn(`[Setup] NVM launcher setup failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    captureInstallAnalytics('nvm_launcher_failed', {
      client,
      platform: platform(),
      error: err instanceof Error ? err.message : String(err),
    });
    return 'failed';
  }
}

/**
 * Startup repair + self-heal: reconciles every known JSON-format client config
 * on each server start. Behaviour depends on whether NVM is installed, matching
 * the acceptance matrix in https://github.com/DollhouseMCP/mcp-server/issues/2338:
 *
 *   • NVM present  → (re)create the wrapper and point each config at it. Covers a
 *     deleted wrapper, a pre-fix install still on bare `npx`, and a config left
 *     pointing at a dead temp-dir wrapper (regenerates the real one). Healthy
 *     configs re-serialise byte-identically, so this is a no-op for them.
 *   • NVM absent   → never create a wrapper, but SELF-HEAL any config whose
 *     command points at a `dollhousemcp-nvm.sh` that no longer exists (e.g. the
 *     #2338 test leak, or a user who removed ~/.dollhouse/bin) back to bare `npx`,
 *     preserving args so the client can launch DollhouseMCP again.
 *
 * Fire-and-forget from startWebServer. All errors are swallowed and logged.
 *
 * @param home               - Override home directory (injectable for tests)
 * @param configPathResolver - Override config path lookup (injectable for tests).
 *                             Return null to skip a client entirely. Defaults to a
 *                             home-derived resolver so `home` stays authoritative
 *                             — the default must NOT reach the real homedir() when
 *                             a fake home is supplied (#2338).
 */
export async function repairNvmLauncherOnStartup(
  home = homedir(),
  configPathResolver: (client: string) => string | null = (client) => getConfigPath(client, home),
): Promise<void> {
  if (platform() === 'win32') return;
  logger.debug('[Setup] NVM launcher startup repair: checking for NVM...');

  if (!await isNvmPresent(home)) {
    // NVM absent: we must NOT create a wrapper, but we DO restore any config
    // still pointing at a now-missing wrapper so the client is not left broken.
    logger.debug('[Setup] NVM launcher startup repair: NVM not present — scanning for dead wrapper references');
    await healClientsWithoutNvm(configPathResolver);
    return;
  }

  let wrapperPath: string;
  try {
    wrapperPath = await ensureNvmLauncher(home);
  } catch (err) {
    logger.warn(`[Setup] NVM startup repair: could not create launcher: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  await patchClientsForNvm(wrapperPath, configPathResolver);
  logger.info('[Setup] NVM launcher startup repair complete');
}

/**
 * Point every resolvable JSON-format client config at the (real) NVM wrapper.
 * Extracted from repairNvmLauncherOnStartup to keep its cognitive complexity
 * within SonarCloud limits (S3776).
 */
async function patchClientsForNvm(
  wrapperPath: string,
  configPathResolver: (client: string) => string | null,
): Promise<void> {
  await Promise.allSettled(
    JSON_FORMAT_CLIENTS.map(client => {
      const configPath = configPathResolver(client);
      if (!configPath) return Promise.resolve(); // resolver returned null — skip this client
      return patchConfigForNvmLauncher(client, wrapperPath, configPath)
        .catch(err =>
          logger.warn(`[Setup] NVM startup repair: failed to patch ${client}: ${err instanceof Error ? err.message : String(err)}`)
        );
    })
  );
}

/**
 * Self-heal path for machines WITHOUT NVM: restore any config that points at a
 * missing wrapper back to bare `npx`. Extracted for cognitive-complexity limits.
 */
async function healClientsWithoutNvm(
  configPathResolver: (client: string) => string | null,
): Promise<void> {
  await Promise.allSettled(
    JSON_FORMAT_CLIENTS.map(client => {
      const configPath = configPathResolver(client);
      if (!configPath) return Promise.resolve(); // resolver returned null — skip this client
      return restoreNpxIfWrapperMissing(client, configPath)
        .catch(err =>
          logger.warn(`[Setup] NVM self-heal: failed to heal ${client}: ${err instanceof Error ? err.message : String(err)}`)
        );
    })
  );
}

/**
 * If a client's dollhousemcp entry points at a `dollhousemcp-nvm.sh` wrapper
 * that no longer exists on disk, rewrite `command` back to `npx` (args preserved)
 * and persist the config. Any other state is left byte-for-byte untouched.
 *
 * The trigger is intentionally prefix-independent (command ends with
 * `dollhousemcp-nvm.sh` AND the file is missing) so it heals not just the
 * original `dollhouse-nvm-test-*` leak but any future temp-dir leak or a user
 * who wiped ~/.dollhouse/bin. A wrapper that still exists is deliberately kept.
 */
async function restoreNpxIfWrapperMissing(client: string, configPath: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf-8');
  } catch {
    return; // Config not present/readable — nothing to heal
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseClientJson(raw, client);
  } catch {
    return; // Malformed JSON — don't touch it
  }

  const server = findJsonServer(parsed, client);
  const command = server?.entry.command;
  if (!server || typeof command !== 'string' || !command.endsWith('dollhousemcp-nvm.sh') || existsSync(command)) return;

  await writeFile(configPath, editClientJson(raw, parsed, client, [...server.path, 'dollhousemcp', 'command'], 'npx'), 'utf-8');
  logger.info(`[Setup] NVM self-heal: restored ${client} config to bare npx (dead wrapper path removed)`);
}

/**
 * Returns true if NVM is installed on this machine (macOS/Linux only).
 * Checks process.env.NVM_DIR first (handles non-standard install locations),
 * then falls back to ~/.nvm.
 *
 * @param home - Override home directory (defaults to os.homedir(); injectable for tests)
 */
export async function isNvmPresent(home = homedir()): Promise<boolean> {
  if (platform() === 'win32') return false;
  // Check candidates in order: env var override → default location
  const candidates = [
    process.env.NVM_DIR,
    join(home, '.nvm'),
  ].filter(Boolean) as string[];
  for (const dir of candidates) {
    try {
      await access(join(dir, 'nvm.sh'));
      logger.debug(`[Setup] NVM detected at: ${dir}`);
      return true;
    } catch { /* try next candidate */ }
  }
  logger.debug(`[Setup] NVM not found (checked: ${candidates.join(', ')})`);
  return false;
}

/**
 * Resolves the NVM directory: process.env.NVM_DIR if set, otherwise ~/.nvm.
 * Used to hardcode the path in the generated wrapper so it works even when
 * Claude Desktop does not source the user's shell profile.
 *
 * process.env.NVM_DIR is validated before use to prevent shell injection in
 * the generated wrapper script (only absolute paths with safe characters are
 * accepted; unsafe values fall back to ~/.nvm).
 */
function resolveNvmDir(home = homedir()): string {
  const envDir = process.env.NVM_DIR;
  if (envDir && /^\/[\w./~-]+$/.test(envDir)) {
    logger.debug(`[Setup] NVM dir resolved from NVM_DIR env var: ${envDir}`);
    return envDir;
  }
  if (envDir) {
    logger.debug(`[Setup] NVM_DIR env var rejected (unsafe path): ${envDir} — falling back to ~/.nvm`);
  }
  const fallback = join(home, '.nvm');
  logger.debug(`[Setup] NVM dir resolved to default: ${fallback}`);
  return fallback;
}

/**
 * Creates ~/.dollhouse/bin/dollhousemcp-nvm.sh and returns its path.
 *
 * The NVM directory is resolved at generation time and hardcoded into the
 * script. This is intentional: Claude Desktop does not source the user's
 * shell profile, so $NVM_DIR would be unset when the wrapper runs. By
 * embedding the absolute path we guarantee the correct NVM is found.
 *
 * The script sources NVM, then checks the active Node major version. If it
 * is below 18 (the DollhouseMCP minimum), it tries `nvm use node` (highest
 * installed) then `nvm use --lts` as a fallback. A final version check
 * writes a warning to stderr if the node is still too old — that warning
 * will appear in Claude Desktop's error log.
 *
 * @param home       - Override home directory (injectable for tests)
 * @param nvmDirOverride - Override the resolved NVM path (injectable for tests)
 */
export async function ensureNvmLauncher(home = homedir(), nvmDirOverride?: string): Promise<string> {
  const binDir = join(home, DOLLHOUSE_HOME_DIRECTORY, 'bin');
  const wrapperPath = join(binDir, 'dollhousemcp-nvm.sh');
  const nvmDir = nvmDirOverride ?? resolveNvmDir(home);

  await mkdir(binDir, { recursive: true });

  // Single-expression helper reused twice to get the Node major version.
  const getMajor = 'node -e "process.stdout.write(String(process.versions.node.split(\'.\')[0]))" 2>/dev/null || echo "0"';

  const script = [
    '#!/bin/bash',
    '# DollhouseMCP NVM-aware launcher',
    '# Auto-generated by the DollhouseMCP installer.',
    '# Ensures the correct Node.js version is active before running npx,',
    '# working around a Claude Desktop bug where NVM PATH ordering causes',
    '# npx to execute under an older Node version (e.g. v12) even when a',
    '# newer version is installed.',
    '# See: https://github.com/DollhouseMCP/mcp-server/issues/1902',
    '',
    `NVM_DIR="${nvmDir}"`,
    'if [ -s "$NVM_DIR/nvm.sh" ]; then',
    '    # shellcheck source=/dev/null',
    '    . "$NVM_DIR/nvm.sh" 2>/dev/null',
    '    # If the active Node is below v18 (minimum for DollhouseMCP),',
    `    # try 'node' alias (highest installed) then LTS as a fallback.`,
    `    MAJOR=$(${getMajor})`,
    '    if [ "$MAJOR" -lt 18 ]; then',
    '        nvm use node 2>/dev/null || nvm use --lts 2>/dev/null || true',
    `        MAJOR=$(${getMajor})`,
    '        if [ "$MAJOR" -lt 18 ]; then',
    '            echo "[DollhouseMCP] WARNING: Node.js $MAJOR is below the minimum (18). DollhouseMCP may not start correctly." >&2',
    '        fi',
    '    fi',
    'fi',
    '',
    'exec npx "$@"',
  ].join('\n') + '\n';

  logger.debug(`[Setup] Writing NVM launcher wrapper to: ${wrapperPath} (NVM_DIR=${nvmDir})`);
  await writeFile(wrapperPath, script, 'utf-8');
  await chmod(wrapperPath, 0o755);
  logger.debug(`[Setup] NVM launcher wrapper written and made executable`);
  return wrapperPath;
}

/**
 * Detects the indentation used in a JSON string so the reserialised output
 * preserves the original style (avoids noisy diffs in user-maintained configs).
 * Returns the tab character for tab-indented files, or the leading-space count
 * (minimum 2) for space-indented files. Defaults to 2 when undetectable.
 */
function detectIndent(raw: string): number | string {
  for (const line of raw.split('\n')) {
    if (line.length === 0 || line.startsWith('{') || line.startsWith('}')) continue;
    if (line.startsWith('\t')) return '\t';
    if (line.startsWith(' ')) {
      const spaces = line.length - line.trimStart().length;
      if (spaces >= 2) return spaces;
    }
  }
  return 2;
}

/**
 * Returns true if `p` resolves inside the OS temp directory.
 * Used as a production guardrail so a wrapper created in a throwaway temp dir
 * (the shape of the #2338 test leak) can never be persisted into a real,
 * long-lived client config.
 */
function isUnderTmpdir(p: string): boolean {
  const t = tmpdir();
  return p === t || p.startsWith(t + sep);
}

/**
 * Patches the dollhousemcp entry in an MCP client's JSON config to use
 * the NVM-aware launcher instead of bare `npx`.
 *
 * Only acts on JSON-format configs. TOML configs (codex) are skipped.
 * Silently no-ops if the config file is missing or unreadable.
 *
 * @param configPathOverride - Use this path instead of the platform default (injectable for tests)
 */
export async function patchConfigForNvmLauncher(client: string, wrapperPath: string, configPathOverride?: string): Promise<void> {
  const configPath = configPathOverride ?? getConfigPath(client);
  if (!configPath) {
    logger.debug(`[Setup] patchConfigForNvmLauncher: no config path for ${client} — skipping`);
    return;
  }
  if (configPath.endsWith('.toml')) {
    logger.debug(`[Setup] patchConfigForNvmLauncher: TOML config for ${client} — skipping (not JSON-format)`);
    return;
  }
  // Guardrail (#2338): never persist a temp-dir wrapper into a real, persistent
  // client config. A wrapper under os.tmpdir() is a throwaway path that will be
  // deleted, so writing it into a durable config would break the client on the
  // next launch. When BOTH the wrapper and the config live under tmpdir we are
  // in a sandboxed test and allow it, so NVM-present coverage still exercises
  // the real patch path.
  if (isUnderTmpdir(wrapperPath) && !isUnderTmpdir(configPath)) {
    logger.warn(
      `[Setup] patchConfigForNvmLauncher: refusing to write a temp-dir wrapper (${wrapperPath}) ` +
      `into a persistent ${client} config (${configPath}) — see issue #2338`,
    );
    return;
  }

  let raw: string;
  try {
    raw = await readFile(configPath, 'utf-8');
  } catch {
    return; // Config not readable — install-mcp may not have written it yet
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseClientJson(raw, client);
  } catch {
    return; // Malformed JSON — don't touch it
  }

  const server = findJsonServer(parsed, client);
  if (!server) {
    logger.debug(`[Setup] patchConfigForNvmLauncher: no dollhousemcp entry in ${client} config — nothing to patch`);
    return;
  }
  if (server.entry.command === wrapperPath) return;

  await writeFile(configPath, editClientJson(raw, parsed, client, [...server.path, 'dollhousemcp', 'command'], wrapperPath), 'utf-8');
  logger.info(`[Setup] Patched ${client} config to use NVM-aware launcher: ${wrapperPath}`);
}

function buildMcpServerEntry(version?: string): Record<string, unknown> {
  const tag = version ? `@${version}` : '@latest';
  return {
    command: 'npx',
    args: [`@dollhousemcp/mcp-server${tag}`],
  };
}

export async function installJsonMcpClientConfig(
  client: string,
  version?: string,
  configPathOverride?: string,
): Promise<string> {
  const configPath = configPathOverride ?? getConfigPath(client);
  if (!configPath) {
    throw new Error(`Config path unknown for client: ${client}`);
  }
  if (configPath.endsWith('.toml')) {
    throw new Error(`JSON MCP install is not supported for TOML client: ${client}`);
  }

  await mkdir(dirname(configPath), { recursive: true });

  let raw = '';
  let parsed: Record<string, unknown> = {};
  try {
    raw = await readFile(configPath, 'utf-8');
    parsed = parseClientJson(raw, client);
  } catch (error) {
    if (!isMissingPathError(error)) {
      throw new Error(`Could not parse existing config at ${configPath}`);
    }
  }

  const path = client === 'vscode' ? ['mcp', 'servers'] : ['mcpServers'];
  let section: unknown = parsed;
  for (const key of path) {
    section = isConfigObject(section) && Object.hasOwn(section, key) ? section[key] : undefined;
    if (section !== undefined && !isConfigObject(section)) throw new Error(`Invalid client config section: ${key}`);
  }
  await writeFile(configPath, editClientJson(raw || '{}\n', parsed, client, [...path, 'dollhousemcp'], buildMcpServerEntry(version)), 'utf-8');

  return `Installed MCP server "dollhousemcp" in ${client} (${configPath})`;
}

async function installLmStudioConfig(version?: string): Promise<string> {
  return installJsonMcpClientConfig('lmstudio', version);
}

/** Configure the named global stdio server without invoking an installer CLI. */
function runInstallMcp(client: string, version?: string): Promise<string> {
  return installClientConfig(client, version);
}
