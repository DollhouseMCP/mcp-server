/**
 * ConfigManager - Centralized configuration management for DollhouseMCP
 *
 * Phase 4.5 storage completion: ConfigManager is now a thin façade over
 * `IOperatorConfigStore` (per-host settings) + `IUserConfigStore` (per-user
 * settings, RLS-isolated). The underlying stores are backend-selectable
 * (filesystem / postgres / in-memory) per `DOLLHOUSE_STORAGE_BACKEND`.
 *
 * Hybrid caching: `initialize()` async-loads both stores and merges into
 * the existing `DollhouseConfig` shape, cached per-user in a `Map`. Sync
 * reads (`getConfig`, `getSetting`) hit the cache. Writes route through
 * the appropriate store, then refresh the cache.
 *
 * **userId resolution:** every read/write resolves the effective userId
 * from `ContextTracker.getSessionContext()`. When no session is active
 * (stdio mode, boot context), falls back to `defaultUserId` — passed in
 * at construction. In DB mode this should be the bootstrapped OS-user
 * UUID (from `src/database/bootstrap.ts`). Filesystem boot and standalone
 * callers use the stdio identity so upgrades reach the local owner.
 *
 * **Public API preserved:** all 9 existing public methods keep their
 * signatures so the 100+ existing call sites don't need updates. The
 * single-user-config-file YAML semantics are gone; export/import still
 * use YAML serialization for portability.
 *
 * Features:
 * - Two-store backend (operator + user) selectable filesystem/postgres
 * - Default values with user overrides
 * - Migration from environment variables
 * - Validation and type safety
 * - Atomic updates (one write per affected store)
 * - Privacy-first defaults
 * - OAuth client ID storage for MCP client integration
 */

import { readFileSync } from 'node:fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { logger } from '../utils/logger.js';
import { SecureYamlParser } from '../security/secureYamlParser.js';
import {
  validatePropertyPath,
  safeSetPath,
  safeSetProperty
} from '../utils/securityUtils.js';
import { env } from './env.js';
import { createStdioSession } from '../context/StdioSession.js';
import { hasExplicitWebPortfolio } from './standaloneWebPaths.js';
import { resolveDataDirectory } from '../paths/resolveDataDirectory.js';
import { FilesystemUserConfigStore } from '../storage/userConfig/FilesystemUserConfigStore.js';
import { loadLegacyConfig, splitLegacyConfig } from '../storage/migration/configToDatabase.js';
import { CONFIG_SCHEMA, isKnownConfigPath, validateConfigPath } from './configSchema.js';
import {
  deleteOwnConfigLeaf,
  parseSafeConfigPath,
  readOwnConfigValue,
} from './safeConfigDeletion.js';
import { IFileOperationsService } from '../services/FileOperationsService.js';
import type { IOperatorConfigStore, OperatorConfig } from '../storage/operatorConfig/IOperatorConfigStore.js';
import type { IUserConfigStore, UserConfig as UserConfigPayload } from '../storage/userConfig/IUserConfigStore.js';
import type { ContextTracker } from '../security/encryption/ContextTracker.js';

/**
 * Stable sentinel UUID for "no session active, default user." Used when
 * `ContextTracker.getSessionContext()` returns null and no caller-supplied
 * `defaultUserId` is available. In DB mode this UUID won't satisfy the
 * `user_settings.user_id → users.id` FK on writes — by design, since
 * boot/system contexts shouldn't be writing per-user state.
 */
export const DEFAULT_SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Helper for `mergeStorePayloads`: shallow-merge a stored jsonb section
 * onto a defaults section, preserving nested defaults for keys the store
 * payload doesn't override. The store payload is `Record<string, unknown>`
 * (jsonb has no fixed shape); the defaults are typed.
 *
 * Two-level merge so common shapes like `{ individual: {...}, bulk: {...} }`
 * preserve nested defaults. Beyond two levels, the store value wins
 * verbatim — operators wanting deeper merges should write the full
 * sub-section.
 */
