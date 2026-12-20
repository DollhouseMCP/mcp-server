import { retiredNotices } from '../handlers/mcp-aql/policies/RetiredTools.js';
import { consoleRunDirectory } from '../config/standaloneWebPaths.js';
import { getDollhouseMcpServerNames } from '../config/mcpServerNames.js';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { SecurityMonitor } from '../security/securityMonitor.js';
import { UnicodeValidator } from '../security/validators/unicodeValidator.js';
import { logger } from './logger.js';
import { getClaudeHookSettingsPath } from './permissionHooks.js';

// These modes intentionally describe who has the final say when Dollhouse and the host disagree:
// - off: the host permission system is fully in charge
// - shared: both systems participate, but the host can still be stricter
// - authoritative: Dollhouse is the source of truth for the managed host slice
export const PERMISSION_AUTHORITY_MODES = ['off', 'shared', 'authoritative'] as const;
export type PermissionAuthorityMode = typeof PERMISSION_AUTHORITY_MODES[number];

export const PERMISSION_AUTHORITY_HOSTS = [
  'antigravity',
  'claude-code',
  'codex',
  'cursor',
  'vscode',
  'windsurf',
  'gemini-cli',
] as const;
export type PermissionAuthorityHost = typeof PERMISSION_AUTHORITY_HOSTS[number];

export interface PermissionAuthorityHostState {
  mode: PermissionAuthorityMode;
  reason?: string;
  updatedAt: string;
  backupPath?: string;
  lastSyncedAt?: string;
  scope?: 'user';
}

export interface PermissionAuthorityState {
  warnings?: string[];
  version: 1;
  defaultMode: PermissionAuthorityMode;
  updatedAt: string;
  hosts: Partial<Record<PermissionAuthorityHost, PermissionAuthorityHostState>>;
}

export interface AuthorityPolicySnapshot {
  combinedAllowPatterns?: string[];
  combinedConfirmPatterns?: string[];
  combinedDenyPatterns?: string[];
}

const marker = '_dollhousePermissionAuthority';
const decisions = ['allow', 'ask', 'deny'] as const;
type Rules = Record<typeof decisions[number], string[]>;
type Settings = Record<string, unknown>;

// User lists can contain duplicates. Ownership records are always ordered sets.
const patterns = z.array(z.string().refine(value => value.trim().length > 0));
const distinctPatterns = patterns.refine(list => new Set(list).size === list.length);
const recordedRules = z.strictObject({ allow: distinctPatterns, ask: distinctPatterns, deny: distinctPatterns });
const metadataFields = { host: z.literal('claude-code'), syncedAt: z.iso.datetime() };
const authorityMetadata = z.discriminatedUnion('version', [
  z.strictObject({ ...metadataFields, version: z.literal(1), managedPermissions: recordedRules }),
  z.strictObject({
    ...metadataFields, version: z.literal(2),
    baseline: recordedRules, added: recordedRules, hiddenAllows: distinctPatterns,
  }),
]);
type AuthorityMetadata = z.infer<typeof authorityMetadata>;
type AuthorityV2 = Extract<AuthorityMetadata, { version: 2 }>;

interface PermissionAuthorityBackup {
  version: 1;
  existed: boolean;
  raw?: string;
}

export interface SetPermissionAuthorityModeInput {
  host: PermissionAuthorityHost;
  mode: PermissionAuthorityMode;
  reason?: string;
  policies?: AuthorityPolicySnapshot;
  homeDir?: string;
  now?: Date;
}

export function getPermissionAuthorityStatePath(homeDir = homedir()): string {
  return join(consoleRunDirectory(homeDir), 'permission-authority.json');
}

function getPermissionAuthorityBackupDir(homeDir = homedir()): string {
  return join(consoleRunDirectory(homeDir), 'permission-authority-backups');
}

export function getDefaultPermissionAuthorityState(now = new Date()): PermissionAuthorityState {
  return {
    version: 1,
    defaultMode: 'shared',
    updatedAt: now.toISOString(),
    hosts: {},
  };
}

function hostRuleWarning(notice: ReturnType<typeof retiredNotices>[number]) {
  const reason = notice.explicit ? 'Dead host rule' : 'Review host wildcard for retired names';
  return reason + ' (Claude Code). ' + notice.message;
}

