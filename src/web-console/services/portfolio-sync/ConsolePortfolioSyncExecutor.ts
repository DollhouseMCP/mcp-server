import { impreciseMemory, PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES } from '../../stores/IPortfolioElementStore.js';
import { correctStoredMemory } from '../../../elements/memories/memoryValues.js';
import { contentLoadIssue } from '../../../security/contentRejection.js';
import { MEMORY_CONSTANTS } from '../../../elements/memories/constants.js';
import { correctMemorySource, faithfulMemorySource } from '../../../elements/memories/storedMemoryValues.js';
import { projectStoredMemory } from '../../stores/ManagerBackedPortfolioElementStore.js';
import { definitionNameSpelling } from '../../../storage/ElementNameKeys.js';
import { displayName, displayRefusal } from '../../../services/validation/definitionDisplay.js';
import { visitSequentially } from '../../../utils/visitSequentially.js';
import { ElementReadError, elementReadFailure, formatReadFailures } from '../../../elements/base/ElementReadError.js';
import { requireCompleteCollection } from '../../../elements/base/CollectionReport.js';
import * as yaml from 'js-yaml';

import type { SessionContext } from '../../../context/SessionContext.js';
import type { ContextTracker } from '../../../security/encryption/ContextTracker.js';
import { matchFrontmatterFrame, SecureYamlParser } from '../../../security/secureYamlParser.js';
import type { SessionActivationRegistry } from '../../../state/SessionActivationState.js';
import {
  PortfolioElementUnreadableError,
  canonicalizePortfolioElementName,
  CONSOLE_PORTFOLIO_ELEMENT_TYPES,
  type ConsolePortfolioElementDetailRecord,
  type ConsolePortfolioElementType,
  type IPortfolioElementStore,
} from '../../stores/IPortfolioElementStore.js';
import { type IUserIntegrationStore, type UserIntegrationProvider, type UserIntegrationRecord, isIntegrationConnected } from '../../stores/IUserIntegrationStore.js';
import type { ISecretEncryptionService } from '../../security/SecretEncryption.js';
import {
  PORTFOLIO_SYNC_RESULT_SUMMARY_MAX_BYTES,
  PORTFOLIO_SYNC_SUMMARY_REPOSITORY_KEY,
  PORTFOLIO_SYNC_SUMMARY_REPOSITORY_REACHED_KEY,
  type PortfolioSyncJobRecord,
} from '../../stores/IPortfolioSyncJobStore.js';
import { integrationSecretContext } from '../../modules/integrations/IntegrationSecretContext.js';
import {
  isBridgeOnlySessionActivationState,
  restoreSessionDbUserId,
} from '../../platform/ConsoleSessionActivationBridgeState.js';
import type { EntitlementErrorCode } from '../../../billing/EntitlementEnforcer.js';
import { EntitlementDeniedError } from '../../../billing/EntitlementDeniedError.js';
import type {
  IPortfolioSyncJobExecutor,
  PortfolioSyncWorkerOutcome,
} from './ConsolePortfolioSyncWorker.js';

const GITHUB_API_BASE = 'https://api.github.com';
const DEFAULT_PORTFOLIO_REPOSITORY = 'dollhouse-portfolio';
const GITHUB_SECRET_PROVIDER = 'github' as UserIntegrationProvider;

export interface ConsolePortfolioSyncExecutorOptions {
  readonly integrationStore: IUserIntegrationStore;
  readonly portfolioStore: IPortfolioElementStore;
  readonly secretEncryption: ISecretEncryptionService;
  readonly repositoryName?: string;
  readonly contextTracker?: ContextTracker;
  readonly sessionActivationRegistry?: SessionActivationRegistry;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
}

interface GitHubContentFile {
  readonly type?: unknown;
  readonly name?: unknown;
  readonly path?: unknown;
  readonly sha?: unknown;
  readonly content?: unknown;
}

interface RefusedPulls {
  identities: Set<string>;
  paths: Set<string>;
  first?: SyncDefinitionRefusal;
}