function deepMergeSection<T extends object>(
  defaults: T,
  stored: Record<string, unknown>,
): T {
  // Internal Record<string, unknown> view so we can spread + index the
  // generic T without forcing every caller to repeat the `as unknown as
  // Record<string, unknown>` widening + `as unknown as T` re-narrowing
  // dance. The runtime shape is unchanged.
  const defaultsAsRecord = defaults as Record<string, unknown>;
  const out: Record<string, unknown> = { ...defaultsAsRecord };
  for (const [key, value] of Object.entries(stored)) {
    const defaultValue = defaultsAsRecord[key];
    if (
      value !== null
      && typeof value === 'object'
      && !Array.isArray(value)
      && defaultValue !== null
      && typeof defaultValue === 'object'
      && !Array.isArray(defaultValue)
    ) {
      out[key] = { ...defaultValue, ...value };
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

export interface UserConfig {
  username: string | null;
  email: string | null;
  display_name: string | null;
}

export interface GitHubPortfolioConfig {
  repository_url: string | null;
  repository_name: string;
  default_branch: string;
  auto_create: boolean;
}

export interface GitHubAuthConfig {
  use_oauth: boolean;
  token_source: 'environment' | 'oauth' | 'config';
  client_id?: string; // OAuth client ID for GitHub App
}

export interface GitHubConfig {
  portfolio: GitHubPortfolioConfig;
  auth: GitHubAuthConfig;
}

export interface SyncIndividualConfig {
  require_confirmation: boolean;
  show_diff_before_sync: boolean;
  track_versions: boolean;
  keep_history: number;
}

export interface SyncBulkConfig {
  upload_enabled: boolean;
  download_enabled: boolean;
  require_preview: boolean;
  respect_local_only: boolean;
}

export interface SyncPrivacyConfig {
  scan_for_secrets: boolean;
  scan_for_pii: boolean;
  warn_on_sensitive: boolean;
  excluded_patterns: string[];
}

export interface SyncConfig {
  enabled: boolean;
  individual: SyncIndividualConfig;
  bulk: SyncBulkConfig;
  privacy: SyncPrivacyConfig;
}

export interface CollectionConfig {
  auto_submit: boolean;
  require_review: boolean;
  add_attribution: boolean;
}

export interface AutoLoadConfig {
  enabled: boolean;
  maxTokenBudget: number;
  maxSingleMemoryTokens?: number;
  suppressLargeMemoryWarnings?: boolean;
  memories: string[];
}

/**
 * Retention Policy Configuration (Issue #51)
 *
 * Controls automatic deletion of expired memory entries.
 * IMPORTANT: Disabled by default - nothing is auto-deleted without explicit consent.
 *
 * Use cases:
 * - Legal/compliance: Law firms, accountants (7-year retention)
 * - Privacy-focused: Signal-like auto-expiring messages
 * - Storage management: Cleanup of old logs
 * - GDPR: Right-to-be-forgotten implementations
 */
export interface RetentionPolicyConfig {
  /**
   * Master switch for retention enforcement.
   * If false, no automatic retention enforcement happens anywhere.
   * Default: false (nothing auto-deleted)
   */
  enabled: boolean;

  /**
   * When retention enforcement happens:
   * - 'disabled': Never enforce automatically (only via explicit command)
   * - 'manual': Only when user explicitly requests enforcement
   * - 'on_load': Enforce when memory is loaded (CURRENT BEHAVIOR - not recommended)
   * - 'scheduled': Run on a schedule (future implementation)
   */
  enforcement_mode: 'disabled' | 'manual' | 'on_load' | 'scheduled';

  /**
   * Safety controls to prevent accidental data loss
   */
  safety: {
    /** Require explicit confirmation before any deletion */
    require_confirmation: boolean;
    /** Always preview what would be deleted before doing it */
    dry_run_first: boolean;
    /** Show warning when entries are approaching expiration */
    warn_on_expiring: boolean;
    /** Days before expiration to start warning */
    warning_threshold_days: number;
  };

  /**
   * Audit and logging
   */
  audit: {
    /** Log all retention deletions for audit trail */
    log_deletions: boolean;
    /** Keep deleted entries in a backup before permanent removal */
    backup_before_delete: boolean;
    /** Days to keep backups of deleted entries */
    backup_retention_days: number;
  };

  /**
   * Default TTL settings when creating new memories
   * Note: These are defaults only - individual memories can override
   */
  defaults: {
    /** Default TTL in days for new memory entries */
    ttl_days: number;
    /** Maximum entries before capacity enforcement */
    max_entries: number;
  };
}

export interface CapabilityIndexResourcesConfig {
  advertise_resources: boolean;
  variants: {
    summary: boolean;
    full: boolean;
    stats: boolean;
  };
}

export interface EnhancedIndexConfig {
  enabled: boolean;
  limits: {
    maxTriggersPerElement: number;
    maxTriggerLength: number;
    maxKeywordsToCheck: number;
  };
  telemetry: {
    enabled: boolean;
    sampleRate: number;
    metricsInterval: number;
  };
  verbPatterns?: {
    customPrefixes?: string[];
    customSuffixes?: string[];
    excludedNouns?: string[];
  };
  backgroundAnalysis?: {
    enabled: boolean;
    scanInterval: number;
    maxConcurrentScans: number;
  };
  resources?: CapabilityIndexResourcesConfig;
}

export interface ElementsConfig {
  auto_activate: {
    personas?: string[];
    skills?: string[];
    templates?: string[];
    agents?: string[];
    memories?: string[];
    ensembles?: string[];
  };
  default_element_dir: string;
  enhanced_index?: EnhancedIndexConfig;
}

export interface DisplayConfig {
  persona_indicators: {
    enabled: boolean;
    style: 'full' | 'minimal' | 'compact' | 'custom';
    include_emoji: boolean;
  };
  verbose_logging: boolean;
  show_progress: boolean;
}

export interface WizardConfig {
  completed: boolean;      // Wizard was successfully completed
  dismissed: boolean;      // User chose "Don't show again"
  completedAt?: string;    // ISO timestamp when completed
  version?: string;        // Wizard version for future updates (deprecated - use lastSeenVersion)
  lastSeenVersion?: string; // Last version where user saw the wizard
  skippedSections?: string[]; // Track which sections were skipped
}

export type LicenseTier = 'agpl' | 'free-commercial' | 'paid-commercial';

export interface LicenseConfig {
  tier: LicenseTier;
  email?: string;            // Required for commercial tiers
  attestedAt?: string;       // ISO timestamp of attestation
  telemetryRequired?: boolean; // true for commercial tiers (license condition)
  revenueScale?: string;     // Paid commercial: "$1M–$5M", "$5M–$25M", etc.
  companyName?: string;      // Paid commercial: required
  useCase?: string;          // Paid commercial: required
}

/** Branded type for validated port numbers (1024–65535). */
export type PortNumber = number & { readonly __brand: 'PortNumber' };

/** Validate and brand a port number. Returns undefined if invalid. */
export function validatePort(value: unknown): PortNumber | undefined {
  const num = typeof value === 'string' ? Number(value) : value;
  if (typeof num !== 'number' || !Number.isFinite(num)) return undefined;
  const port = Math.floor(num);
  if (port < 1024 || port > 65535) return undefined;
  return port as PortNumber;
}

export interface ConsoleConfig {
  /**
   * Web console port (1024–65535). Resolution hierarchy:
   *   1. --port CLI flag (standalone --web mode only)
   *   2. This config value (~/.dollhouse/config.yml → console.port)
   *   3. DOLLHOUSE_WEB_CONSOLE_PORT env var
   *   4. Default: 41715
   */
  port: number;
}

export interface SourcePriorityConfigData {
  order: string[];  // Array of 'local' | 'github' | 'collection'
  stop_on_first: boolean;
  check_all_for_updates: boolean;
  fallback_on_error: boolean;
}

export interface DollhouseConfig {
  version: string;
  user: UserConfig;
  github: GitHubConfig;
  sync: SyncConfig;
  collection: CollectionConfig;
  elements: ElementsConfig;
  display: DisplayConfig;
  wizard: WizardConfig;
  autoLoad: AutoLoadConfig;
  retentionPolicy: RetentionPolicyConfig;
  license: LicenseConfig;
  console: ConsoleConfig;
  source_priority?: SourcePriorityConfigData;
}

export interface ConfigUpdateResult {
  success: boolean;
  message: string;
  previousValue?: any;
  newValue?: any;
}

export interface ConfigActionResult {
  success: boolean;
  message: string;
  data?: any;
}

// Type-coercion helpers for legacy on-disk configs where booleans and nulls
// may have been written as strings. Module-scoped so the per-section fixers
// can reuse them without each method declaring its own copy.
function fixNull(value: any): any {
  if (value === 'null' || value === 'NULL') return null;
  return value;
}

function fixBoolean(value: any): any {
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return value;
}

type ConfigScope = 'user' | 'operator' | 'both';

interface ConfigSnapshot {
  merged: DollhouseConfig;
  operatorUpdatedAt: number;
  userUpdatedAt: number;
  legacyOwner?: string;
}

function configDirectory(osModule: typeof os): string {
  return process.env.TEST_CONFIG_DIR ?? resolveDataDirectory('config', {
    legacyRoot: path.join(process.env.DOLLHOUSE_HOME_DIR || osModule.homedir(), '.dollhouse'),
  });
}

// Match the store factories' state layout. TEST_CONFIG_DIR isolates both
// stores and the legacy YAML file in standalone tests.
function configStoreRoot(domain: 'operator' | 'user', osModule: typeof os): string {
  return process.env.TEST_CONFIG_DIR ?? path.join(resolveDataDirectory('state', {
    homeDir: process.env.DOLLHOUSE_HOME_DIR || osModule.homedir(),
  }), domain);
}

export class ConfigManager {
  private readonly fileOperations: IFileOperationsService;
  private readonly os: typeof os;
  private readonly operatorStore: IOperatorConfigStore;
  private readonly userStore: IUserConfigStore;
  private readonly contextTracker: ContextTracker | null;
  private readonly defaultUserId: string;

  /**
   * Per-user merged DollhouseConfig cache. Populated by `initialize()`
   * (and lazily by writes). Keyed by effective userId. Holding the merged
   * shape (rather than separate operator+user objects) keeps `getConfig`
   * and `getSetting` zero-allocation for the hot path.
   */
  private readonly mergedCache = new Map<string, ConfigSnapshot>();

  /**
   * Extract console.port from raw YAML config content without full
   * ConfigManager initialization. Uses FAILSAFE_SCHEMA for security
   * (no code execution). Returns undefined if not found or invalid.
   *
   * Used by the legacy YAML-config startup path — kept for filesystem
   * deployments that still have a `~/.dollhouse/config.yml` to read
   * the port from before stores are constructed.
   */
  static readPortFromYaml(yamlContent: string): number | undefined {
    try {
      const parsed = yaml.load(yamlContent, { schema: yaml.FAILSAFE_SCHEMA }) as Record<string, any> | null;
      const raw = parsed?.console?.port;
      if (raw === undefined || raw === null) return undefined;
      const port = Number(raw);
      return Number.isFinite(port) ? port : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The MCP constructor needs this capability before DI is available.
   * An existing operator file is authoritative, including false or corrupt data.
   */
  static peekResourcesAdvertiseFlag(): boolean {
    try {
      const file = path.join(configStoreRoot('operator', os), 'operator-config.json');
      const stored = JSON.parse(readFileSync(file, 'utf8'));
      return stored?.enhancedIndexConfig?.resources?.advertise_resources === true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }

    try {
      const content = readFileSync(path.join(configDirectory(os), 'config.yml'), 'utf8');
      const legacy = SecureYamlParser.parseRawYaml(content, {
        schema: 'failsafe', contentPolicy: 'structure-only',
      });
      const { operatorPayload } = splitLegacyConfig(legacy);
      const resources = operatorPayload.enhancedIndexConfig.resources as Record<string, unknown> | undefined;
      const flag = resources?.advertise_resources;
      return flag === true || flag === 'true';
    } catch {
      return false;
    }
  }

  /**
   * Construct a ConfigManager backed by env-default stores (filesystem or
   * postgres per `DOLLHOUSE_STORAGE_BACKEND`). Used by legacy non-DI
   * callers that need ConfigManager outside the Container bootstrap flow.
   *
   * Production code should resolve `ConfigManager` from the DI container
   * (where ContextTracker + defaultUserId are wired correctly). This
   * static is a pragmatic alternative for one-shot scripts and pre-DI
   * helpers.
   */
  static async createStandalone(
    fileOperations: IFileOperationsService,
    osModule: typeof os,
  ): Promise<ConfigManager> {
    const { createOperatorConfigStore } = await import('../storage/operatorConfig/createOperatorConfigStore.js');
    const { createUserConfigStore } = await import('../storage/userConfig/createUserConfigStore.js');
    const [operatorStore, userStore] = await Promise.all([
      createOperatorConfigStore({ rootDir: configStoreRoot('operator', osModule) }),
      createUserConfigStore({ rootDir: configStoreRoot('user', osModule), fileOperations }),
    ]);
    return new ConfigManager(fileOperations, osModule, operatorStore, userStore, null);
  }

  constructor(
    fileOperations: IFileOperationsService,
    osModule: typeof os,
    operatorStore: IOperatorConfigStore,
    userStore: IUserConfigStore,
    contextTracker: ContextTracker | null,
    defaultUserId: string = userStore instanceof FilesystemUserConfigStore
      ? createStdioSession().userId
      : DEFAULT_SYSTEM_USER_ID,
  ) {
    this.fileOperations = fileOperations;
    this.os = osModule;
    this.operatorStore = operatorStore;
    this.userStore = userStore;
    this.contextTracker = contextTracker;
    this.defaultUserId = defaultUserId;
  }

  /**
   * Resolve the effective userId for the current async context. Returns
   * the `SessionContext.userId` when a session is active, otherwise the
   * configured `defaultUserId` (typically the bootstrapped OS-user UUID
   * in DB mode, or the sentinel in filesystem mode).
   */
  private resolveUserId(): string {
    if (this.contextTracker) {
      const session = this.contextTracker.getSessionContext();
      if (session?.userId) return session.userId;
    }
    return this.defaultUserId;
  }

  /**
   * Synchronous reads see only a loaded snapshot, never a pending edit.
   */
  private get config(): DollhouseConfig | null {
    return this.mergedCache.get(this.resolveUserId())?.merged ?? null;
  }

  private set config(merged: DollhouseConfig) {
    this.mergedCache.set(this.resolveUserId(), { merged, operatorUpdatedAt: 0, userUpdatedAt: 0 });
  }

  /**
   * Get default configuration
   */
  private getDefaultConfig(): DollhouseConfig {
    return {
      version: '1.0.0',
      user: {
        username: null,
        email: null,
        display_name: null
      },
      github: {
        portfolio: {
          repository_url: null,
          repository_name: env.GITHUB_REPOSITORY || 'dollhouse-portfolio',
          default_branch: 'main',
          auto_create: true
        },
        auth: {
          use_oauth: true,
          token_source: 'environment'
        }
      },
      sync: {
        enabled: false, // Privacy first - off by default
        individual: {
          require_confirmation: true,
          show_diff_before_sync: true,
          track_versions: true,
          keep_history: 10
        },
        bulk: {
          upload_enabled: false, // Requires explicit enablement
          download_enabled: false,
          require_preview: true,
          respect_local_only: true
        },
        privacy: {
          scan_for_secrets: true,
          scan_for_pii: true,
          warn_on_sensitive: true,
          excluded_patterns: [
            '*.secret',
            '*-private.*',
            'credentials/**',
            'personal/**'
          ]
        }
      },
      collection: {
        auto_submit: false, // Never auto-submit
        require_review: true,
        add_attribution: true
      },
      autoLoad: {
        enabled: true, // Auto-load baseline memories by default
        maxTokenBudget: 5000,
        maxSingleMemoryTokens: undefined,
        suppressLargeMemoryWarnings: false,
        memories: [] // Configured via memory files with autoLoad flag
      },
      elements: {
        auto_activate: {},
        default_element_dir: hasExplicitWebPortfolio()
          ? resolveDataDirectory('portfolio-root')
          : path.join(this.os.homedir(), '.dollhouse', 'portfolio'),
        enhanced_index: {
          enabled: true,
          limits: {
            maxTriggersPerElement: 50,
            maxTriggerLength: 50,
            maxKeywordsToCheck: 100
          },
          telemetry: {
            enabled: false,  // Opt-in only
            sampleRate: 0.1,
            metricsInterval: 60000
          },
          resources: {
            advertise_resources: false, // Default: safe, disabled
            variants: {
              summary: false,  // ~1,254 tokens - Opt-in required
              full: false,     // ~48,306 tokens - Opt-in required
              stats: true      // ~50 tokens - Safe by default
            }
          }
        }
      },
      display: {
        persona_indicators: {
          enabled: true,
          style: 'minimal',
          include_emoji: true
        },
        verbose_logging: false,
        show_progress: true
      },
      wizard: {
        completed: false,
        dismissed: false
      },
      license: {
        tier: 'agpl'
      },
      console: {
        port: 41715
      },
      /**
       * Retention Policy Configuration (Issue #51)
       * IMPORTANT: Disabled by default - nothing is auto-deleted without explicit consent.
       * Users must explicitly enable retention enforcement if they want automatic cleanup.
       */
      retentionPolicy: {
        enabled: false,                    // DISABLED by default - no auto-deletion
        enforcement_mode: 'disabled',       // Only manual enforcement allowed
        safety: {
          require_confirmation: true,       // Always require confirmation
          dry_run_first: true,              // Always preview before deleting
          warn_on_expiring: true,           // Warn when entries approaching expiration
          warning_threshold_days: 7         // Warn 7 days before expiration
        },
        audit: {
          log_deletions: true,              // Log all deletions
          backup_before_delete: true,       // Backup deleted entries
          backup_retention_days: 30         // Keep backups for 30 days
        },
        defaults: {
          ttl_days: 30,                     // Default 30-day TTL (if enabled)
          max_entries: 1000                 // Default max entries per memory
        }
      }
    };
  }

  /**
   * Initialize configuration
   */
  public async initialize(): Promise<void> {
    const userId = this.resolveUserId();
    try {
      const snapshot = await this.loadSnapshot(userId);
      const session = this.contextTracker?.getSessionContext();
      // Only bootstrap the owner's settings. An HTTP caller must never
      // inherit legacy credentials or trigger a first-run operator save.
      const owner = !session || (session.transport === 'stdio' && session.roles?.includes('admin'));
      const canMigrate = snapshot.operatorUpdatedAt === 0 || snapshot.legacyOwner === userId;
      if (owner && canMigrate && snapshot.userUpdatedAt === 0) {
        await this.initializeFreshConfig(userId, snapshot);
      } else {
        this.mergedCache.set(userId, snapshot);
      }

      logger.debug('Configuration loaded successfully', {
        userId,
        username: this.config?.user.username,
        syncEnabled: this.config?.sync.enabled,
      });
    } catch (error) {
      logger.error('Failed to initialize configuration', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      // Use defaults in memory so consumers don't crash on null config
      this.config = this.getDefaultConfig();
    }
  }

  /**
   * Load + cache the merged config for a specific userId. Used by HTTP
   * handlers to preload a session's config before performing reads in
   * sync downstream code paths. Idempotent — safe to call repeatedly.
   */
  public async ensureUserConfigLoaded(userId: string): Promise<void> {
    if (!this.mergedCache.has(userId)) {
      this.mergedCache.set(userId, await this.loadSnapshot(userId));
    }
  }

  private async loadSnapshot(userId: string): Promise<ConfigSnapshot> {
    const [operator, user] = await Promise.all([
      this.operatorStore.load(),
      this.userStore.load(userId),
    ]);
    const legacyOwner = operator.defaultsConfig.legacyConfigOwner;
    return {
      merged: this.mergeStorePayloads(operator, user),
      legacyOwner: typeof legacyOwner === 'string' ? legacyOwner : undefined,
      operatorUpdatedAt: operator.updatedAt,
      userUpdatedAt: user.updatedAt,
    };
  }

  private async initializeFreshConfig(userId: string, snapshot: ConfigSnapshot): Promise<void> {
    let merged = snapshot.merged;
    let imported = false;
    if (this.userStore instanceof FilesystemUserConfigStore) {
      try {
        const legacy = await loadLegacyConfig(path.join(configDirectory(this.os), 'config.yml'));
        const { operatorPayload, userPayload } = splitLegacyConfig(legacy);
        merged = this.mergeStorePayloads(operatorPayload, userPayload);
        imported = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const migrated = this.migrateFromEnvironment(merged);
    if (imported && snapshot.operatorUpdatedAt === 0) {
      // Bind recovery to the original owner in the same atomic operator write.
      // A different DOLLHOUSE_USER must never inherit legacy GitHub settings.
      await this.persistScope(userId, merged, 'both', { ...snapshot, legacyOwner: userId });
    } else if (imported || migrated) {
      // Retry only the missing user file, preserving any later admin edits.
      await this.persistScope(userId, merged, 'user', snapshot);
    } else {
      this.mergedCache.set(userId, snapshot);
    }
  }

  /**
   * Merge OperatorConfig + UserConfig payloads into the unified
   * `DollhouseConfig` shape consumers expect. Section assignments mirror
   * the per-user / per-host classification documented in the Phase 4.5
   * plan: per-user → user payload sections; per-host → operator payload
   * sections. Defaults fill gaps for any missing keys.
   */
  private mergeStorePayloads(
    operator: Omit<OperatorConfig, 'updatedAt'>,
    user: Omit<UserConfigPayload, 'updatedAt'>,
  ): DollhouseConfig {
    const defaults = this.getDefaultConfig();
    const userIdentity = user.userIdentityConfig as Partial<UserConfig>;
    const merged: DollhouseConfig = {
      version: (operator.defaultsConfig.version as string)
        ?? defaults.version,
      user: {
        username: userIdentity.username ?? defaults.user.username,
        email: userIdentity.email ?? defaults.user.email,
        display_name: userIdentity.display_name ?? defaults.user.display_name,
      },
      github: deepMergeSection(defaults.github, user.githubConfig),
      sync: deepMergeSection(defaults.sync, user.syncConfig),
      collection: { ...defaults.collection, ...user.collectionConfig },
      autoLoad: { ...defaults.autoLoad, ...user.autoloadConfig },
      elements: {
        auto_activate: { ...defaults.elements.auto_activate, ...user.autoActivateConfig },
        default_element_dir: (operator.defaultsConfig.default_element_dir as string)
          ?? defaults.elements.default_element_dir,
        enhanced_index: deepMergeSection(
          defaults.elements.enhanced_index ?? ({} as EnhancedIndexConfig),
          operator.enhancedIndexConfig,
        ),
      },
      display: deepMergeSection(defaults.display, user.displayConfig),
      wizard: { ...defaults.wizard, ...user.wizardConfig },
      retentionPolicy: deepMergeSection(defaults.retentionPolicy, user.retentionConfig),
      license: { ...defaults.license, ...operator.licenseConfig },
      console: { ...defaults.console, ...operator.consoleConfig },
      source_priority: Object.keys(user.sourcePriorityConfig).length > 0
        ? user.sourcePriorityConfig as unknown as SourcePriorityConfigData
        : undefined,
    };
    this.fixConfigTypes(merged);
    return merged;
  }

  /**
   * Inverse of `mergeStorePayloads`: split a merged DollhouseConfig back
   * into operator + user payloads for store writes. Used by `updateSetting`,
   * `resetConfig`, `importConfig`, `setGitHubClientId`, etc. — anywhere
   * the in-memory config changes and needs to be persisted.
   */
  private splitForStores(merged: DollhouseConfig): {
    operator: Omit<OperatorConfig, 'updatedAt'>;
    user: Omit<UserConfigPayload, 'updatedAt'>;
  } {
    return {
      operator: {
        enhancedIndexConfig: merged.elements.enhanced_index as unknown as Record<string, unknown>,
        consoleConfig: merged.console as unknown as Record<string, unknown>,
        licenseConfig: merged.license as unknown as Record<string, unknown>,
        defaultsConfig: {
          version: merged.version,
          default_element_dir: merged.elements.default_element_dir,
        },
        configVersion: 1,
      },
      user: {
        githubConfig: merged.github as unknown as Record<string, unknown>,
        syncConfig: merged.sync as unknown as Record<string, unknown>,
        autoloadConfig: merged.autoLoad as unknown as Record<string, unknown>,
        retentionConfig: merged.retentionPolicy as unknown as Record<string, unknown>,
        wizardConfig: merged.wizard as unknown as Record<string, unknown>,
        displayConfig: merged.display as unknown as Record<string, unknown>,
        collectionConfig: merged.collection as unknown as Record<string, unknown>,
        autoActivateConfig: merged.elements.auto_activate as unknown as Record<string, unknown>,
        sourcePriorityConfig: (merged.source_priority ?? {}) as unknown as Record<string, unknown>,
        userIdentityConfig: merged.user as unknown as Record<string, unknown>,
        configVersion: 1,
      },
    };
  }

  /**
   * Use the version that was read with the edit. Store-generated versions
   * must be reloaded with their data, never paired with an older snapshot.
   */
  private async persistScope(
    userId: string,
    merged: DollhouseConfig,
    scope: ConfigScope,
    snapshot = this.mergedCache.get(userId),
  ): Promise<void> {
    if (!snapshot) throw new Error('Configuration not initialized');
    const split = this.splitForStores(merged);
    if (scope !== 'user') {
      if (snapshot.legacyOwner) split.operator.defaultsConfig.legacyConfigOwner = snapshot.legacyOwner;
      await this.operatorStore.save(split.operator, { expectedUpdatedAt: snapshot.operatorUpdatedAt });
    }
    if (scope !== 'operator') {
      await this.userStore.save(userId, split.user, { expectedUpdatedAt: snapshot.userUpdatedAt });
    }
    this.mergedCache.set(userId, await this.loadSnapshot(userId));
  }

  private static scopeForPath(key: string): ConfigScope {
    if (key === 'elements') return 'both';
    return ConfigManager.isPerHostPath(key) ? 'operator' : 'user';
  }

  // Standalone callers are trusted. A wired tracker with no active
  // session fails closed, just like a session without the admin role.
  private operatorDenial(scope: ConfigScope, key: string): ConfigActionResult | undefined {
    if (scope === 'user' || !this.contextTracker) return;
    const roles = this.contextTracker.getSessionContext()?.roles ?? [];
    if (roles.includes('admin')) return;
    logger.warn('[ConfigManager] Rejected non-admin operator-config write', {
      path: key, callerUserId: this.resolveUserId(),
    });
    return {
      success: false,
      message: `Configuration path '${key}' is server-wide and requires the 'admin' role. ` +
        'Per-host settings can only be changed by an admin operator.',
    };
  }

  /**
   * Classify a setting path as per-host (operator_settings) vs per-user
   * (user_settings). Single source of truth — used by `updateSetting`'s
   * admin gate; must mirror the section split in `splitForStores` /
   * `mergeStorePayloads`.
   *
   * Per-host paths (require 'admin' role to mutate):
   *   - `version`
   *   - `console.*`
   *   - `license.*`
   *   - `elements.enhanced_index.*`
   *   - `elements.default_element_dir`
   *
   * Everything else under top-level sections (`user.*`, `github.*`,
   * `sync.*`, `autoLoad.*`, `retentionPolicy.*`, `wizard.*`, `display.*`,
   * `collection.*`, `elements.auto_activate.*`, `source_priority.*`) is
   * per-user and RLS-scoped — those don't require admin.
   */
  public static isPerHostPath(path: string): boolean {
    if (path === 'version' || path.startsWith('version.')) return true;
    if (path === 'console' || path.startsWith('console.')) return true;
    if (path === 'license' || path.startsWith('license.')) return true;
    if (path === 'elements.default_element_dir' || path.startsWith('elements.default_element_dir.')) return true;
    if (path === 'elements.enhanced_index' || path.startsWith('elements.enhanced_index.')) {
      return true;
    }
    return false;
  }

  /**
   * Get GitHub OAuth client ID
   * Environment variable takes precedence over config file
   */
  public getGitHubClientId(): string | null {
    // NOTE: DOLLHOUSE_GITHUB_CLIENT_ID is not in centralized env config
    // as it's an optional feature flag, so we still use process.env here
    const envClientId = process.env.DOLLHOUSE_GITHUB_CLIENT_ID;
    if (envClientId) {
      return envClientId;
    }

    // Fall back to config file
    return this.config?.github?.auth?.client_id || null;
  }

  /**
   * Set GitHub OAuth client ID in config file
   */
  public async setGitHubClientId(clientId: string): Promise<void> {
    if (!ConfigManager.validateClientId(clientId)) {
      throw new Error(
        `Invalid GitHub client ID format. Expected format: Ov23li followed by at least 14 alphanumeric characters (e.g., Ov23liABCDEFGHIJKLMN)`
      );
    }

    const userId = this.resolveUserId();
    await this.ensureUserConfigLoaded(userId);
    const next = this.copyForEdit('github.auth.client_id');
    next.github.auth ??= this.getDefaultConfig().github.auth;
    next.github.auth.client_id = clientId;
    await this.persistScope(userId, next, 'user');
  }

  /**
   * Get the current configuration
   */
  public getConfig(): DollhouseConfig {
    if (!this.config) {
      throw new Error('Configuration not initialized');
    }
    return this.config;
  }

  // Only the ancestors of the edited leaf need copying. Preserve property
  // descriptors so the deletion guard can reject accessors without invoking them.
  private copyForEdit(key: string): DollhouseConfig {
    const copy = Object.defineProperties({}, Object.getOwnPropertyDescriptors(this.getConfig())) as DollhouseConfig;
    let parent: object = copy;
    for (const segment of parseSafeConfigPath(key).slice(0, -1)) {
      const child: unknown = Object.getOwnPropertyDescriptor(parent, segment)?.value;
      if (child === null || typeof child !== 'object') break;
      const branch = Object.defineProperties(Array.isArray(child) ? [] : {}, Object.getOwnPropertyDescriptors(child));
      safeSetProperty(parent, segment, branch);
      parent = branch;
    }
    return copy;
  }

  /**
   * Get a specific setting using dot notation
   */
  public getSetting<T>(path: string, defaultValue?: T): T | undefined {
    if (!this.config) {
      return defaultValue;
    }

    try {
      const result = readOwnConfigValue(this.config, parseSafeConfigPath(path));
      return result.kind === 'found' ? result.value as T : defaultValue;
    } catch {
      // Reads preserve the historical default-value contract for malformed or
      // unsafe paths; write/delete operations continue to reject them explicitly.
      return defaultValue;
    }
  }

  /**
   * Update a specific setting using dot notation
   * SECURITY FIX (PR #895): Added prototype pollution protection
   * Previously: Direct property assignment allowed __proto__ injection
   * Now: Validates keys against forbidden properties before assignment
   */
  public async updateSetting(path: string, value: any): Promise<ConfigUpdateResult> {
    const userId = this.resolveUserId();
    validatePropertyPath(path, 'path');
    const scope = ConfigManager.scopeForPath(path);
    const denial = this.operatorDenial(scope, path);
    if (denial) return denial;

    // Runtime validation for known typed settings (#1840)
    if (path === 'console.port') {
      const validated = validatePort(value);
      if (!validated) {
        return {
          success: false,
          message: `Invalid port: ${value}. Must be an integer between 1024 and 65535.`,
        };
      }
      value = validated;
    }

    // Schema validation: reject unknown paths and type mismatches so typos
    // and renamed-key drift surface as errors instead of silently writing
    // phantom keys into the JSONB blob. Strict-by-default; operators can
    // set DOLLHOUSE_CONFIG_STRICT_PATHS=false to opt back to "anything goes"
    // for back-compat with workflows that still rely on old/unenumerated paths.
    const validation = validateConfigPath(path, value, { strict: env.DOLLHOUSE_CONFIG_STRICT_PATHS });
    if (!validation.ok) {
      logger.warn('[ConfigManager] Rejected config write (schema violation)', {
        path,
        error: validation.error,
      });
      return { success: false, message: validation.error };
    }

    await this.ensureUserConfigLoaded(userId);
    const next = this.copyForEdit(path);
    const previousValue = this.getSetting(path);
    safeSetPath(next, path, value);
    await this.persistScope(userId, next, scope);

    logger.info('Configuration setting updated', {
      path,
      previousValue,
      newValue: value,
    });

    return {
      success: true,
      message: `Setting '${path}' updated successfully`,
      previousValue,
      newValue: value,
    };
  }

  /**
   * Remove a setting from the config so the consumer sees the schema
   * default. Useful for cleaning up phantom keys (typos from before
   * schema validation existed, or paths from renamed/removed features).
   *
   * Returns success=false when:
   *   - the path is server-wide (per-host) and the caller lacks 'admin'
   *   - the path doesn't currently have a stored value (nothing to delete)
   *
   * Prototype-pollution guards mirror `updateSetting`.
   */
  public async deleteSetting(path: string): Promise<ConfigUpdateResult> {
    const userId = this.resolveUserId();
    const keys = parseSafeConfigPath(path);
    const scope = ConfigManager.scopeForPath(path);
    const denial = this.operatorDenial(scope, path);
    if (denial) return denial;

    await this.ensureUserConfigLoaded(userId);
    const next = this.copyForEdit(path);
    const deletion = deleteOwnConfigLeaf(next, keys, {
      rejectObjectLeaf: !isKnownConfigPath(path),
    });
    if (deletion.kind === 'missing') {
      return { success: true, message: `Setting '${path}' was already unset` };
    }
    if (deletion.kind === 'section') {
      return {
        success: false,
        message: `Configuration path '${path}' is a section, not a leaf setting. Delete a specific setting path instead.`,
      };
    }
    if (deletion.kind === 'unsafe') {
      logger.warn('[ConfigManager] Rejected unsafe config deletion', { path, reason: deletion.reason });
      return { success: false, message: `Configuration path '${path}' cannot be deleted safely: ${deletion.reason}` };
    }

    const previousValue = deletion.previousValue;

    await this.persistScope(userId, next, scope);

    logger.info('Configuration setting deleted', { path, previousValue });

    return {
      success: true,
      message: `Setting '${path}' deleted (consumer will now see schema default)`,
      previousValue,
      newValue: undefined,
    };
  }

  /**
   * Validate GitHub OAuth client ID format
   * Client IDs start with "Ov23li" followed by at least 14 alphanumeric characters
   * 
   * @param clientId - The client ID to validate
   * @returns true if valid, false otherwise
   * 
   * @example
   * ConfigManager.validateClientId("Ov23liABCDEFGHIJKLMN123456") // true
   * ConfigManager.validateClientId("invalid") // false
   * ConfigManager.validateClientId("Ov23li") // false (too short)
   * ConfigManager.validateClientId("Xv23liABCDEFGHIJKLMN") // false (wrong prefix)
   */
  public static validateClientId(clientId: any): boolean {
    if (typeof clientId !== 'string' || !clientId) {
      return false;
    }

    // GitHub OAuth client IDs follow the pattern: Ov23li[A-Za-z0-9]{14,}
    const clientIdPattern = /^Ov23li[A-Za-z0-9]{14,}$/;
    return clientIdPattern.test(clientId);
  }

  // FAILSAFE_SCHEMA leaves scalars as strings. Coerce known typed leaves
  // only, so numeric usernames and string identifiers retain their spelling.
  private fixConfigTypes(config: DollhouseConfig): void {
    for (const [key, spec] of Object.entries(CONFIG_SCHEMA)) {
      const leaf = readOwnConfigValue(config, key.split('.'));
      if (leaf.kind !== 'found' || typeof leaf.value !== 'string') continue;
      const value = leaf.value;
      if (spec.type === 'boolean') {
        safeSetPath(config, key, fixBoolean(value));
      } else if (spec.type === 'number' && value.trim() && Number.isFinite(Number(value))) {
        safeSetPath(config, key, Number(value));
      } else if (spec.nullable) {
        safeSetPath(config, key, fixNull(value));
      }
    }
    if (config.github.auth?.client_id) {
      config.github.auth.client_id = fixNull(config.github.auth.client_id) || undefined;
    }
  }

  private migrateFromEnvironment(config: DollhouseConfig): boolean {
    // Optional legacy settings only fill gaps in the owner's config.
    let migrated = false;

    if (process.env.DOLLHOUSE_USER && !config.user.username) {
      config.user.username = process.env.DOLLHOUSE_USER;
      migrated = true;
    }

    if (process.env.DOLLHOUSE_EMAIL && !config.user.email) {
      config.user.email = process.env.DOLLHOUSE_EMAIL;
      migrated = true;
    }

    if (process.env.DOLLHOUSE_PORTFOLIO_URL && !config.github.portfolio.repository_url) {
      config.github.portfolio.repository_url = process.env.DOLLHOUSE_PORTFOLIO_URL;
      migrated = true;
    }

    if (env.DOLLHOUSE_AUTO_SUBMIT_TO_COLLECTION !== false) {
      config.collection.auto_submit = env.DOLLHOUSE_AUTO_SUBMIT_TO_COLLECTION;
      migrated = true;
    }

    if (migrated) {
      logger.info('Migrated settings from environment variables');
    }
    return migrated;
  }

  /**
   * Reset configuration to defaults
   * SECURITY FIX (PR #895): Added prototype pollution protection
   * Previously: Direct property assignment allowed __proto__ injection
   * Now: Validates keys against forbidden properties before assignment
   */
  public async resetConfig(section?: string): Promise<ConfigActionResult> {
    const userId = this.resolveUserId();
    if (section) validatePropertyPath(section, 'section');
    const scope = section ? ConfigManager.scopeForPath(section) : 'both';
    const denial = this.operatorDenial(scope, section || 'full reset');
    if (denial) return denial;

    await this.ensureUserConfigLoaded(userId);
    const next = this.getDefaultConfig();
    if (section) {
      const updated = this.copyForEdit(section);
      const value = readOwnConfigValue(next, parseSafeConfigPath(section));
      safeSetPath(updated, section, value.kind === 'found' ? value.value : undefined);
      await this.persistScope(userId, updated, scope);
      return { success: true, message: `Section '${section}' reset to defaults` };
    }

    await this.persistScope(userId, next, scope);
    return { success: true, message: 'Configuration reset to defaults' };
  }

  /**
   * Export configuration to file
   */
  public async exportConfig(filePath: string): Promise<ConfigActionResult> {
    if (!this.config) {
      return {
        success: false,
        message: 'No configuration to export'
      };
    }
    
    try {
      const yamlContent = yaml.dump(this.config, {
        indent: 2,
        lineWidth: 120,
        noRefs: true,
        sortKeys: false
      });

      await this.fileOperations.writeFile(filePath, yamlContent, {
        source: 'ConfigManager.exportConfig'
      });
      await this.fileOperations.chmod(filePath, 0o600, {
        source: 'ConfigManager.exportConfig'
      });

      return {
        success: true,
        message: `Configuration exported to ${filePath}`
      };
    } catch (error) {
      return {
        success: false,
        message: `Failed to export configuration: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  /**
   * Import configuration from file
   */
  public async importConfig(filePath: string): Promise<ConfigActionResult> {
    try {
      const content = await this.fileOperations.readFile(filePath, {
        source: 'ConfigManager.importConfig'
      });
      
      const parsed = SecureYamlParser.parseRawYaml(content, {
        schema: 'failsafe', contentPolicy: 'structure-only',
      });
      const { operatorPayload, userPayload, userSections } = splitLegacyConfig(parsed);
      // Check presence before merging defaults, including empty sections.
      const operatorKey = Object.keys(parsed).find(ConfigManager.isPerHostPath)
        ?? Object.keys(parsed.elements ?? {}).map(key => `elements.${key}`).find(ConfigManager.isPerHostPath);
      let scope: ConfigScope = 'user';
      if (operatorKey) {
        scope = userSections.length ? 'both' : 'operator';
        const denial = this.operatorDenial(scope, operatorKey);
        if (denial) return denial;
      } else if (!userSections.length) {
        return { success: false, message: 'No configuration sections found in import file' };
      }

      const userId = this.resolveUserId();
      await this.ensureUserConfigLoaded(userId);
      const merged = this.mergeStorePayloads(operatorPayload, userPayload);
      await this.persistScope(userId, merged, scope);

      return {
        success: true,
        message: `Configuration imported from ${filePath}`,
      };
    } catch (error) {
      return {
        success: false,
        message: `Failed to import configuration: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  /**
   * Get formatted config for display
   */
  public getFormattedConfig(section?: string): string {
    if (!this.config) {
      return 'Configuration not initialized';
    }
    
    let configToShow: any = this.config;
    
    if (section) {
      configToShow = this.getSetting(section);
      if (!configToShow) {
        return `Section '${section}' not found`;
      }
    }
    
    // Remove sensitive data for display
    const sanitized = JSON.parse(JSON.stringify(configToShow));
    
    // Don't show tokens if they exist
    if (sanitized.github?.auth?.token) {
      sanitized.github.auth.token = '***REDACTED***';
    }
    
    return yaml.dump(sanitized, {
      indent: 2,
      lineWidth: 120,
      noRefs: true,
      sortKeys: false
    });
  }
}
