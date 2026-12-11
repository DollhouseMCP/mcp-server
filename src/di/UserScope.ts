import path from 'node:path';
import type { DiContainerFacade } from './DiContainerFacade.js';
import { SessionScopeUnavailableError } from './SessionContainerRegistry.js';
import type { IUserPathResolver } from '../paths/IUserPathResolver.js';
import type { PathService } from '../paths/PathService.js';
import { PathValidator } from '../security/pathValidator.js';
import { BackupService } from '../services/BackupService.js';
import { DangerZoneEnforcer } from '../security/DangerZoneEnforcer.js';
import type { DangerZoneBlockStoreFactory } from '../state/IDangerZoneBlockStore.js';
import type { IUserConfigStore } from '../storage/userConfig/IUserConfigStore.js';
import { FileAgentStateStore, AGENT_STATE_MAX_YAML_SIZE } from '../storage/FileAgentStateStore.js';
import { ElementType } from '../portfolio/PortfolioManager.js';
import { getValidatedMaxBackupsPerElement, STORAGE_LAYER_CONFIG } from '../config/performance-constants.js';

/** User-owned services shared by sessions and contextual background work. */
export class UserScope {
  private backupService?: BackupService;
  private enforcer?: DangerZoneEnforcer;
  private enforcerReady?: Promise<void>;

  constructor(private readonly root: DiContainerFacade, readonly userId: string) {}

  hasRegistration(name: string): boolean {
    return this.root.hasRegistration(name);
  }

  resolve<T>(name: string): T {
    switch (name) {
      case 'PathValidator': return this.createPathValidator() as T;
      case 'BackupService':
        this.backupService ??= new BackupService(this.root.resolve('FileOperationsService'), {
          backupRootDir: this.paths.getUserBackupsDir(this.userId),
          maxBackupsPerElement: getValidatedMaxBackupsPerElement(),
          enabled: STORAGE_LAYER_CONFIG.BACKUPS_ENABLED,
        });
        return this.backupService as T;
      case 'DangerZoneEnforcer': return this.getEnforcer() as T;
      case 'AgentStateStore':
        if (this.root.scopeOf(name) === 'user') return this.createAgentStateStore() as T;
        break;
    }
    if (this.root.scopeOf(name) === 'session') throw new SessionScopeUnavailableError(name);
    return this.root.resolve<T>(name);
  }

  async initializeEnforcer(): Promise<void> {
    this.getEnforcer();
    await this.enforcerReady;
  }

  async shutdown(): Promise<boolean> {
    await this.enforcerReady;
    return this.enforcer ? this.enforcer.shutdown() : true;
  }

  private get paths(): IUserPathResolver {
    return this.root.resolve('UserPathResolver');
  }

  private getEnforcer(): DangerZoneEnforcer {
    if (!this.enforcer) {
      const store = this.root.resolve<DangerZoneBlockStoreFactory>('DangerZoneBlockStoreFactory')(
        this.userId, this.paths.getUserSecurityDir(this.userId),
      );
      this.enforcer = new DangerZoneEnforcer(store);
      this.enforcerReady = this.enforcer.initialize();
    }
    return this.enforcer;
  }

  private createPathValidator(): PathValidator {
    const paths = this.paths;
    const writeDirs = [
      paths.getUserPortfolioDir(this.userId), paths.getUserStateDir(this.userId),
      paths.getUserAuthDir(this.userId), paths.getUserBackupsDir(this.userId),
      paths.getUserSecurityDir(this.userId),
    ];
    const configDir = this.root.hasRegistration('UserConfigStore')
      ? this.root.resolve<IUserConfigStore>('UserConfigStore').getUserConfigDirectory?.(this.userId)
      : undefined;
    if (configDir) writeDirs.push(configDir);
    const sharedPool = this.root.hasRegistration('PathService')
      ? this.root.resolve<PathService>('PathService').resolveDataDir('shared-pool') : undefined;
    return new PathValidator({ writeDirs, readOnlyDirs: sharedPool ? [sharedPool] : [] });
  }

  private createAgentStateStore(): FileAgentStateStore {
    return new FileAgentStateStore({
      stateDir: path.join(this.paths.getUserPortfolioDir(this.userId), ElementType.AGENT, '.state'),
      fileLockManager: this.root.resolve('FileLockManager'),
      fileOperations: this.root.resolve('FileOperationsService'),
      serializationService: this.root.resolve('SerializationService'),
      stateCache: new Map(),
      maxYamlSize: AGENT_STATE_MAX_YAML_SIZE,
    });
  }
}