interface SyncCounters {
  pulled: number;
  pushed: number;
  updated: number;
  skipped: number;
  conflicts: number;
}

export class ConsolePortfolioSyncExecutor implements IPortfolioSyncJobExecutor {
  private readonly repositoryName: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: ConsolePortfolioSyncExecutorOptions) {
    this.repositoryName = options.repositoryName?.trim() || DEFAULT_PORTFOLIO_REPOSITORY;
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  async execute(job: PortfolioSyncJobRecord): Promise<PortfolioSyncWorkerOutcome> {
    if (this.options.contextTracker && this.options.sessionActivationRegistry) {
      return this.executeWithUserContext(job);
    }
    return this.executeInCurrentContext(job);
  }

  private async executeWithUserContext(job: PortfolioSyncJobRecord): Promise<PortfolioSyncWorkerOutcome> {
    const { contextTracker, sessionActivationRegistry: registry } = this.options;
    if (!contextTracker || !registry) {
      return this.executeInCurrentContext(job);
    }
    const sessionId = `web-console-sync:${job.id}`;
    const existingState = registry.get(sessionId);
    const state = existingState ?? registry.getOrCreate(sessionId);
    const previousDbUserId = state.dbUserId;
    state.dbUserId = job.userId;
    const session: SessionContext = {
      userId: job.userId,
      sessionId,
      tenantId: job.userId,
      transport: 'http',
      createdAt: Date.now(),
    };
    const context = contextTracker.createSessionContext('background-task', session, {
      jobId: job.id,
      provider: GITHUB_SECRET_PROVIDER,
    });
    try {
      return await contextTracker.runAsync(context, () => this.executeInCurrentContext(job));
    } finally {
      restoreSessionDbUserId(state, previousDbUserId);
      if (!existingState && isBridgeOnlySessionActivationState(state)) registry.dispose(sessionId);
    }
  }

  private async executeInCurrentContext(job: PortfolioSyncJobRecord): Promise<PortfolioSyncWorkerOutcome> {
    const integration = await this.options.integrationStore.findByProvider(job.userId, GITHUB_SECRET_PROVIDER);
    if (!isUsableIntegration(integration, job.integrationId)) {
      return failed('portfolio_sync_integration_unavailable', baseSummary(job, { provider_connected: false }));
    }
    const token = this.decryptAccessToken(integration);
    if (!token) {
      return failed('portfolio_sync_credential_unavailable', baseSummary(job, { credential_available: false }));
    }
    const client = new GitHubPortfolioContentsClient({
      token,
      owner: integration.externalAccountLabel ?? await this.resolveOwnerLogin(token),
      repository: this.repositoryName,
      fetchImpl: this.fetchImpl,
    });
    const counters = emptyCounters();
    const refused: RefusedPulls = {identities: new Set(), paths: new Set()};
    try {
      await this.syncDirections(job, client, counters, refused);
    } catch (error) {
      if (error instanceof ElementReadError) return failedRead(job, counters, error);
      if (error instanceof SyncDefinitionRefusal) {
        return failed('portfolio_sync_definition_invalid', {...summary(job, counters), ...error.detail});
      }
      if (error instanceof PortfolioSyncConflictError) {
        return failed('portfolio_sync_conflict', summary(job, counters));
      }
      if (error instanceof EntitlementDeniedError) {
        return failed(mapEntitlementErrorToSyncCode(error.decision.payload.error.code), {
          ...summary(job, counters),
          error: error.decision.payload.error,
        });
      }
      if (error instanceof GitHubPortfolioSyncApiError) {
        return failed(error.operationalErrorCode, summary(job, counters));
      }
      throw error;
    }
    return {
      status: 'succeeded',
      // The repository name is the deployment's setting, not the account's. It
      // is kept, with whether the repository itself answered, so the setup
      // status can say which repository a sync proved, and only when it did.
      resultSummary: {
        ...summary(job, counters),
        [PORTFOLIO_SYNC_SUMMARY_REPOSITORY_KEY]: this.repositoryName,
        [PORTFOLIO_SYNC_SUMMARY_REPOSITORY_REACHED_KEY]: client.reachedRepository,
      },
    };
  }

  private async syncDirections(job: PortfolioSyncJobRecord, client: GitHubPortfolioContentsClient,
    counters: SyncCounters, refused: RefusedPulls): Promise<void> {
    if (job.direction !== 'push') await this.pullFromGitHub(job, client, counters, refused);
    if (job.direction !== 'pull') await this.pushToGitHub(job, client, counters, refused);
    if (refused.first) throw refused.first;
  }

  private async readLocal(userId: string, type: ConsolePortfolioElementType, name: string) {
    try {
      return await this.options.portfolioStore.findByName(userId, type, name);
    } catch (error) {
      if (error instanceof PortfolioElementUnreadableError) throw elementReadFailure(error.cause, name);
      throw error;
    }
  }

  private async pullFromGitHub(
    job: PortfolioSyncJobRecord,
    client: GitHubPortfolioContentsClient,
    counters: SyncCounters, refused: RefusedPulls,
  ): Promise<void> {
    await visitSequentially(CONSOLE_PORTFOLIO_ELEMENT_TYPES.values(), async type => {
      const files = await client.listFiles(type);
      await visitSequentially(files.values(), async file => {
        const parsed = await client.readElementFile(file);
        if (!parsed) return;
        try {
          await this.pullElement(job, type, parsed, counters);
        } catch (error) {
          if (!(error instanceof SyncDefinitionRefusal) || type !== 'memories' || typeof file.path !== 'string') throw error;
          refused.first ??= error;
          refused.paths.add(file.path.toLowerCase());
          refused.identities.add(elementPath(type, parsed.canonicalName));
          if (parsed.displayName) refused.identities.add(elementPath(type, canonicalizePortfolioElementName(parsed.displayName)));
        }
      });
    });
  }

  private async pullElement(job: PortfolioSyncJobRecord, type: ConsolePortfolioElementType, remote: ParsedRemoteElement, counters: SyncCounters) {
    const existing = await this.readLocal(job.userId, type, remote.canonicalName);
    if (existing && sameElementContent(existing, remote, type === 'memories')) {
      counters.skipped += 1;
      return;
    }
    const parsed = checkedRemote(type, remote, existing ? 'update' : 'create');
    if (existing) {
      await this.applyRemoteUpdate(job, type, existing, parsed, counters);
      return;
    }
    await this.options.portfolioStore.create({ writeIntent: 'replication',
      userId: job.userId,
      type,
      name: parsed.name,
      displayName: parsed.displayName,
      metadata: parsed.metadata,
      content: parsed.content,
      tags: parsed.tags,
      now: this.now(),
    }).catch(error => refuseSyncWrite(error, type, parsed.name, 'create'));
    counters.pulled += 1;
  }

  private async applyRemoteUpdate(
    job: PortfolioSyncJobRecord,
    type: ConsolePortfolioElementType,
    existing: ConsolePortfolioElementDetailRecord,
    parsed: ParsedRemoteElement,
    counters: SyncCounters,
  ): Promise<void> {
    if (job.conflictPolicy === 'fail') {
      counters.conflicts += 1;
      throw new PortfolioSyncConflictError();
    }
    if (job.conflictPolicy === 'prefer_local') {
      counters.skipped += 1;
      return;
    }
    await this.options.portfolioStore.update({ writeIntent: 'replication',
      userId: job.userId,
      type,
      canonicalName: existing.canonicalName,
      expectedVersion: existing.version,
      expectedContentHash: existing.contentHash,
      displayName: parsed.displayName,
      metadata: parsed.metadata,
      content: parsed.content,
      tags: parsed.tags,
      now: this.now(),
    }).catch(error => refuseSyncWrite(error, type, parsed.name, 'update'));
    counters.updated += 1;
  }

  private async pushToGitHub(
    job: PortfolioSyncJobRecord,
    client: GitHubPortfolioContentsClient,
    counters: SyncCounters, refused: RefusedPulls,
  ): Promise<void> {
    const summaries = requireCompleteCollection(await this.options.portfolioStore.listByUser(job.userId));
    await visitSequentially(summaries.values(), async local => {
      const detail = await this.readLocal(job.userId, local.type, local.canonicalName);
      if (!detail) return;
      const path = elementPath(detail.type, detail.canonicalName);
      if (refused.identities.has(path) || refused.paths.has(path.toLowerCase())) return;
      const remote = await client.getFile(path);
      const serialized = serializePortfolioElement(detail);
      if (matchesUpload(detail, serialized, remote?.content)) {
        counters.skipped += 1;
        return;
      }
      if (remote && job.conflictPolicy === 'fail') {
        counters.conflicts += 1;
        throw new PortfolioSyncConflictError();
      }
      if (remote && job.conflictPolicy === 'prefer_remote') {
        counters.skipped += 1;
        return;
      }
      await client.putFile(path, serialized, commitMessage(detail), remote?.sha);
      counters.pushed += 1;
    });
  }

  private decryptAccessToken(integration: UserIntegrationRecord): string | null {
    if (!integration.accessTokenCiphertext) return null;
    try {
      return this.options.secretEncryption.decrypt(
        integration.accessTokenCiphertext,
        integrationSecretContext('access_token', integration.userId, GITHUB_SECRET_PROVIDER),
      ).toString('utf8');
    } catch {
      return null;
    }
  }

  private async resolveOwnerLogin(token: string): Promise<string> {
    const client = new GitHubPortfolioContentsClient({
      token,
      owner: '',
      repository: this.repositoryName,
      fetchImpl: this.fetchImpl,
    });
    return client.getAuthenticatedLogin();
  }
}