function hostNotices(rules: Rules) {
  return retiredNotices({ description: 'Claude Code settings',
    denyPatterns: rules.deny, allowPatterns: rules.allow, confirmPatterns: rules.ask }, true);
}

async function withHostWarnings(state: PermissionAuthorityState, homeDir: string, removed?: Rules): Promise<PermissionAuthorityState> {
  try {
    const { rules } = parseSettings(await readSettingsFile(getClaudeHookSettingsPath(homeDir)));
    const warnings = hostNotices(rules).map(hostRuleWarning);
    if (removed) warnings.push(...hostNotices(removed).map(notice => 'Removed from Claude Code settings. ' + notice.message));
    if (warnings.length) return { ...state, warnings };
  } catch (error) {
    logger.warn('[PermissionAuthority] Cannot check host rules', { error });
    return { ...state, warnings: ['Could not inspect Claude Code permission rules. Review the settings before relying on them.'] };
  }
  return state;
}

export async function readPermissionAuthorityState(homeDir = homedir()): Promise<PermissionAuthorityState> {
  return withHostWarnings(await readStoredAuthority(homeDir), homeDir);
}

async function readStoredAuthority(homeDir: string): Promise<PermissionAuthorityState> {
  const statePath = getPermissionAuthorityStatePath(homeDir);
  try {
    const raw = await fs.readFile(statePath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<PermissionAuthorityState>;
    return {
      version: 1,
      defaultMode: isPermissionAuthorityMode(parsed.defaultMode) ? parsed.defaultMode : 'shared',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      hosts: normalizeHostStateMap(parsed.hosts),
    };
  } catch (error) {
    if (!isMissingFileError(error)) {
      logger.warn(`[PermissionAuthority] Failed to read ${statePath}: ${String(error)}`);
    }
    return getDefaultPermissionAuthorityState();
  }
}

export async function writePermissionAuthorityState(
  state: PermissionAuthorityState,
  homeDir = homedir(),
): Promise<void> {
  const statePath = getPermissionAuthorityStatePath(homeDir);
  await fs.mkdir(dirname(statePath), { recursive: true });
  await writeTextFileAtomically(statePath, JSON.stringify(state, null, 2) + '\n');
}

export function getHostAuthorityMode(
  state: PermissionAuthorityState,
  host: PermissionAuthorityHost,
): PermissionAuthorityMode {
  return state.hosts[host]?.mode ?? state.defaultMode;
}

export async function setPermissionAuthorityMode(input: SetPermissionAuthorityModeInput): Promise<PermissionAuthorityState> {
  const homeDir = input.homeDir ?? homedir();
  const now = input.now ?? new Date();
  const state = await readStoredAuthority(homeDir);
  const normalizedHost = normalizeAuthorityHostInput(input.host);
  const normalizedMode = normalizeAuthorityModeInput(input.mode);
  const normalizedReason = normalizeAuthorityReason(input.reason);
  const previousHostState = state.hosts[normalizedHost];
  const previousMode = previousHostState?.mode ?? state.defaultMode;
  try {
    if (normalizedMode === 'authoritative' && !input.policies) {
      throw new Error('Authoritative mode requires a policy snapshot.');
    }

    if (normalizedHost !== 'claude-code' && normalizedMode === 'authoritative') {
      throw new Error(`Authoritative mode is not implemented yet for ${normalizedHost}.`);
    }

    let update: AuthorityUpdate = {};
    if (normalizedHost === 'claude-code') {
      update = await prepareClaudeSettings({
        homeDir, now, previousHostState,
        active: previousMode === 'authoritative',
        policies: normalizedMode === 'authoritative' ? input.policies : undefined,
      });
    }

    state.hosts[normalizedHost] = {
      mode: normalizedMode,
      reason: normalizedReason,
      updatedAt: now.toISOString(),
      scope: 'user',
      ...update.sync,
    };
    state.updatedAt = now.toISOString();
    await persistAuthorityUpdate(state, homeDir, update.change);

    SecurityMonitor.logSecurityEvent({
      type: 'CONFIG_UPDATED',
      severity: 'LOW',
      source: 'permissionAuthority.setPermissionAuthorityMode',
      details: `Permission authority for ${normalizedHost} changed from ${previousMode} to ${normalizedMode}`,
      additionalData: {
        host: normalizedHost,
        previousMode,
        mode: normalizedMode,
        reason: normalizedReason,
      },
    });

    return withHostWarnings(state, homeDir, update.removed);
  } catch (error) {
    throw withAuthorityContext(error, `Failed to set permission authority for ${normalizedHost} to ${normalizedMode}`);
  }
}

function normalizeAuthorityText(value: string): string {
  return UnicodeValidator.normalize(value).normalizedContent.trim();
}

function normalizeAuthorityHostInput(value: PermissionAuthorityHost): PermissionAuthorityHost {
  const normalized = normalizeAuthorityText(value).toLowerCase();
  if (!isPermissionAuthorityHost(normalized)) {
    throw new Error(`Unsupported permission authority host: ${value}`);
  }
  return normalized;
}

function normalizeAuthorityModeInput(value: PermissionAuthorityMode): PermissionAuthorityMode {
  const normalized = normalizeAuthorityText(value).toLowerCase();
  if (!isPermissionAuthorityMode(normalized)) {
    throw new Error(`Unsupported permission authority mode: ${value}`);
  }
  return normalized;
}

function normalizeAuthorityReason(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = normalizeAuthorityText(value);
  return normalized === '' ? undefined : normalized;
}

function normalizeHostStateMap(
  rawHosts: unknown,
): Partial<Record<PermissionAuthorityHost, PermissionAuthorityHostState>> {
  if (!rawHosts || typeof rawHosts !== 'object' || Array.isArray(rawHosts)) {
    return {};
  }

  const normalized: Partial<Record<PermissionAuthorityHost, PermissionAuthorityHostState>> = {};
  for (const [rawHost, rawState] of Object.entries(rawHosts as Record<string, unknown>)) {
    if (!isPermissionAuthorityHost(rawHost)) {
      continue;
    }

    const hostState = normalizeHostState(rawState);
    if (!hostState) {
      continue;
    }

    normalized[rawHost] = hostState;
  }

  return normalized;
}

function normalizeHostState(rawState: unknown): PermissionAuthorityHostState | null {
  if (!rawState || typeof rawState !== 'object' || Array.isArray(rawState)) {
    return null;
  }

  const hostState = rawState as Partial<PermissionAuthorityHostState>;
  if (!isPermissionAuthorityMode(hostState.mode)) {
    return null;
  }

  return {
    mode: hostState.mode,
    reason: typeof hostState.reason === 'string' ? hostState.reason : undefined,
    updatedAt: typeof hostState.updatedAt === 'string' ? hostState.updatedAt : new Date().toISOString(),
    backupPath: typeof hostState.backupPath === 'string' ? hostState.backupPath : undefined,
    lastSyncedAt: typeof hostState.lastSyncedAt === 'string' ? hostState.lastSyncedAt : undefined,
    scope: hostState.scope === 'user' ? 'user' : undefined,
  };
}

function isPermissionAuthorityMode(value: unknown): value is PermissionAuthorityMode {
  return typeof value === 'string' && PERMISSION_AUTHORITY_MODES.includes(value as PermissionAuthorityMode);
}

function isPermissionAuthorityHost(value: string): value is PermissionAuthorityHost {
  return (PERMISSION_AUTHORITY_HOSTS as readonly string[]).includes(value);
}

function isMissingFileError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'ENOENT');
}

