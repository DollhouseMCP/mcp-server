/**
 * FilesystemUserConfigStore
 *
 * Durable JSON-on-disk backend, one file per user. State lives at
 * `<rootDir>/users/<userId>/config.json`. Atomic write-temp + rename
 * via `FileOperationsService.writeFile`; reads tolerate ENOENT (returns
 * default) and malformed JSON (logs and returns default).
 *
 * Session identities must be safe, single directory names under users/.
 *
 * @module storage/userConfig/FilesystemUserConfigStore
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { validateUserId } from '../../paths/validateUserId.js';
import type { IFileOperationsService } from '../../services/FileOperationsService.js';
import { AsyncKeyedLock } from '../../utils/AsyncKeyedLock.js';
import { logger } from '../../utils/logger.js';
import type { IUserConfigStore, UserConfig } from './IUserConfigStore.js';
import { DEFAULT_USER_CONFIG, UserConfigConflictError } from './IUserConfigStore.js';

// Share the queue across store instances for the same validated user path.
// FileOperationsService alone only locks the final write.
const saveLocks = new AsyncKeyedLock();

export interface FilesystemUserConfigStoreOptions {
  /** Root directory for per-user JSON files; the store appends `users/<userId>/config.json`. */
  rootDir: string;
  fileOperations: IFileOperationsService;
}

export class FilesystemUserConfigStore implements IUserConfigStore {
  readonly backend = 'filesystem';
  private readonly rootDir: string;
  private readonly fileOperations: IFileOperationsService;

  constructor(options: FilesystemUserConfigStoreOptions) {
    this.rootDir = options.rootDir;
    this.fileOperations = options.fileOperations;
  }

  async load(userId: string): Promise<UserConfig> {
    const configPath = this.pathForUser(userId);
    try {
      const raw = await fs.readFile(configPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!isUserConfig(parsed)) {
        logger.warn(
          '[UserConfigStore:fs] config.json has wrong shape; treating as empty',
          { userId, path: configPath },
        );
        return cloneDefault();
      }
      return parsed;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return cloneDefault();
      if (err instanceof SyntaxError) {
        logger.warn(
          '[UserConfigStore:fs] config.json failed to parse; treating as empty',
          { userId, path: configPath, error: err.message },
        );
        return cloneDefault();
      }
      throw err;
    }
  }

  async save(
    userId: string,
    config: Omit<UserConfig, 'updatedAt'> & { updatedAt?: number },
    options: { readonly expectedUpdatedAt?: number } = {},
  ): Promise<void> {
    const configPath = this.pathForUser(userId);
    await saveLocks.runExclusive(configPath, async () => {
      if (options.expectedUpdatedAt !== undefined) {
        const current = await this.load(userId);
        if (current.updatedAt !== options.expectedUpdatedAt) throw new UserConfigConflictError();
      }
      const payload: UserConfig = {
        githubConfig: config.githubConfig,
        syncConfig: config.syncConfig,
        autoloadConfig: config.autoloadConfig,
        retentionConfig: config.retentionConfig,
        wizardConfig: config.wizardConfig,
        displayConfig: config.displayConfig,
        collectionConfig: config.collectionConfig,
        autoActivateConfig: config.autoActivateConfig,
        sourcePriorityConfig: config.sourcePriorityConfig,
        userIdentityConfig: config.userIdentityConfig,
        configVersion: config.configVersion,
        updatedAt: Math.max(Date.now(), (options.expectedUpdatedAt ?? 0) + 1),
      };

      await this.ensureUserDir(path.dirname(configPath));
      await this.fileOperations.writeFile(configPath, JSON.stringify(payload, null, 2), {
        source: 'FilesystemUserConfigStore.save',
      });
    });
  }

  getUserConfigDirectory(userId: string): string | undefined {
    try {
      return this.directoryForUser(userId);
    } catch {
      return undefined;
    }
  }

  private directoryForUser(userId: string): string {
    const usersRoot = path.resolve(this.rootDir, 'users');
    const directory = path.resolve(usersRoot, validateUserId(userId));
    if (!directory.startsWith(usersRoot + path.sep)) {
      throw new Error('Invalid userId: outside the users directory');
    }
    return directory;
  }

  private pathForUser(userId: string): string {
    return path.join(this.directoryForUser(userId), 'config.json');
  }

  private async ensureUserDir(dir: string): Promise<void> {
    try {
      await this.fileOperations.createDirectory(dir);
      await this.fileOperations.chmod(dir, 0o700, {
        source: 'FilesystemUserConfigStore.ensureUserDir',
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
    }
  }
}

function cloneDefault(): UserConfig {
  return {
    githubConfig: { ...DEFAULT_USER_CONFIG.githubConfig },
    syncConfig: { ...DEFAULT_USER_CONFIG.syncConfig },
    autoloadConfig: { ...DEFAULT_USER_CONFIG.autoloadConfig },
    retentionConfig: { ...DEFAULT_USER_CONFIG.retentionConfig },
    wizardConfig: { ...DEFAULT_USER_CONFIG.wizardConfig },
    displayConfig: { ...DEFAULT_USER_CONFIG.displayConfig },
    collectionConfig: { ...DEFAULT_USER_CONFIG.collectionConfig },
    autoActivateConfig: { ...DEFAULT_USER_CONFIG.autoActivateConfig },
    sourcePriorityConfig: { ...DEFAULT_USER_CONFIG.sourcePriorityConfig },
    userIdentityConfig: { ...DEFAULT_USER_CONFIG.userIdentityConfig },
    configVersion: DEFAULT_USER_CONFIG.configVersion,
    updatedAt: DEFAULT_USER_CONFIG.updatedAt,
  };
}

function isUserConfig(value: unknown): value is UserConfig {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.configVersion === 'number'
    && typeof v.updatedAt === 'number'
    && isPlainObject(v.githubConfig)
    && isPlainObject(v.syncConfig)
    && isPlainObject(v.autoloadConfig)
    && isPlainObject(v.retentionConfig)
    && isPlainObject(v.wizardConfig)
    && isPlainObject(v.displayConfig)
    && isPlainObject(v.collectionConfig)
    && isPlainObject(v.autoActivateConfig)
    && isPlainObject(v.sourcePriorityConfig)
    && isPlainObject(v.userIdentityConfig)
  );
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
