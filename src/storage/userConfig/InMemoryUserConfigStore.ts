/**
 * InMemoryUserConfigStore
 *
 * Non-durable in-process backend keyed by userId. State lost on restart —
 * tests + dev opt-in. Mirror of `InMemoryOperatorConfigStore` with a Map
 * keyed on userId since multiple users can have configs.
 *
 * @module storage/userConfig/InMemoryUserConfigStore
 */

import { validateUserId } from '../../paths/validateUserId.js';
import type { IUserConfigStore, UserConfig } from './IUserConfigStore.js';
import { DEFAULT_USER_CONFIG, UserConfigConflictError } from './IUserConfigStore.js';

export class InMemoryUserConfigStore implements IUserConfigStore {
  private readonly configs = new Map<string, UserConfig>();

  async load(userId: string): Promise<UserConfig> {
    validateUserId(userId);
    const stored = this.configs.get(userId);
    return stored ? cloneConfig(stored) : cloneDefault();
  }

  async save(
    userId: string,
    config: Omit<UserConfig, 'updatedAt'> & { updatedAt?: number },
    options: { readonly expectedUpdatedAt?: number } = {},
  ): Promise<void> {
    validateUserId(userId);
    const current = this.configs.get(userId)?.updatedAt ?? DEFAULT_USER_CONFIG.updatedAt;
    if (options.expectedUpdatedAt !== undefined && current !== options.expectedUpdatedAt) {
      throw new UserConfigConflictError();
    }
    this.configs.set(userId, {
      githubConfig: { ...config.githubConfig },
      syncConfig: { ...config.syncConfig },
      autoloadConfig: { ...config.autoloadConfig },
      retentionConfig: { ...config.retentionConfig },
      wizardConfig: { ...config.wizardConfig },
      displayConfig: { ...config.displayConfig },
      collectionConfig: { ...config.collectionConfig },
      autoActivateConfig: { ...config.autoActivateConfig },
      sourcePriorityConfig: { ...config.sourcePriorityConfig },
      userIdentityConfig: { ...config.userIdentityConfig },
      configVersion: config.configVersion,
      updatedAt: Math.max(Date.now(), current + 1),
    });
  }
}

function cloneConfig(c: UserConfig): UserConfig {
  return {
    githubConfig: { ...c.githubConfig },
    syncConfig: { ...c.syncConfig },
    autoloadConfig: { ...c.autoloadConfig },
    retentionConfig: { ...c.retentionConfig },
    wizardConfig: { ...c.wizardConfig },
    displayConfig: { ...c.displayConfig },
    collectionConfig: { ...c.collectionConfig },
    autoActivateConfig: { ...c.autoActivateConfig },
    sourcePriorityConfig: { ...c.sourcePriorityConfig },
    userIdentityConfig: { ...c.userIdentityConfig },
    configVersion: c.configVersion,
    updatedAt: c.updatedAt,
  };
}

function cloneDefault(): UserConfig {
  return cloneConfig(DEFAULT_USER_CONFIG);
}
