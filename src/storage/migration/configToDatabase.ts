/**
 * configToDatabase
 *
 * One-shot migration: legacy `~/.dollhouse/config.yml` + JWKS keyfile +
 * cookie-secret keyfile → the Phase 4.5 DB-backed stores. Runs on first
 * DB-mode startup when a legacy filesystem state is detected, OR via the
 * operator CLI `scripts/migrate-config-to-database.ts`.
 *
 * **Idempotence:** marker file `<configRoot>/.migrated-to-db` records
 * completion per component and backend, including earlier destinations.
 *
 * **Failure mode:** any error inside the migration throws — the caller
 * (Container.preparePortfolio in DB mode) halts startup with the error
 * surfaced to the operator. Half-migrated state never reaches consumers.
 *
 * **JWKS preservation:** when the legacy keyfile contains a valid
 * keypair, it's rotated into the store with its original `kid`. This
 * preserves currently-issued tokens — operators get a clean cutover
 * without surprise re-auth. Cookie secret is similar (preserves the
 * existing bytes under a new opaque kid).
 *
 * @module storage/migration/configToDatabase
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { SecureYamlParser } from '../../security/secureYamlParser.js';
import { logger } from '../../utils/logger.js';
import type { IOperatorConfigStore, OperatorConfig } from '../operatorConfig/IOperatorConfigStore.js';
import type { IUserConfigStore, UserConfig } from '../userConfig/IUserConfigStore.js';
import type { ISigningKeyStore } from '../signingKeys/ISigningKeyStore.js';

const MARKER_FILENAME = '.migrated-to-db';
const MARKER_VERSION = 1;
const MAX_LEGACY_CONFIG_YAML_SIZE = 64 * 1024;

// Durable stores identify their own backend, including when injected independently.
type MigrationStore<T> = T & { readonly backend?: 'filesystem' | 'postgres' | 'memory' };

interface MigrationMarker {
  migratedAt: number;
  version: number;
  fromConfig?: boolean;
  /** A pre-destination marker recorded a paired operator and user import. */
  unscopedConfig?: boolean;
  /** Absent on the original version 1 markers. */
  destinations?: string[];
}

export interface MigrationOptions {
  operatorStore: MigrationStore<IOperatorConfigStore>;
  userStore: MigrationStore<IUserConfigStore>;
  signingKeyStore: MigrationStore<ISigningKeyStore>;
  /**
   * UUID of the user who owns the per-user config slice. In DB mode
   * this should be the bootstrapped OS-user (`BootstrappedUserId` from
   * the DI container). The migration writes the entire `~/.dollhouse/config.yml`
   * `user.*` + sync/autoload/etc. sections under this userId.
   */
  userId: string;
  /** Override the legacy config root for testing. Defaults to `~/.dollhouse`. */
  legacyConfigRoot?: string;
  /** Override the legacy run dir (where keyfiles live). Defaults to `<configRoot>/run`. */
  legacyRunRoot?: string;
  /** When true, plan but don't write. Used by the CLI's `preview` mode. */
  dryRun?: boolean;
}

export interface MigrationResult {
  status: 'skipped-already-migrated' | 'skipped-no-legacy-state' | 'migrated' | 'preview';
  configMigrated: boolean;
  jwksMigrated: boolean;
  cookieSecretMigrated: boolean;
  /** Filesystem path of the marker file written (or that would be written in dry-run). */
  markerPath: string;
  /** Detailed plan for preview mode (also populated on actual migration). */
  plan: {
    configYamlPath: string;
    configYamlExists: boolean;
    jwksKeyPath: string;
    jwksKeyExists: boolean;
    cookieSecretPath: string;
    cookieSecretExists: boolean;
    operatorSectionsToWrite: string[];
    userSectionsToWrite: string[];
    userId: string;
  };
}

type MigrationPlan = MigrationResult['plan'];

interface MigrationPaths {
  configRoot: string;
  configYamlPath: string;
  jwksKeyPath: string;
  cookieSecretPath: string;
  markerPath: string;
}

interface PlannedMigration {
  plan: MigrationPlan;
  destinations: Set<string>;
  unscopedConfig: boolean;
  operatorPayload?: Omit<OperatorConfig, 'updatedAt'>;
  userPayload?: Omit<UserConfig, 'updatedAt'>;
  importJwks: boolean;
  importCookie: boolean;
}

/**
 * Read the marker file (if present) and return its contents. Returns
 * null when the marker is absent. Used by `runMigration()` to decide
 * idempotently whether to proceed, and by the `status` CLI subcommand.
 */