async function readSettingsFile(path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, 'utf-8');
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }
}

function requireObject(value: unknown): Settings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Claude Code settings object.');
  }
  return value as Settings;
}

function readPatterns(value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  const result = patterns.safeParse(value);
  if (!result.success) {
    throw new Error('Invalid permission rule list.');
  }
  return [...new Set(result.data)];
}

function parseSettings(raw: string | null) {
  // V1 backed up blank files verbatim and treated them as empty settings.
  const settings = raw?.trim() ? requireObject(JSON.parse(raw)) : {};
  const permissions = settings.permissions === undefined ? {} : requireObject(settings.permissions);
  const rules = {
    allow: readPatterns(permissions.allow),
    ask: readPatterns(permissions.ask),
    deny: readPatterns(permissions.deny),
  };
  return { settings, permissions, rules };
}

type ParsedSettings = ReturnType<typeof parseSettings>;

function getAuthorityMetadata(settings: Settings): AuthorityMetadata | null {
  if (!(marker in settings)) {
    return null;
  }
  const result = authorityMetadata.safeParse(settings[marker]);
  if (!result.success) {
    throw new Error('Invalid permission authority metadata.');
  }
  return result.data;
}

function difference(entries: string[], excluded: string[]): string[] {
  const skip = new Set(excluded);
  return entries.filter(entry => !skip.has(entry));
}