class GitHubPortfolioContentsClient {
  constructor(private readonly options: {
    readonly token: string;
    readonly owner: string;
    readonly repository: string;
    readonly fetchImpl: typeof fetch;
  }) {}

  async getAuthenticatedLogin(): Promise<string> {
    const response = await this.requestJson('/user');
    if (isRecord(response) && typeof response.login === 'string' && response.login.trim() !== '') {
      return response.login;
    }
    throw new GitHubPortfolioSyncApiError('portfolio_sync_provider_unavailable');
  }

  async listFiles(type: ConsolePortfolioElementType): Promise<readonly GitHubContentFile[]> {
    const response = await this.requestJson(this.contentsPath(type));
    if (response === null) return [];
    return Array.isArray(response)
      ? response.filter(isGitHubContentFile)
      : [];
  }

  async readElementFile(file: GitHubContentFile): Promise<ParsedRemoteElement | null> {
    if (typeof file.path !== 'string' || typeof file.name !== 'string') return null;
    if (!isSupportedElementFilename(file.name)) return null;
    const remote = await this.getFile(file.path);
    if (!remote) return null;
    return parseRemoteElement(file.name, remote.content);
  }

  async getFile(path: string): Promise<{ readonly content: string; readonly sha: string | null } | null> {
    const response = await this.requestJson(this.contentsPath(path));
    if (!isRecord(response) || typeof response.content !== 'string') return null;
    return {
      content: Buffer.from(response.content.replaceAll(/\s/g, ''), 'base64').toString('utf8'),
      sha: typeof response.sha === 'string' ? response.sha : null,
    };
  }