export async function readMarker(configRoot?: string): Promise<MigrationMarker | null> {
  const root = configRoot ?? path.join(os.homedir(), '.dollhouse');
  try {
    const raw = await fs.readFile(path.join(root, MARKER_FILENAME), 'utf-8');
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null
      && typeof parsed.migratedAt === 'number'
      && typeof parsed.version === 'number') {
      if (parsed.destinations !== undefined && (!Array.isArray(parsed.destinations)
        || !parsed.destinations.every((entry: unknown) => typeof entry === 'string'))) {
        throw new TypeError('Invalid migration marker destinations');
      }
      return parsed;
    }
    logger.warn('[configToDatabase] marker file has unexpected shape; treating as not-migrated', { raw });
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Only record completion once every planned write succeeds. A failure
 * propagates to the caller so startup can halt before consuming partial state.
 */
export async function runConfigToDatabaseMigration(
  options: MigrationOptions,
): Promise<MigrationResult> {
  const paths = resolveMigrationPaths(options);
  const marker = await readMarker(paths.configRoot);
  const planned = await planMigration(paths, options, marker);
  const { plan, importJwks, importCookie } = planned;
  const configMigrated = Boolean(planned.operatorPayload || planned.userPayload);
  const result = {
    configMigrated,
    jwksMigrated: importJwks,
    cookieSecretMigrated: importCookie,
    markerPath: paths.markerPath,
  };
  if (!configMigrated && !importJwks && !importCookie) {
    const status = marker || planned.destinations.size > 0 ? 'skipped-already-migrated' : 'skipped-no-legacy-state';
    return { status, ...result, plan };
  }
  if (options.dryRun) return { status: 'preview', ...result, plan };

  await migrateConfigYaml(options, planned);
  await migrateJwksKeyfile(options.signingKeyStore, paths.jwksKeyPath, importJwks);
  await migrateCookieSecret(options.signingKeyStore, paths.cookieSecretPath, importCookie);
  await writeMigrationMarker(paths.markerPath, planned);

  logger.info('[configToDatabase] migration complete', result);
  return { status: 'migrated', ...result, plan };
}

function resolveMigrationPaths(options: MigrationOptions): MigrationPaths {
  const configRoot = options.legacyConfigRoot ?? path.join(os.homedir(), '.dollhouse');
  const runRoot = options.legacyRunRoot ?? path.join(configRoot, 'run');
  return {
    configRoot,
    configYamlPath: path.join(configRoot, 'config.yml'),
    jwksKeyPath: path.join(runRoot, 'oauth-signing-key.json'),
    cookieSecretPath: path.join(runRoot, 'cookie-signing-secret.bin'),
    markerPath: path.join(configRoot, MARKER_FILENAME),
  };
}

async function planMigration(
  paths: MigrationPaths,
  options: MigrationOptions,
  marker: MigrationMarker | null,
): Promise<PlannedMigration> {
  const { operatorStore, userStore, signingKeyStore, userId } = options;
  const [configYamlExists, jwksKeyExists, cookieSecretExists] = await Promise.all([
    fileExists(paths.configYamlPath),
    fileExists(paths.jwksKeyPath),
    fileExists(paths.cookieSecretPath),
  ]);
  const destinations = new Set(marker?.destinations);
  const unscopedConfig = marker?.unscopedConfig ?? (marker?.fromConfig === true && !marker.destinations);

  // ConfigManager can import config.yml on startup without writing a marker.
  // Check each untracked destination before replaying any legacy state.
  async function needsImport(target: string, exists: boolean, populated: () => Promise<boolean>) {
    if (!exists || destinations.has(target)) return false;
    destinations.add(target);
    return !(await populated());
  }

  const keys = signingKeyStore.backend ?? 'memory';
  const operatorBackend = operatorStore.backend ?? 'memory';
  const importOperator = await needsImport(`operatorConfig:${operatorBackend}`, configYamlExists, async () => {
    const populated = (await operatorStore.load()).updatedAt !== 0;
    // Only a pre-existing, untracked operator row evidences a paired legacy
    // import. A newly imported operator still allows a later user-only switch.
    if (unscopedConfig && populated) destinations.add(`userConfig:${operatorBackend}`);
    return populated;
  });
  const importUser = await needsImport(`userConfig:${userStore.backend ?? 'memory'}`, configYamlExists,
    async () => (await userStore.load(userId)).updatedAt !== 0);
  const importJwks = await needsImport(`jwks:${keys}`, jwksKeyExists,
    async () => (await signingKeyStore.listByKind('jwks')).length > 0);
  const importCookie = await needsImport(`cookieSecret:${keys}`, cookieSecretExists,
    async () => (await signingKeyStore.listByKind('cookie')).length > 0);

  const parsedConfig = importOperator || importUser ? await loadLegacyConfig(paths.configYamlPath) : {};
  const { operatorPayload, userPayload, operatorSections, userSections } = splitLegacyConfig(parsedConfig);

  return {
    destinations, unscopedConfig, importJwks, importCookie,
    operatorPayload: importOperator ? operatorPayload : undefined,
    userPayload: importUser ? userPayload : undefined,
    plan: {
      configYamlPath: paths.configYamlPath,
      configYamlExists,
      jwksKeyPath: paths.jwksKeyPath,
      jwksKeyExists,
      cookieSecretPath: paths.cookieSecretPath,
      cookieSecretExists,
      operatorSectionsToWrite: importOperator ? operatorSections : [],
      userSectionsToWrite: importUser ? userSections : [],
      userId,
    },
  };
}

export async function loadLegacyConfig(configYamlPath: string): Promise<Record<string, unknown>> {
  const raw = await fs.readFile(configYamlPath, 'utf-8');
  const parsed = SecureYamlParser.parseRawYaml(raw, {
    maxSize: MAX_LEGACY_CONFIG_YAML_SIZE,
    schema: 'failsafe',
    contentPolicy: 'structure-only',
  });
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError(`Legacy config at ${configYamlPath} is not a valid YAML object`);
  }
  return parsed;
}

