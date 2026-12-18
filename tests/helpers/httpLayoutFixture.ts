import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { env } from '../../src/config/env.js';
import { _resetTransportAdmissions } from '../../src/config/transport.js';
import { PathsServiceRegistrar } from '../../src/di/registrars/PathsServiceRegistrar.js';
import type { DiContainerFacade } from '../../src/di/DiContainerFacade.js';
import { ContextTracker } from '../../src/security/encryption/ContextTracker.js';
import { PathService } from '../../src/paths/PathService.js';
import { PortfolioManager } from '../../src/portfolio/PortfolioManager.js';
import { FileOperationsService } from '../../src/services/FileOperationsService.js';
import { FileLockManager } from '../../src/security/fileLockManager.js';

export class LayoutContainer implements DiContainerFacade {
  private readonly factories = new Map<string, () => unknown>();
  private readonly cache = new Map<string, unknown>();
  register<T>(name: string, factory: () => T): void { this.factories.set(name, factory); this.cache.delete(name); }
  hasRegistration(name: string): boolean { return this.factories.has(name); }
  scopeOf(): undefined { return undefined; }
  resolve<T>(name: string): T {
    if (!this.cache.has(name)) {
      const factory = this.factories.get(name);
      if (!factory) throw new Error(`Missing service ${name}`);
      this.cache.set(name, factory());
    }
    return this.cache.get(name) as T;
  }
}

export async function httpLayoutFixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), 'http-layout-'));
  const savedEnv = { ...env }, savedArgs = process.argv;
  const keys = ['GITHUB_TOKEN', 'TEST_GITHUB_TOKEN', 'GITHUB_TEST_TOKEN', 'DOLLHOUSE_HOME_DIR', 'DOLLHOUSE_PORTFOLIO_DIR', 'DOLLHOUSE_STATE_DIR', 'DOLLHOUSE_CONFIG_DIR'] as const;
  const saved = keys.map(key => process.env[key]);
  for (const key of keys) delete process.env[key];
  process.env.DOLLHOUSE_HOME_DIR = home;
  process.argv = ['node', 'layout-fixture'];
  Object.assign(env, { DOLLHOUSE_TRANSPORT: 'stdio', DOLLHOUSE_STORAGE_BACKEND: 'file',
    DOLLHOUSE_AUTH_ENABLED: false, DOLLHOUSE_AUTH_PROVIDER: 'embedded', DOLLHOUSE_AUTH_METHODS: ['github'] });
  _resetTransportAdmissions();
  const tracker = new ContextTracker();
  const fileOperations = new FileOperationsService(new FileLockManager());
  function container() {
    const instance = new LayoutContainer(); instance.register('ContextTracker', () => tracker); return instance;
  }
  async function start() {
    const instance = container(); await new PathsServiceRegistrar().bootstrapAndRegister(instance);
    const paths = instance.resolve<PathService>('PathService');
    const portfolio = new PortfolioManager(fileOperations, { baseDir: paths.resolveDataDir('portfolio-root') }, { pathService: paths, contextTracker: tracker });
    return { instance, paths, portfolio };
  }
  function run<T>(userId: string, work: () => Promise<T>, transport: 'stdio' | 'http' = 'http'): Promise<T> {
    return tracker.runAsync(tracker.createSessionContext('test', { userId, tenantId: null, sessionId: 'layout-session', transport, createdAt: 1 }), work);
  }
  return { home, legacy: path.join(home, '.dollhouse'), tracker, fileOperations, container, start, run, async dispose() {
    _resetTransportAdmissions(); Object.assign(env, savedEnv); process.argv = savedArgs;
    keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
    await rm(home, { recursive: true, force: true });
  } };
}