// Earlier v2 writers only checked the restriction side. Keep reading their exports.
function previouslyCovered(allow: string, restriction: string): boolean {
  return matchesPrefix(restriction, allow) || (!restriction.includes(':') && allow.startsWith(`${restriction}:`));
}

function matchesPrefix(pattern: string, value: string): boolean {
  return pattern.endsWith('*') ? value.startsWith(pattern.slice(0, -1)) : pattern === value;
}

function simplePattern(pattern: string): boolean {
  return !pattern.includes('?') && !pattern.slice(0, -1).includes('*');
}

// Each cell says whether these two prefixes have a common match. A star
// can match nothing or absorb the next character on the opposite side.
// Keep just the previous row and the current one, even for long host rules.
function globsOverlap(left: string, right: string): boolean {
  // Plain names and trailing stars are the common case for MCP tools.
  if (simplePattern(left) && simplePattern(right)) {
    return matchesPrefix(left, right) || matchesPrefix(right, left);
  }
  let previous = [true];
  for (const char of right) previous.push(char === '*' && previous.at(-1) === true);
  for (const a of left) {
    const current = [a === '*' && previous[0]];
    let j = 0;
    for (const b of right) {
      const overlap = a === '*' || b === '*'
        ? previous[j + 1] || current[j]
        : previous[j] && (a === b || a === '?' || b === '?');
      current.push(overlap);
      j++;
    }
    previous = current;
  }
  return previous.at(-1) === true;
}

function conflictsWithRestriction(allow: string, restriction: string): boolean {
  if (globsOverlap(allow, restriction)) return true;
  if (allow.includes(':') === restriction.includes(':')) return false;
  // A bare tool also covers its argument-specific rules.
  return allow.includes(':')
    ? globsOverlap(allow, `${restriction}:*`)
    : globsOverlap(`${allow}:*`, restriction);
}

function managedRules(policies: AuthorityPolicySnapshot) {
  const deny = readPatterns(policies.combinedDenyPatterns);
  const required = getDollhouseMcpServerNames().flatMap(name =>
    [`mcp__${name}__mcp_aql_execute*`, `mcp__${name}__mcp_aql`]);
  const candidates = [...readPatterns(policies.combinedConfirmPatterns), ...required];
  const ask = difference([...new Set(candidates)], deny);
  const allow = difference(readPatterns(policies.combinedAllowPatterns), [...deny, ...ask]);
  return { allow, ask, deny, required };
}

function composeRules(user: Rules, managed: ReturnType<typeof managedRules>) {
  const stronger = new Set([...managed.deny, ...managed.ask]);
  // Only the server's mandatory endpoint prompts override broader grants.
  const overlapsRequired = (allow: string) => managed.required.some(rule => conflictsWithRestriction(allow, rule));
  const restrictions = [...user.deny, ...user.ask, ...stronger];
  const added = {
    allow: difference(managed.allow, user.allow)
      .filter(allow => !overlapsRequired(allow) && !restrictions.some(rule => previouslyCovered(allow, rule))),
    ask: difference(managed.ask, user.ask),
    deny: difference(managed.deny, user.deny),
  };
  const hiddenAllows = user.allow.filter(entry => stronger.has(entry) || overlapsRequired(entry));
  const written = {
    allow: [...difference(user.allow, hiddenAllows), ...added.allow],
    ask: [...user.ask, ...added.ask],
    deny: [...user.deny, ...added.deny],
  };
  return { written, added, hiddenAllows };
}