  async putFile(
    path: string,
    content: string,
    message: string,
    sha: string | null | undefined,
  ): Promise<void> {
    const body: Record<string, unknown> = {
      message,
      content: Buffer.from(content, 'utf8').toString('base64'),
    };
    if (sha) body.sha = sha;
    await this.requestJson(this.contentsPath(path), 'PUT', body);
  }

  private contentsPath(path: string): string {
    return `/repos/${encodeURIComponent(this.options.owner)}/${encodeURIComponent(this.options.repository)}/contents/${
      path.split('/').map(segment => encodeURIComponent(segment)).join('/')
    }`;
  }

  /**
   * Whether the repository has answered a request with success. A "not found"
   * does not count: it is what a missing repository answers, too.
   */
  get reachedRepository(): boolean {
    return this.repositoryAnswered;
  }

  private repositoryAnswered = false;

  private async requestJson(
    path: string,
    method = 'GET',
    body?: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    const response = await this.options.fetchImpl(`${GITHUB_API_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.options.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'DollhouseMCP-WebConsole/1.0',
      },
      body: body ? JSON.stringify(body) : undefined,
      // Fail closed on redirects so a 3xx from the GitHub host can never replay
      // the Bearer access token to a redirect target (matches the gateway guard).
      redirect: 'error',
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new GitHubPortfolioSyncApiError(mapGitHubStatusToCode(response.status));
    }
    if (path.startsWith('/repos/')) this.repositoryAnswered = true;
    if (response.status === 204) return null;
    return response.json();
  }
}

class SyncDefinitionRefusal extends Error {
  constructor(readonly detail: Record<string, unknown>) {
    super('Sync stopped before saving the definition');
  }
}

function refuseSyncWrite(error: unknown, type: ConsolePortfolioElementType, name: string, operation: 'create' | 'update'): never {
  const refusal = displayRefusal(error);
  if (!refusal) throw error;
  throw new SyncDefinitionRefusal({...refusal, blocking_element: {type, name: displayName(name), operation}});
}

class PortfolioSyncConflictError extends Error {}

function mapEntitlementErrorToSyncCode(code: EntitlementErrorCode): string {
  switch (code) {
    case 'ENTITLEMENT_LIMIT_EXCEEDED':
      return 'portfolio_sync_entitlement_limit_exceeded';
    case 'MODULE_IN_GRACE_READ_ONLY':
      return 'portfolio_sync_module_in_grace_read_only';
    case 'MODULE_NOT_ENTITLED':
      return 'portfolio_sync_module_not_entitled';
    case 'ENTITLEMENT_UNAVAILABLE':
      return 'portfolio_sync_entitlement_unavailable';
  }
}

class GitHubPortfolioSyncApiError extends Error {
  constructor(readonly operationalErrorCode: string) {
    super(operationalErrorCode);
  }
}

interface ParsedRemoteElement {
  readonly source: string;
  readonly name: string;
  readonly canonicalName: string;
  readonly displayName: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly content: string;
  readonly tags: readonly string[];
}

function isUsableIntegration(
  integration: UserIntegrationRecord | null,
  expectedIntegrationId: string,
): integration is UserIntegrationRecord {
  return isIntegrationConnected(integration) &&
    integration.id === expectedIntegrationId;
}

function parseRemoteElement(fileName: string, content: string): ParsedRemoteElement {
  const checkName = (name: string) => {
    if (definitionNameSpelling(name) === undefined) {
      throw new SyncDefinitionRefusal({field: 'name', message: 'Invalid mixed-script definition name'});
    }
  };
  const parsed = SecureYamlParser.parse(content, {
    validateFields: false,
    checkDecodedName: checkName,
  });
  const metadata = sanitizeMetadata(parsed.data);
  const name = stripElementExtension(fileName);
  if (typeof metadata.name !== 'string' || !metadata.name.trim()) checkName(name);
  return {
    name,
    source: content,
    canonicalName: canonicalizePortfolioElementName(name),
    displayName: typeof metadata.name === 'string' ? metadata.name : null,
    metadata,
    content: parsed.content.trimStart(),
    tags: Array.isArray(metadata.tags) ? metadata.tags.filter((tag): tag is string => typeof tag === 'string') : [],
  };
}

function checkedRemote(type: ConsolePortfolioElementType, remote: ParsedRemoteElement, operation: 'create' | 'update') {
  try {
    if (type !== 'memories') return remote;
    return projectStoredMemory(remote, true);
  } catch (error) {
    return refuseSyncWrite(error, type, remote.name, operation);
  }
}

function comparisonBody(content: string) {
  if (!content.trim()) return {content, changed: false};
  try {
    const data = SecureYamlParser.parseRawYaml(content, {
      contentPolicy: 'structure-only', maxSize: PORTFOLIO_ELEMENT_CONTENT_MAX_BYTES, numericPolicy: 'stored-memory-fidelity',
    });
    if (!Array.isArray(data.entries) && !data.metadata) return {content, changed: false};
    const changed = correctMemorySource(data);
    return {content: yaml.dump(data, {lineWidth: -1, noRefs: true}), changed};
  } catch (error) {
    // Plain text bodies are only comparable literally.
    if (contentLoadIssue(error)?.description === 'metadata must be a YAML mapping') return {content, changed: false};
    throw error;
  }
}

function comparableMemory(existing: ConsolePortfolioElementDetailRecord, parsed: ParsedRemoteElement) {
  const left = comparisonBody(existing.content);
  const right = comparisonBody(parsed.content);
  const compareBody = left.changed || right.changed;
  const local = {...existing, metadata: structuredClone(existing.metadata), content: compareBody ? left.content : existing.content};
  // Use the same corrected, validated metadata and structured content as pull admission.
  const incoming = projectStoredMemory(parsed, true, compareBody);
  correctStoredMemory(local.metadata);
  return {local, incoming, compareBody};
}

function equivalentConsoleMemory(remote: string, local: string | (() => string), compare: () => boolean): boolean {
  try {
    const existing = typeof local === 'string' ? local : local();
    if (remote === existing) return true;
    return faithfulMemorySource(remote, MEMORY_CONSTANTS.MAX_YAML_SIZE) && faithfulMemorySource(existing) && compare();
  } catch {
    return false;
  }
}

function matchesUpload(detail: ConsolePortfolioElementDetailRecord, serialized: string, remote?: string): boolean {
  if (detail.type !== 'memories') return remote === serialized;
  return remote !== undefined && equivalentConsoleMemory(remote, serialized, () =>
    !detail[impreciseMemory] && !!matchFrontmatterFrame(remote) && compareMemoryForPush(detail, serialized, remote));
}

function compareMemoryForPush(detail: ConsolePortfolioElementDetailRecord, serialized: string, remote: string): boolean {
  const {local, incoming, compareBody} = comparableMemory(detail, parseRemoteElement(detail.name, remote));
  if (!compareBody && matchFrontmatterFrame(remote)?.body !== matchFrontmatterFrame(serialized)?.body) return false;
  const projected = serializePortfolioElement({...detail, ...incoming, name: detail.name});
  if (projected !== serializePortfolioElement(local)) return false;
  // Keep literal formatting differences outside the corrected scalar values.
  const lines = matchFrontmatterFrame(projected)!.frontmatter.split('\n');
  const original = matchFrontmatterFrame(remote)!.frontmatter.split('\n');
  return lines.length === original.length && lines.every((line, index) => {
    if (line === original[index]) return true;
    const prefix = /^ *(?:maxEntries|retentionDays|default|privacyLevel|privacy_level|onFull|on_full|storageBackend|storage_backend): /u.exec(line);
    return !!prefix && original[index].startsWith(prefix[0]) && !original[index].includes(' #');
  });
}

function serializePortfolioElement(record: ConsolePortfolioElementDetailRecord): string {
  const metadata = {
    ...record.metadata,
    name: record.displayName ?? record.name,
    tags: record.tags,
  };
  return `---\n${yaml.dump(metadata, { lineWidth: -1, noRefs: true })}---\n\n${record.content}`;
}

function sanitizeMetadata(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return structuredClone(value) as Record<string, unknown>;
}

function sameElementContent(existing: ConsolePortfolioElementDetailRecord, parsed: ParsedRemoteElement, memory: boolean): boolean {
  if (!memory) return sameFields(existing, parsed);
  return equivalentConsoleMemory(parsed.source, () => serializePortfolioElement(existing), () => {
    if (existing[impreciseMemory]) return false;
    const {local, incoming} = comparableMemory(existing, parsed);
    return sameFields(local, incoming);
  });
}

function sameFields(local: ConsolePortfolioElementDetailRecord, incoming: ParsedRemoteElement): boolean {
  return local.content === incoming.content &&
    JSON.stringify(local.metadata) === JSON.stringify(incoming.metadata) &&
    JSON.stringify(local.tags) === JSON.stringify(incoming.tags);
}

function elementPath(type: ConsolePortfolioElementType, canonicalName: string): string {
  return `${type}/${canonicalName}${elementExtension(type)}`;
}

function elementExtension(type: ConsolePortfolioElementType): '.yaml' | '.md' {
  return type === 'memories' ? '.yaml' : '.md';
}

function isSupportedElementFilename(name: string): boolean {
  return /\.(md|ya?ml)$/iu.test(name);
}

function stripElementExtension(name: string): string {
  return name.replace(/\.(md|ya?ml)$/iu, '');
}

function commitMessage(record: ConsolePortfolioElementDetailRecord): string {
  return `Sync ${record.name} (${record.type})`;
}

function emptyCounters(): SyncCounters {
  return { pulled: 0, pushed: 0, updated: 0, skipped: 0, conflicts: 0 };
}

function summary(
  job: PortfolioSyncJobRecord,
  counters: SyncCounters,
): Readonly<Record<string, unknown>> {
  return baseSummary(job, {
    pulled: counters.pulled,
    pushed: counters.pushed,
    updated: counters.updated,
    skipped: counters.skipped,
    conflicts: counters.conflicts,
  });
}

function baseSummary(
  job: PortfolioSyncJobRecord,
  extra: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  return {
    provider: GITHUB_SECRET_PROVIDER,
    direction: job.direction,
    conflict_policy: job.conflictPolicy,
    ...extra,
  };
}

function failedRead(job: PortfolioSyncJobRecord, counters: SyncCounters, error: ElementReadError): PortfolioSyncWorkerOutcome {
  const lines = formatReadFailures(error);
  const failures: string[] = [];
  const progress = summary(job, counters);
  // Reserve space for the overflow count so a large inventory cannot invalidate the job.
  const result = {...progress, failures, omitted_failures: lines.length};
  const compact = JSON.stringify(result);
  let bytes = Buffer.byteLength(compact);
  // PostgreSQL checks jsonb::text characters. This flat object adds a space
  // after every colon and comma, and the failures array uses ", " between lines.
  let characters = Array.from(compact).length + 2 * Object.keys(result).length - 1;
  for (const line of lines) {
    const encoded = JSON.stringify(line);
    bytes += Buffer.byteLength(encoded) + (failures.length ? 1 : 0);
    characters += Array.from(encoded).length + (failures.length ? 2 : 0);
    if (Math.max(bytes, characters) > PORTFOLIO_SYNC_RESULT_SUMMARY_MAX_BYTES) break;
    failures.push(line);
  }
  return failed('portfolio_sync_worker_failed', {...progress, failures, omitted_failures: lines.length - failures.length});
}

function failed(
  operationalErrorCode: string,
  resultSummary: Readonly<Record<string, unknown>>,
): PortfolioSyncWorkerOutcome {
  return {
    status: 'failed',
    operationalErrorCode,
    resultSummary,
  };
}

function mapGitHubStatusToCode(status: number): string {
  if (status === 401 || status === 403) return 'portfolio_sync_provider_auth_failed';
  if (status === 409 || status === 422) return 'portfolio_sync_provider_conflict';
  if (status === 429 || status >= 500) return 'portfolio_sync_provider_unavailable';
  return 'portfolio_sync_provider_failed';
}

function isGitHubContentFile(value: unknown): value is GitHubContentFile {
  return isRecord(value) && value.type === 'file';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