async function migrateConfigYaml(options: MigrationOptions, planned: PlannedMigration): Promise<void> {
  if (!planned.operatorPayload && !planned.userPayload) return;

  // A store populated since planning must not be overwritten by the import.
  if (planned.operatorPayload) await options.operatorStore.save(planned.operatorPayload, { expectedUpdatedAt: 0 });
  if (planned.userPayload) await options.userStore.save(options.userId, planned.userPayload, { expectedUpdatedAt: 0 });
  logger.info('[configToDatabase] migrated config.yml', {
    operatorSections: planned.plan.operatorSectionsToWrite.length,
    userSections: planned.plan.userSectionsToWrite.length,
    userId: options.userId,
  });
}

async function migrateJwksKeyfile(
  signingKeyStore: ISigningKeyStore,
  jwksKeyPath: string,
  jwksKeyExists: boolean,
): Promise<void> {
  if (!jwksKeyExists) return;

  const existingActive = await signingKeyStore.getActive('jwks');
  if (existingActive) {
    logger.info('[configToDatabase] active JWKS already in store; skipping keyfile import', {
      existingKid: existingActive.kid,
    });
    return;
  }

  const raw = await fs.readFile(jwksKeyPath, 'utf-8');
  const parsed = JSON.parse(raw) as { kid?: string; privateKey?: unknown; publicKey?: unknown; generatedAt?: string };
  if (typeof parsed.kid !== 'string' || !parsed.privateKey || !parsed.publicKey) {
    throw new Error(`Legacy JWKS keyfile at ${jwksKeyPath} is malformed (missing kid / privateKey / publicKey)`);
  }
  await signingKeyStore.rotate({
    kid: parsed.kid,
    kind: 'jwks',
    payload: parsed as unknown as Record<string, unknown>,
  });
  logger.info('[configToDatabase] migrated JWKS keyfile', { kid: parsed.kid });
}

async function migrateCookieSecret(
  signingKeyStore: ISigningKeyStore,
  cookieSecretPath: string,
  cookieSecretExists: boolean,
): Promise<void> {
  if (!cookieSecretExists) return;

  const existingActive = await signingKeyStore.getActive('cookie');
  if (existingActive) {
    logger.info('[configToDatabase] active cookie key already in store; skipping keyfile import');
    return;
  }

  const buf = await fs.readFile(cookieSecretPath);
  if (buf.length < 32) {
    throw new Error(`Legacy cookie-signing-secret.bin at ${cookieSecretPath} is shorter than 32 bytes (${buf.length})`);
  }
  const { randomUUID } = await import('node:crypto');
  await signingKeyStore.rotate({
    kid: `cookie-migrated-${randomUUID()}`,
    kind: 'cookie',
    payload: { secret: buf.toString('base64'), length: buf.length },
  });
  logger.info('[configToDatabase] migrated cookie secret', { bytes: buf.length });
}