// These invariants describe the previous export. The live lists may have
// changed independently, so never require them to match that export.
function validateOwnership({ baseline, added, hiddenAllows }: AuthorityV2, original: Rules): void {
  const owned = [...added.allow, ...added.ask, ...added.deny];
  const restrictions = [...baseline.ask, ...baseline.deny, ...added.ask, ...added.deny];
  const overlap = decisions.some(key => added[key].some(rule => baseline[key].includes(rule)));
  const missingOriginal = difference(original.ask, baseline.ask).length > 0
    || difference(original.deny, baseline.deny).length > 0;
  const invalidHidden = hiddenAllows.some(rule => !baseline.allow.includes(rule) || !restrictions.some(other => conflictsWithRestriction(rule, other)))
    || [...added.ask, ...added.deny].some(rule => baseline.allow.includes(rule) && !hiddenAllows.includes(rule));
  const conflictingAllow = added.allow.some(allow => restrictions.some(rule => previouslyCovered(allow, rule)));
  if (new Set(owned).size !== owned.length || overlap || missingOriginal || invalidHidden || conflictingAllow) {
    throw new Error('Contradictory permission authority ownership.');
  }
}

// Restore missing entries in their former positions without sorting manual
// edits. Only hidden allows qualify for restoration, never deleted allows.
function restoreMissing(current: string[], prior: string[], required = prior): string[] {
  const present = new Set(current);
  const wanted = new Set(required);
  const result = [...current];
  const ordered = prior.filter(rule => present.has(rule) || wanted.has(rule));
  for (const [index, rule] of ordered.entries()) {
    if (!present.has(rule)) {
      result.splice(index, 0, rule);
    }
  }
  return result;
}

function recoverUserRules(current: Rules, prior: AuthorityMetadata, original: Rules): Rules {
  const baseline = prior.version === 1 ? original : prior.baseline;
  const managed = prior.version === 1 ? prior.managedPermissions : prior.added;
  const hidden = prior.version === 1 ? [] : prior.hiddenAllows;
  const retained = (key: keyof Rules) => difference(current[key], difference(managed[key], baseline[key]));
  return {
    allow: restoreMissing(retained('allow'), baseline.allow, hidden),
    ask: restoreMissing(retained('ask'), original.ask),
    deny: restoreMissing(retained('deny'), original.deny),
  };
}

const backupSchema = z.discriminatedUnion('existed', [
  z.strictObject({ version: z.literal(1), existed: z.literal(false) }),
  z.strictObject({ version: z.literal(1), existed: z.literal(true), raw: z.string() }),
]);

async function readAuthorityBackup(backupPath: string) {
  const raw = await fs.readFile(backupPath, 'utf-8');
  const result = backupSchema.safeParse(JSON.parse(raw));
  if (!result.success) {
    throw new Error('Invalid permission authority backup.');
  }
  const backup = result.data;
  const original = parseSettings(backup.existed ? backup.raw : null);
  if (marker in original.settings) {
    throw new Error('Permission authority backup contains managed settings.');
  }
  return { backup, original };
}

function userSettings(parsed: ParsedSettings, original = parsed): Settings {
  const settings = { ...parsed.settings };
  delete settings[marker];
  const permissions: Settings = { ...parsed.permissions, ...parsed.rules };
  for (const key of decisions) {
    if (!parsed.rules[key].length && !(key in original.permissions)) {
      delete permissions[key];
    }
  }
  if (Object.keys(permissions).length || 'permissions' in original.settings) {
    settings.permissions = permissions;
  } else {
    delete settings.permissions;
  }
  return settings;
}

interface AuthorityUpdate {
  removed?: Rules;
  sync?: Pick<PermissionAuthorityHostState, 'backupPath' | 'lastSyncedAt'>;
  change?: { path: string; before: string | null; after: string | null };
}

async function replaceSettings(path: string, raw: string | null): Promise<void> {
  if (raw === null) {
    await fs.rm(path, { force: true });
    return;
  }
  await fs.mkdir(dirname(path), { recursive: true });
  await writeTextFileAtomically(path, raw);
}

