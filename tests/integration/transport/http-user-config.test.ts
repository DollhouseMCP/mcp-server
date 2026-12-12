import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { env } from '../../../src/config/env.js';
import { Memory } from '../../../src/elements/memories/Memory.js';
import { MemoryManager } from '../../../src/elements/memories/MemoryManager.js';
import type { IUserPathResolver } from '../../../src/paths/IUserPathResolver.js';
import type { ContextTracker } from '../../../src/security/encryption/ContextTracker.js';
import { FileLockManager } from '../../../src/security/fileLockManager.js';
import { FileOperationsService } from '../../../src/services/FileOperationsService.js';
import { FilesystemOperatorConfigStore } from '../../../src/storage/operatorConfig/FilesystemOperatorConfigStore.js';
import { DEFAULT_OPERATOR_CONFIG } from '../../../src/storage/operatorConfig/IOperatorConfigStore.js';
import { FilesystemUserConfigStore } from '../../../src/storage/userConfig/FilesystemUserConfigStore.js';
import { DEFAULT_USER_CONFIG } from '../../../src/storage/userConfig/IUserConfigStore.js';
import { connectHttpClient, createHttpTestEnvironment, type HttpTestEnvironment } from '../../helpers/httpTransportHelper.js';

const summary = 'dollhouse://capability-index/summary';
const originalEnv = process.env;

describe('HTTP sessions with persisted configuration', () => {
  let home: string;
  let http: HttpTestEnvironment | undefined;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'http-config-'));
    process.env = { ...originalEnv, DOLLHOUSE_STATE_DIR: home, DOLLHOUSE_CONFIG_DIR: home };
    // The store factories normally choose the in-memory backend in Jest.
    jest.replaceProperty(env, 'NODE_ENV', 'production');
    jest.replaceProperty(env, 'DOLLHOUSE_STORAGE_BACKEND', 'file');
  });

  afterEach(async () => {
    await http?.cleanup();
    http = undefined;
    jest.restoreAllMocks();
    process.env = originalEnv;
    await rm(home, { recursive: true, force: true });
  });

  it('enforces persisted retention on the first memory load without stdio autoload', async () => {
    const store = new FilesystemUserConfigStore({
      rootDir: path.join(home, 'user'),
      fileOperations: new FileOperationsService(new FileLockManager()),
    });
    await store.save('alice', {
      ...DEFAULT_USER_CONFIG,
      retentionConfig: { enabled: true, enforcement_mode: 'on_load' },
    });
    const autoload = jest.spyOn(MemoryManager.prototype, 'loadAndActivateAutoLoadMemories');
    http = await createHttpTestEnvironment({ homeDirOverride: home, userIdSequence: ['alice', 'bob'] });
    const { container, runtime, sessionContexts } = http;
    const tracker = container.resolve<ContextTracker>('ContextTracker');
    for (const expectedRemoved of [1, 0]) {
      const connection = await connectHttpClient(runtime);
      try {
        const session = sessionContexts.at(-1)!;
        tracker.run(tracker.createSessionContext('llm-request', session), () => {
          const memory = new Memory({}, container.resolve('MetadataService'), undefined,
            container.resolve('RetentionPolicyService'));
          memory.deserialize(JSON.stringify({
            id: memory.id, type: memory.type, metadata: memory.metadata,
            entries: [{ id: 'old', content: 'Expired entry', timestamp: '2020-01-01T00:00:00.000Z',
              expiresAt: '2020-01-02T00:00:00.000Z' }],
          }));
          expect(memory.getPolicyRemovedCount()).toBe(expectedRemoved);
        });
      } finally {
        await connection.disconnect();
      }
    }
    expect(autoload).not.toHaveBeenCalled();
  });

  it.each([true, false])('uses operator advertise_resources=%s over conflicting YAML on each session', async advertise => {
    const store = new FilesystemOperatorConfigStore({ rootDir: path.join(home, 'operator') });
    await store.save({
      ...DEFAULT_OPERATOR_CONFIG,
      enhancedIndexConfig: { resources: { advertise_resources: advertise, variants: { summary: true } } },
    });
    await writeFile(path.join(home, 'config.yml'),
      `elements: { enhanced_index: { resources: { advertise_resources: ${!advertise} } } }`);
    const users = ['alice', 'bob'];
    http = await createHttpTestEnvironment({ homeDirOverride: home, userIdSequence: users });
    const paths = http.container.resolve<IUserPathResolver>('UserPathResolver');
    for (const user of users) {
      const portfolio = paths.getUserPortfolioDir(user);
      await mkdir(portfolio, { recursive: true });
      await writeFile(path.join(portfolio, 'capability-index.yaml'),
        `metadata: { total_elements: 1 }\naction_triggers: { search: [${user}-skill] }\n`);
    }
    for (const user of users) {
      const { client, disconnect } = await connectHttpClient(http.runtime);
      try {
        if (advertise) {
          expect(client.getServerCapabilities()?.resources).toBeDefined();
          expect((await client.listResources()).resources.map(item => item.uri)).toContain(summary);
          const { contents } = await client.readResource({ uri: summary });
          expect(contents[0]).toMatchObject({ text: expect.stringContaining(`${user}-skill`) });
        } else {
          expect(client.getServerCapabilities()?.resources).toBeUndefined();
          await expect(client.listResources()).rejects.toMatchObject({ code: ErrorCode.MethodNotFound });
          await expect(client.readResource({ uri: summary })).rejects.toMatchObject({ code: ErrorCode.MethodNotFound });
        }
      } finally {
        await disconnect();
      }
    }
  });
});