async function writeMigrationMarker(markerPath: string, planned: PlannedMigration): Promise<void> {
  const { plan, destinations, unscopedConfig } = planned;
  const marker = {
    migratedAt: Date.now(),
    version: MARKER_VERSION,
    destinations: [...destinations],
    unscopedConfig,
    fromConfig: plan.configYamlExists,
    fromJwks: plan.jwksKeyExists,
    fromCookieSecret: plan.cookieSecretExists,
  };
  await fs.mkdir(path.dirname(markerPath), { recursive: true });
  await fs.writeFile(markerPath, JSON.stringify(marker, null, 2), { mode: 0o600 });
}

/**
 * Split a parsed legacy config.yml into per-host (operator) and per-user
 * payloads. Mirrors the per-user / per-host classification used in
 * ConfigManager.splitForStores, but operates on the raw YAML object
 * shape (the legacy file format) rather than the in-memory DollhouseConfig.
 */
export function splitLegacyConfig(legacy: Record<string, unknown>): {
  operatorPayload: Omit<OperatorConfig, 'updatedAt'>;
  userPayload: Omit<UserConfig, 'updatedAt'>;
  operatorSections: string[];
  userSections: string[];
} {
  const operatorSections: string[] = [];
  const userSections: string[] = [];

  // Operator (per-host)
  const elementsRaw = (legacy.elements as Record<string, unknown> | undefined) ?? {};
  const enhancedIndexConfig = (elementsRaw.enhanced_index as Record<string, unknown> | undefined) ?? {};
  const consoleConfig = (legacy.console as Record<string, unknown> | undefined) ?? {};
  const licenseConfig = (legacy.license as Record<string, unknown> | undefined) ?? {};
  const defaultsConfig: Record<string, unknown> = {};
  if (legacy.version !== undefined) defaultsConfig.version = legacy.version;
  if (elementsRaw.default_element_dir !== undefined) defaultsConfig.default_element_dir = elementsRaw.default_element_dir;

  if (Object.keys(enhancedIndexConfig).length > 0) operatorSections.push('elements.enhanced_index');
  if (Object.keys(consoleConfig).length > 0) operatorSections.push('console');
  if (Object.keys(licenseConfig).length > 0) operatorSections.push('license');
  if (Object.keys(defaultsConfig).length > 0) operatorSections.push('version+defaults');

  const operatorPayload: Omit<OperatorConfig, 'updatedAt'> = {
    enhancedIndexConfig, consoleConfig, licenseConfig, defaultsConfig, configVersion: 1,
  };

  // User (per-user)
  const userIdentityConfig = (legacy.user as Record<string, unknown> | undefined) ?? {};
  const githubConfig = (legacy.github as Record<string, unknown> | undefined) ?? {};
  const syncConfig = (legacy.sync as Record<string, unknown> | undefined) ?? {};
  const autoloadConfig = (legacy.autoLoad as Record<string, unknown> | undefined) ?? {};
  const retentionConfig = (legacy.retentionPolicy as Record<string, unknown> | undefined) ?? {};
  const wizardConfig = (legacy.wizard as Record<string, unknown> | undefined) ?? {};
  const displayConfig = (legacy.display as Record<string, unknown> | undefined) ?? {};
  const collectionConfig = (legacy.collection as Record<string, unknown> | undefined) ?? {};
  const autoActivateConfig = (elementsRaw.auto_activate as Record<string, unknown> | undefined) ?? {};
  const sourcePriorityConfig = (legacy.source_priority as Record<string, unknown> | undefined) ?? {};

  for (const [name, obj] of Object.entries({
    user: userIdentityConfig, github: githubConfig, sync: syncConfig, autoLoad: autoloadConfig,
    retentionPolicy: retentionConfig, wizard: wizardConfig, display: displayConfig,
    collection: collectionConfig, 'elements.auto_activate': autoActivateConfig,
    source_priority: sourcePriorityConfig,
  })) {
    if (Object.keys(obj).length > 0) userSections.push(name);
  }

  const userPayload: Omit<UserConfig, 'updatedAt'> = {
    githubConfig, syncConfig, autoloadConfig, retentionConfig, wizardConfig,
    displayConfig, collectionConfig, autoActivateConfig, sourcePriorityConfig,
    userIdentityConfig, configVersion: 1,
  };

  return { operatorPayload, userPayload, operatorSections, userSections };
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