async function persistAuthorityUpdate(
  state: PermissionAuthorityState,
  homeDir: string,
  change: AuthorityUpdate['change'],
): Promise<void> {
  if (change) {
    await replaceSettings(change.path, change.after);
  }
  try {
    await writePermissionAuthorityState(state, homeDir);
  } catch (error) {
    // Keep the old state retryable without overwriting an intervening edit.
    if (change) {
      const current = await readSettingsFile(change.path);
      if (current === change.after) {
        await replaceSettings(change.path, change.before);
      }
    }
    throw error;
  }
}

async function recoverSession(current: ParsedSettings, prior: AuthorityMetadata, backupPath: string) {
  const { backup, original } = await readAuthorityBackup(backupPath);
  if (prior.version === 2) {
    validateOwnership(prior, original.rules);
  }
  // V1 replaced the whole permissions object, dropping unrelated keys.
  const permissions = prior.version === 1
    ? { ...original.permissions, ...current.permissions }
    : current.permissions;
  const rules = recoverUserRules(current.rules, prior, original.rules);
  return { backup, original, user: { settings: current.settings, permissions, rules } };
}

function settingsOnExit(session: Awaited<ReturnType<typeof recoverSession>>): string | null {
  const user = userSettings(session.user, session.original);
  if (isDeepStrictEqual(user, userSettings(session.original))) {
    return session.backup.existed ? session.backup.raw : null;
  }
  return JSON.stringify(user, null, 2) + '\n';
}

async function prepareClaudeSettings(input: {
  homeDir: string;
  now: Date;
  previousHostState?: PermissionAuthorityHostState;
  active: boolean;
  policies?: AuthorityPolicySnapshot;
}): Promise<AuthorityUpdate> {
  const path = getClaudeHookSettingsPath(input.homeDir);
  const raw = await readSettingsFile(path);
  const current = parseSettings(raw);
  const prior = getAuthorityMetadata(current.settings);
  const previous = input.previousHostState;
  if (input.active !== Boolean(prior) || input.active !== (previous?.backupPath !== undefined)) {
    throw new Error('Inconsistent permission authority state, metadata or backup path.');
  }
  if (previous?.lastSyncedAt && previous.lastSyncedAt !== prior?.syncedAt) {
    throw new Error('Stale permission authority metadata.');
  }

  const session = prior && previous?.backupPath !== undefined
    ? await recoverSession(current, prior, previous.backupPath)
    : null;
  if (!input.policies) {
    return session ? { change: { path, before: raw, after: settingsOnExit(session) } } : {};
  }

  const user = session?.user ?? current;
  const syncedAt = input.now.toISOString();
  const { written, added, hiddenAllows } = composeRules(user.rules, managedRules(input.policies));
  const metadata: AuthorityV2 = {
    version: 2, host: 'claude-code', syncedAt, baseline: user.rules, added, hiddenAllows,
  };
  const backupPath = previous?.backupPath ?? await createAuthorityBackup(input.homeDir, 'claude-code', raw, input.now);
  const after = JSON.stringify({
    ...user.settings,
    permissions: { ...user.permissions, ...written },
    [marker]: metadata,
  }, null, 2) + '\n';
  const removed = session ? {
    allow: difference(current.rules.allow, written.allow),
    ask: difference(current.rules.ask, written.ask),
    deny: difference(current.rules.deny, written.deny),
  } : undefined;
  return { removed, sync: { backupPath, lastSyncedAt: syncedAt }, change: { path, before: raw, after } };
}

async function createAuthorityBackup(
  homeDir: string,
  host: PermissionAuthorityHost,
  raw: string | null,
  now: Date,
): Promise<string> {
  const backupDir = getPermissionAuthorityBackupDir(homeDir);
  await fs.mkdir(backupDir, { recursive: true });

  const filename = `${host}-${now.toISOString().replaceAll(':', '-')}.json`;
  const backupPath = join(backupDir, filename);
  const backup: PermissionAuthorityBackup = raw === null
    ? { version: 1, existed: false }
    : { version: 1, existed: true, raw };

  await writeTextFileAtomically(backupPath, JSON.stringify(backup, null, 2) + '\n');
  return backupPath;
}

async function writeTextFileAtomically(filePath: string, contents: string): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, contents, 'utf-8');
  try {
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

function withAuthorityContext(error: unknown, context: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${context}: ${message}`);
}
