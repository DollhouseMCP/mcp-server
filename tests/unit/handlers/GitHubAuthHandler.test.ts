import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { GitHubAuthManager } from '../../../src/auth/GitHubAuthManager.js';
import type { ConfigManager } from '../../../src/config/ConfigManager.js';
import type { InitializationService } from '../../../src/services/InitializationService.js';
import type { PersonaIndicatorService } from '../../../src/services/PersonaIndicatorService.js';
import type { FileOperationsService } from '../../../src/services/FileOperationsService.js';
import type { GitHubAuthHandler } from '../../../src/handlers/GitHubAuthHandler.js';
import type { PathService } from '../../../src/paths/PathService.js';
import { writeHandoffToken, handoffTokenPath } from '../../../src/security/oauthHelperTokenHandoff.js';

const { GitHubAuthHandler: GitHubAuthHandlerClass } = await import('../../../src/handlers/GitHubAuthHandler.js');

const IMPORT_FLOW_ID = '44444444-4444-4444-8444-444444444444';
const GITHUB_DEVICE_URL = 'https://github.com/login/device';
const AUTH_IN_PROGRESS_TEXT = 'Authentication In Progress';
const HELPER_STATE_FILE = 'oauth-helper-state.json';
const HELPER_RESULT_FILE = 'oauth-helper-result.json';
const HELPER_FILENAME = 'oauth-helper.mjs';
const HELPER_STUB_SOURCE = 'console.log("helper");';
const DOLLHOUSE_DIR = '.dollhouse';

/**
 * Creates a FileOperationsService mock that passes through to real file operations.
 * This is needed because some tests use withTempHome() which creates real temp files.
 */
function createFileOperationsMock(): jest.Mocked<FileOperationsService> {
  return {
    exists: jest.fn().mockImplementation(async (filePath: string) => {
      try {
        await fs.access(filePath);
        return true;
      } catch {
        return false;
      }
    }),
    createDirectory: jest.fn().mockImplementation(async (dirPath: string) => {
      await fs.mkdir(dirPath, { recursive: true });
    }),
    writeFile: jest.fn().mockImplementation(async (filePath: string, content: string) => {
      await fs.writeFile(filePath, content, 'utf-8');
    }),
    readFile: jest.fn().mockImplementation(async (filePath: string) => {
      return fs.readFile(filePath, 'utf-8');
    }),
    deleteFile: jest.fn().mockImplementation(async (filePath: string) => {
      try {
        await fs.unlink(filePath);
      } catch (error: unknown) {
        const code = error instanceof Error && 'code' in error
          ? (error as NodeJS.ErrnoException).code
          : undefined;
        if (code !== 'ENOENT') throw error;
      }
    }),
    // Add other methods that might be needed (returning defaults)
    readElementFile: jest.fn(),
    listDirectory: jest.fn(),
    renameFile: jest.fn(),
    stat: jest.fn(),
    resolvePath: jest.fn(),
    validatePath: jest.fn(),
    createFileExclusive: jest.fn()
  } as unknown as jest.Mocked<FileOperationsService>;
}

async function waitForFileRemoval(filePath: string, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fs.access(filePath);
    } catch {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for file removal: ${filePath}`);
}

describe('GitHubAuthHandler (DI)', () => {
  let authManager: jest.Mocked<GitHubAuthManager>;
  let configManager: jest.Mocked<ConfigManager>;
  let initService: jest.Mocked<InitializationService>;
  let indicatorService: jest.Mocked<PersonaIndicatorService>;
  let fileOperations: jest.Mocked<FileOperationsService>;
  let handler: GitHubAuthHandler;

  function handlerWithAuthDir(authDir: string): GitHubAuthHandler {
    const pathService = {
      getUserAuthDir: jest.fn().mockReturnValue(authDir)
    } as unknown as PathService;
    return new GitHubAuthHandlerClass(
      authManager,
      configManager,
      initService,
      indicatorService,
      fileOperations,
      pathService
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();

    authManager = {
      getAuthStatus: jest.fn(),
      initiateDeviceFlow: jest.fn(),
      formatAuthInstructions: jest.fn(),
      clearAuthentication: jest.fn(),
      resolveClientId: jest.fn(),
      importOAuthHelperToken: jest.fn(() => Promise.resolve())
    } as unknown as jest.Mocked<GitHubAuthManager>;
    authManager.formatAuthInstructions.mockImplementation((response: any) =>
      `Go to ${response?.verification_uri ?? GITHUB_DEVICE_URL} and enter code ${response?.user_code ?? ''}`
    );

    configManager = {
      initialize: jest.fn().mockResolvedValue(),
      getGitHubClientId: jest.fn(),
      setGitHubClientId: jest.fn().mockResolvedValue()
    } as unknown as jest.Mocked<ConfigManager>;

    initService = {
      ensureInitialized: jest.fn().mockResolvedValue()
    } as unknown as jest.Mocked<InitializationService>;

    indicatorService = {
      getPersonaIndicator: jest.fn().mockReturnValue('>>')
    } as unknown as jest.Mocked<PersonaIndicatorService>;

    fileOperations = createFileOperationsMock();

    handler = new GitHubAuthHandlerClass(authManager, configManager, initService, indicatorService, fileOperations);
  });

  it('skips an unreadable helper candidate and tries the next path', async () => {
    fileOperations.exists.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }))
      .mockResolvedValueOnce(true);
    const helper = await handler['findOAuthHelperPath']();
    expect(fileOperations.exists).toHaveBeenCalledTimes(2);
    expect(helper).toBe(fileOperations.exists.mock.calls[1][0]);
  });

  it('treats an unreadable diagnostic log as unavailable', async () => {
    fileOperations.exists.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    fileOperations.readFile.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));
    expect((await handler['checkOAuthHelperHealth']()).hasLog).toBe(false);
  });

  describe('setupGitHubAuth', () => {
    it('prefixes responses and ensures initialization when already connected', async () => {
      authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: true, username: 'tester' } as any);

      const result = await handler.setupGitHubAuth();

      expect(initService.ensureInitialized).toHaveBeenCalled();
      expect(result.content[0].text.startsWith('>>')).toBe(true);
      expect(result.content[0].text).toContain('Already Connected to GitHub');
    });

    it('returns configuration error when client ID is missing', async () => {
      authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false });
      authManager.initiateDeviceFlow.mockResolvedValue({
        device_code: 'device',
        user_code: 'ABCD',
        verification_uri: GITHUB_DEVICE_URL,
        expires_in: 900,
        interval: 5
      } as any);
      authManager.resolveClientId.mockResolvedValue(null);

      const result = await handler.setupGitHubAuth();

      expect(result.content[0].text).toContain('GitHub OAuth Configuration Error');
    });

    it('surfaces device-flow initiation errors', async () => {
      authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false });
      authManager.initiateDeviceFlow.mockRejectedValue(new Error('network boom'));

      const result = await handler.setupGitHubAuth();

      expect(result.content[0].text).toContain('Authentication Setup Failed');
      expect(result.content[0].text).toContain('network boom');
    });
  });

  describe('clearGitHubAuth', () => {
    it('delegates to auth manager and prefixes response', async () => {
      const response = await handler.clearGitHubAuth();

      expect(initService.ensureInitialized).toHaveBeenCalled();
      expect(authManager.clearAuthentication).toHaveBeenCalled();
      expect(response.content[0].text.startsWith('>>')).toBe(true);
      expect(response.content[0].text).toContain('GitHub Disconnected');
    });
  });

  describe('configureOAuth', () => {
    it('validates format before saving', async () => {
      const response = await handler.configureOAuth('invalid');

      expect(initService.ensureInitialized).toHaveBeenCalled();
      expect(configManager.initialize).toHaveBeenCalled();
      expect(response.content[0].text).toContain('Invalid Client ID Format');
    });

    it('reports current configuration when client_id omitted', async () => {
      authManager.resolveClientId.mockResolvedValue('Ov23li9gyNZP6m9aJ2EP1234');
      configManager.getGitHubClientId.mockReturnValue();

      const response = await handler.configureOAuth();

      expect(response.content[0].text).toContain('GitHub OAuth Configuration');
      expect(response.content[0].text).toContain('Using Default');
    });

    it('saves valid client id and confirms configuration', async () => {
      const validId = 'Ov23liABCDEFGHIJKLMN';

      const response = await handler.configureOAuth(validId);

      expect(configManager.setGitHubClientId).toHaveBeenCalledWith(validId);
      expect(response.content[0].text).toContain('Configured Successfully');
    });
  });

  describe('checkGitHubAuth', () => {
    it('reports connected status when authenticated', async () => {
      authManager.getAuthStatus.mockResolvedValue({
        isAuthenticated: true,
        username: 'tester',
        scopes: ['repo']
      } as any);
      const helperSpy = jest
        .spyOn(handler as any, 'checkOAuthHelperHealth')
        .mockResolvedValue({ exists: false });

      const response = await handler.checkGitHubAuth();

      expect(helperSpy).toHaveBeenCalled();
      expect(response.content[0].text).toContain('GitHub Connected');
      helperSpy.mockRestore();
    });

    it('reports active helper status when awaiting user action', async () => {
      authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false } as any);
      const helperSpy = jest.spyOn(handler as any, 'checkOAuthHelperHealth').mockResolvedValue({
        exists: true,
        isActive: true,
        expired: false,
        processAlive: true,
        hasLog: false,
        userCode: 'CODE1234',
        timeRemaining: 90
      });

      const response = await handler.checkGitHubAuth();

      expect(response.content[0].text).toContain(AUTH_IN_PROGRESS_TEXT);
      expect(response.content[0].text).toContain('CODE1234');
      helperSpy.mockRestore();
    });
  });

  describe('setupGitHubAuth helper orchestration', () => {
    it('does not publish a replacement flow when its stale result cannot be removed', async () => {
      const authDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-result-delete-failure-'));
      const scopedHandler = handlerWithAuthDir(authDir);
      const stateFile = path.join(authDir, HELPER_STATE_FILE);
      const resultFile = path.join(authDir, HELPER_RESULT_FILE);
      await fs.writeFile(resultFile, JSON.stringify({ status: 'failed', flowId: 'old-flow' }));
      fileOperations.deleteFile.mockRejectedValueOnce(
        Object.assign(new Error('result is busy'), { code: 'EBUSY' })
      );

      try {
        await expect((scopedHandler as any).prepareOAuthHelperState({
          user_code: 'NEW-FLOW',
          expires_in: 900
        }, 'new-flow')).rejects.toThrow('result is busy');
        await expect(fs.access(stateFile)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(fs.access(resultFile)).resolves.toBeUndefined();
      } finally {
        await fs.rm(authDir, { recursive: true, force: true });
      }
    });

    it('spawns helper and writes state file without persisting the device code', async () => {
      const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-home-'));
      const originalHome = process.env.HOME;
      const originalUserProfile = process.env.USERPROFILE;
      const originalOverride = process.env.DOLLHOUSE_HOME_DIR;
      process.env.HOME = tempHome;
      process.env.USERPROFILE = tempHome;
      process.env.DOLLHOUSE_HOME_DIR = tempHome;
      const helperPath = path.join(tempHome, HELPER_FILENAME);
      await fs.writeFile(helperPath, HELPER_STUB_SOURCE, 'utf-8');
      process.env.DOLLHOUSE_OAUTH_HELPER = helperPath;
      const staleResultFile = path.join(tempHome, DOLLHOUSE_DIR, '.auth', HELPER_RESULT_FILE);
      await fs.mkdir(path.dirname(staleResultFile), { recursive: true });
      await fs.writeFile(staleResultFile, JSON.stringify({ status: 'failed' }), 'utf-8');

      const unref = jest.fn();
      const spawnSpy = jest.spyOn(handler as any, 'spawnHelperProcess').mockReturnValue({
        pid: 4242,
        unref,
        once: jest.fn()
      } as any);

      authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false } as any);
      authManager.resolveClientId.mockResolvedValue('Ov23liClient');
      authManager.initiateDeviceFlow.mockResolvedValue({
        device_code: 'device-code',
        user_code: 'CODE-1234',
        verification_uri: GITHUB_DEVICE_URL,
        expires_in: 900,
        interval: 5
      } as any);

      const response = await handler.setupGitHubAuth();

      expect(response.content[0].text).toContain('CODE-1234');
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      expect(unref).toHaveBeenCalled();
      expect(String(spawnSpy.mock.calls[0][0])).toContain(HELPER_FILENAME);

      const stateFile = path.join(tempHome, DOLLHOUSE_DIR, '.auth', HELPER_STATE_FILE);
      const state = JSON.parse(await fs.readFile(stateFile, 'utf-8'));
      expect(state.deviceCode).toBeUndefined();
      expect(typeof state.flowId).toBe('string');
      expect(state.userCode).toBe('CODE-1234');
      await expect(fs.access(staleResultFile)).rejects.toMatchObject({ code: 'ENOENT' });

      await fs.rm(tempHome, { recursive: true, force: true });
      delete process.env.DOLLHOUSE_OAUTH_HELPER;
      process.env.HOME = originalHome;
      process.env.USERPROFILE = originalUserProfile;
      if (originalOverride) {
        process.env.DOLLHOUSE_HOME_DIR = originalOverride;
      } else {
        delete process.env.DOLLHOUSE_HOME_DIR;
      }
      spawnSpy.mockRestore();
    });

    it('preserves an early helper result without republishing state for the dead process', async () => {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-early-result-'));
      const authDir = path.join(tempRoot, 'auth');
      const helperPath = path.join(tempRoot, HELPER_FILENAME);
      const stateFile = path.join(authDir, HELPER_STATE_FILE);
      const resultFile = path.join(authDir, HELPER_RESULT_FILE);
      await fs.writeFile(helperPath, HELPER_STUB_SOURCE, 'utf-8');
      await fs.mkdir(authDir, { recursive: true });
      await fs.writeFile(resultFile, JSON.stringify({ status: 'failed', flowId: 'stale-flow' }), 'utf-8');

      const originalHelper = process.env.DOLLHOUSE_OAUTH_HELPER;
      process.env.DOLLHOUSE_OAUTH_HELPER = helperPath;
      const scopedHandler = handlerWithAuthDir(authDir);
      const unref = jest.fn();
      const spawnSpy = jest.spyOn(scopedHandler as any, 'spawnHelperProcess').mockImplementation(
        (_path: string, _response: unknown, _clientId: string, flowId: string) => {
          const preparedState = JSON.parse(fsSync.readFileSync(stateFile, 'utf-8')) as Record<string, unknown>;
          expect(preparedState.flowId).toBe(flowId);
          expect(preparedState.pid).toBeUndefined();
          expect(fsSync.existsSync(resultFile)).toBe(false);

          fsSync.writeFileSync(resultFile, JSON.stringify({
            status: 'failed',
            flowId,
            pid: 4242,
            errorCode: 'interrupted'
          }));
          fsSync.unlinkSync(stateFile);
          return { pid: 4242, unref, once: jest.fn() } as any;
        }
      );

      try {
        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false } as any);
        authManager.resolveClientId.mockResolvedValue('Ov23liClient');
        authManager.initiateDeviceFlow.mockResolvedValue({
          device_code: 'device-code',
          user_code: 'EARLY-1234',
          verification_uri: GITHUB_DEVICE_URL,
          expires_in: 900,
          interval: 5
        } as any);

        const response = await scopedHandler.setupGitHubAuth();

        expect(response.content[0].text).toContain('EARLY-1234');
        expect(unref).toHaveBeenCalledTimes(1);
        await expect(fs.access(stateFile)).rejects.toMatchObject({ code: 'ENOENT' });
        const terminalResult = JSON.parse(await fs.readFile(resultFile, 'utf-8')) as Record<string, unknown>;
        expect(terminalResult.status).toBe('failed');
        expect(terminalResult.errorCode).toBe('interrupted');
        expect(terminalResult.pid).toBe(4242);
      } finally {
        spawnSpy.mockRestore();
        if (originalHelper === undefined) delete process.env.DOLLHOUSE_OAUTH_HELPER;
        else process.env.DOLLHOUSE_OAUTH_HELPER = originalHelper;
        await fs.rm(tempRoot, { recursive: true, force: true });
      }
    });

    it('removes prepared state when spawning the helper fails', async () => {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-spawn-failure-state-'));
      const authDir = path.join(tempRoot, 'auth');
      const helperPath = path.join(tempRoot, HELPER_FILENAME);
      const stateFile = path.join(authDir, HELPER_STATE_FILE);
      await fs.writeFile(helperPath, HELPER_STUB_SOURCE, 'utf-8');

      const originalHelper = process.env.DOLLHOUSE_OAUTH_HELPER;
      process.env.DOLLHOUSE_OAUTH_HELPER = helperPath;
      const scopedHandler = handlerWithAuthDir(authDir);
      const spawnSpy = jest.spyOn(scopedHandler as any, 'spawnHelperProcess').mockImplementation(() => {
        throw Object.assign(new Error('spawn failed'), { code: 'ENOENT' });
      });

      try {
        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false } as any);
        authManager.resolveClientId.mockResolvedValue('Ov23liClient');
        authManager.initiateDeviceFlow.mockResolvedValue({
          device_code: 'device-code',
          user_code: 'FAILED-SPAWN',
          verification_uri: GITHUB_DEVICE_URL,
          expires_in: 900,
          interval: 5
        } as any);

        const response = await scopedHandler.setupGitHubAuth();

        expect(response.content[0].text).toContain('OAuth Helper Launch Failed');
        await expect(fs.access(stateFile)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        spawnSpy.mockRestore();
        if (originalHelper === undefined) delete process.env.DOLLHOUSE_OAUTH_HELPER;
        else process.env.DOLLHOUSE_OAUTH_HELPER = originalHelper;
        await fs.rm(tempRoot, { recursive: true, force: true });
      }
    });

    it.each([
      ['emits an asynchronous spawn error', 'error', [new Error('async spawn failure')]],
      ['exits', 'exit', [1, null]]
    ] as const)('removes prepared state when the helper %s before claiming it', async (_scenario, event, eventArgs) => {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-pre-claim-exit-'));
      const authDir = path.join(tempRoot, 'auth');
      const helperPath = path.join(tempRoot, HELPER_FILENAME);
      const stateFile = path.join(authDir, HELPER_STATE_FILE);
      await fs.writeFile(helperPath, HELPER_STUB_SOURCE, 'utf-8');

      const originalHelper = process.env.DOLLHOUSE_OAUTH_HELPER;
      process.env.DOLLHOUSE_OAUTH_HELPER = helperPath;
      const scopedHandler = handlerWithAuthDir(authDir);
      const listeners = new Map<string, (...args: unknown[]) => void>();
      const helper = {
        pid: 4242,
        unref: jest.fn(),
        once: jest.fn((event: string, listener: (...args: unknown[]) => void) => {
          listeners.set(event, listener);
          return helper;
        })
      };
      const spawnSpy = jest.spyOn(scopedHandler as any, 'spawnHelperProcess').mockReturnValue(helper as any);

      try {
        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false } as any);
        authManager.resolveClientId.mockResolvedValue('Ov23liClient');
        authManager.initiateDeviceFlow.mockResolvedValue({
          device_code: 'device-code',
          user_code: 'PRE-CLAIM-EXIT',
          verification_uri: GITHUB_DEVICE_URL,
          expires_in: 900,
          interval: 5
        } as any);

        const response = await scopedHandler.setupGitHubAuth();

        expect(response.content[0].text).toContain('PRE-CLAIM-EXIT');
        const preparedState = JSON.parse(await fs.readFile(stateFile, 'utf-8')) as Record<string, unknown>;
        expect(preparedState.flowId).toEqual(expect.any(String));
        expect(preparedState.pid).toBeUndefined();
        expect(listeners.has('error')).toBe(true);
        expect(listeners.has('exit')).toBe(true);

        listeners.get(event)?.(...eventArgs);

        await waitForFileRemoval(stateFile);
      } finally {
        spawnSpy.mockRestore();
        if (originalHelper === undefined) delete process.env.DOLLHOUSE_OAUTH_HELPER;
        else process.env.DOLLHOUSE_OAUTH_HELPER = originalHelper;
        await fs.rm(tempRoot, { recursive: true, force: true });
      }
    });

    it('preserves flow state after a matching successful helper exit so the handoff can be imported', async () => {
      const authDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-successful-exit-state-'));
      const scopedHandler = handlerWithAuthDir(authDir);
      const flowId = IMPORT_FLOW_ID;
      const stateFile = path.join(authDir, HELPER_STATE_FILE);
      const resultFile = path.join(authDir, HELPER_RESULT_FILE);

      try {
        await fs.writeFile(stateFile, JSON.stringify({ flowId, userCode: 'SUCCESSFUL-EXIT' }), 'utf-8');
        await fs.writeFile(resultFile, JSON.stringify({ status: 'success', flowId }), 'utf-8');

        await (scopedHandler as any).cleanupOAuthHelperStateAfterExit(flowId);

        await expect(fs.readFile(stateFile, 'utf-8')).resolves.toContain(flowId);
      } finally {
        await fs.rm(authDir, { recursive: true, force: true });
      }
    });

    it('writes OAuth helper state under each session auth dir when PathService is injected', async () => {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-user-state-'));
      const helperPath = path.join(tempRoot, HELPER_FILENAME);
      await fs.writeFile(helperPath, HELPER_STUB_SOURCE, 'utf-8');
      const originalHelper = process.env.DOLLHOUSE_OAUTH_HELPER;
      process.env.DOLLHOUSE_OAUTH_HELPER = helperPath;

      const aliceAuthDir = path.join(tempRoot, 'users', 'alice', 'auth');
      const bobAuthDir = path.join(tempRoot, 'users', 'bob', 'auth');
      const aliceHandler = handlerWithAuthDir(aliceAuthDir);
      const bobHandler = handlerWithAuthDir(bobAuthDir);
      const aliceSpawn = jest.spyOn(aliceHandler as any, 'spawnHelperProcess').mockReturnValue({
        pid: 1111,
        unref: jest.fn(),
        once: jest.fn()
      } as any);
      const bobSpawn = jest.spyOn(bobHandler as any, 'spawnHelperProcess').mockReturnValue({
        pid: 2222,
        unref: jest.fn(),
        once: jest.fn()
      } as any);

      try {
        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false } as any);
        authManager.resolveClientId.mockResolvedValue('Ov23liClient');
        authManager.initiateDeviceFlow
          .mockResolvedValueOnce({
            device_code: 'alice-device',
            user_code: 'ALICE-CODE',
            verification_uri: GITHUB_DEVICE_URL,
            expires_in: 900,
            interval: 5
          } as any)
          .mockResolvedValueOnce({
            device_code: 'bob-device',
            user_code: 'BOB-CODE',
            verification_uri: GITHUB_DEVICE_URL,
            expires_in: 900,
            interval: 5
          } as any);

        await aliceHandler.setupGitHubAuth();
        await bobHandler.setupGitHubAuth();

        const aliceState = JSON.parse(
          await fs.readFile(path.join(aliceAuthDir, HELPER_STATE_FILE), 'utf-8')
        );
        const bobState = JSON.parse(
          await fs.readFile(path.join(bobAuthDir, HELPER_STATE_FILE), 'utf-8')
        );

        expect(typeof aliceState.flowId).toBe('string');
        expect(aliceState.flowId.length).toBeGreaterThan(0);
        expect(aliceState.userCode).toBe('ALICE-CODE');
        expect(typeof bobState.flowId).toBe('string');
        expect(bobState.flowId.length).toBeGreaterThan(0);
        expect(bobState.userCode).toBe('BOB-CODE');
        expect(aliceSpawn).toHaveBeenCalledTimes(1);
        expect(bobSpawn).toHaveBeenCalledTimes(1);
      } finally {
        aliceSpawn.mockRestore();
        bobSpawn.mockRestore();
        if (originalHelper === undefined) delete process.env.DOLLHOUSE_OAUTH_HELPER;
        else process.env.DOLLHOUSE_OAUTH_HELPER = originalHelper;
        await fs.rm(tempRoot, { recursive: true, force: true });
      }
    });

  });

  describe('checkGitHubAuth helper states', () => {
    async function withTempHome(fn: (homeDir: string) => Promise<void>) {
      const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-health-'));
      const originalHome = process.env.HOME;
      const originalUserProfile = process.env.USERPROFILE;
      const originalOverride = process.env.DOLLHOUSE_HOME_DIR;
      process.env.HOME = tempHome;
      process.env.USERPROFILE = tempHome;
      process.env.DOLLHOUSE_HOME_DIR = tempHome;
      try {
        await fn(tempHome);
      } finally {
        process.env.HOME = originalHome;
        process.env.USERPROFILE = originalUserProfile;
        if (originalOverride) {
          process.env.DOLLHOUSE_HOME_DIR = originalOverride;
        } else {
          delete process.env.DOLLHOUSE_HOME_DIR;
        }
        await fs.rm(tempHome, { recursive: true, force: true });
      }
    }

    it('reports authentication in progress when helper state exists', async () => {
      await withTempHome(async (homeDir) => {
        const stateDir = path.join(homeDir, DOLLHOUSE_DIR, '.auth');
        await fs.mkdir(stateDir, { recursive: true });
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        await fs.writeFile(
          path.join(stateDir, HELPER_STATE_FILE),
          JSON.stringify({
            pid: 9999,
            userCode: 'STATE-9999',
            startTime: new Date().toISOString(),
            expiresAt
          }, null, 2),
          'utf-8'
        );

        const logPath = path.join(homeDir, DOLLHOUSE_DIR, 'oauth-helper.log');
        await fs.writeFile(logPath, 'INFO helper running', 'utf-8');

        const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => undefined as any);

        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false } as any);
        const response = await handler.checkGitHubAuth();

        expect(response.content[0].text).toContain(AUTH_IN_PROGRESS_TEXT);
        expect(response.content[0].text).toContain('STATE-9999');

        killSpy.mockRestore();
      });
    });

    it('reports expired helper status with log snippet', async () => {
      await withTempHome(async (homeDir) => {
        const stateDir = path.join(homeDir, DOLLHOUSE_DIR, '.auth');
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(
          path.join(stateDir, HELPER_STATE_FILE),
          JSON.stringify({
            pid: 5555,
            userCode: 'EXPIRED-1234',
            startTime: new Date(Date.now() - 3600_000).toISOString(),
            expiresAt: new Date(Date.now() - 60_000).toISOString()
          }, null, 2),
          'utf-8'
        );

        const logPath = path.join(homeDir, DOLLHOUSE_DIR, 'oauth-helper.log');
        await fs.writeFile(logPath, 'ERROR polling failed', 'utf-8');

        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false, hasToken: false } as any);
        const response = await handler.checkGitHubAuth();

        expect(response.content[0].text).toContain('Authentication Expired');
        expect(response.content[0].text).toContain('EXPIRED-1234');
        expect(response.content[0].text).toContain('ERROR polling failed');

        const diagnostics = await handler.getOAuthHelperStatus();
        const diagnosticsText = diagnostics.content[0].text;

        expect(diagnosticsText).toContain('Run `{ operation: "setup_github_auth" }` to try again.');
        expect(diagnosticsText).not.toContain('Run \nsetup_github_auth\n');
      });
    });

    it('formats crashed-helper diagnostics with inline setup command text', async () => {
      if (process.platform === 'win32') {
        return;
      }

      await withTempHome(async (homeDir) => {
        const stateDir = path.join(homeDir, DOLLHOUSE_DIR, '.auth');
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(
          path.join(stateDir, HELPER_STATE_FILE),
          JSON.stringify({
            pid: 9999,
            userCode: 'CRASHED-9999',
            startTime: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 120_000).toISOString()
          }, null, 2),
          'utf-8'
        );

        const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => {
          throw Object.assign(new Error('process not found'), { code: 'ESRCH' });
        });

        const diagnostics = await handler.getOAuthHelperStatus();
        const diagnosticsText = diagnostics.content[0].text;

        expect(diagnosticsText).toContain('Process appears to have stopped');
        expect(diagnosticsText).toContain('You may need to run `{ operation: "setup_github_auth" }` again.');
        expect(diagnosticsText).not.toContain('run \nsetup_github_auth\n');

        killSpy.mockRestore();
      });
    });

    it('reports terminal helper failure from result file without calling it active or crashed', async () => {
      await withTempHome(async (homeDir) => {
        const stateDir = path.join(homeDir, DOLLHOUSE_DIR, '.auth');
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(
          path.join(stateDir, HELPER_STATE_FILE),
          JSON.stringify({
            pid: 7777,
            userCode: 'FAILED-7777',
            startTime: new Date(Date.now() - 10_000).toISOString(),
            expiresAt: new Date(Date.now() + 120_000).toISOString()
          }, null, 2),
          'utf-8'
        );
        await fs.writeFile(
          path.join(stateDir, HELPER_RESULT_FILE),
          JSON.stringify({
            status: 'failed',
            attempts: 2,
            completedAt: new Date().toISOString(),
            errorCode: 'token_storage_failed',
            message: 'OAuth token could not be stored securely.'
          }, null, 2),
          'utf-8'
        );

        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false, hasToken: false } as any);

        const response = await handler.checkGitHubAuth();
        const text = response.content[0].text;

        expect(text).toContain('GitHub Authentication Failed');
        expect(text).toContain('OAuth token could not be stored securely.');
        expect(text).not.toContain(AUTH_IN_PROGRESS_TEXT);
        expect(text).not.toContain('may have crashed');

        const diagnostics = await handler.getOAuthHelperStatus();
        const diagnosticsText = diagnostics.content[0].text;

        expect(diagnosticsText).toContain('FAILED');
        expect(diagnosticsText).toContain('Attempts:** 2');
        expect(diagnosticsText).not.toContain('ACTIVE - Authentication in progress');
        expect(diagnosticsText).not.toContain('may have crashed');
      });
    });

    it('ignores a stale helper result from an older OAuth flow while a newer flow is active', async () => {
      await withTempHome(async (homeDir) => {
        const stateDir = path.join(homeDir, DOLLHOUSE_DIR, '.auth');
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(
          path.join(stateDir, HELPER_STATE_FILE),
          JSON.stringify({
            pid: 7777,
            flowId: 'new-flow',
            userCode: 'ACTIVE-7777',
            startTime: new Date(Date.now() - 10_000).toISOString(),
            expiresAt: new Date(Date.now() + 120_000).toISOString()
          }, null, 2),
          'utf-8'
        );
        await fs.writeFile(
          path.join(stateDir, HELPER_RESULT_FILE),
          JSON.stringify({
            status: 'failed',
            flowId: 'old-flow',
            pid: 1111,
            attempts: 3,
            completedAt: new Date().toISOString(),
            errorCode: 'expired_token',
            message: 'The previous GitHub authentication request expired.'
          }, null, 2),
          'utf-8'
        );

        const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => undefined as any);
        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false, hasToken: false } as any);

        const response = await handler.checkGitHubAuth();
        const text = response.content[0].text;

        expect(text).toContain(AUTH_IN_PROGRESS_TEXT);
        expect(text).toContain('ACTIVE-7777');
        expect(text).not.toContain('GitHub Authentication Failed');
        expect(text).not.toContain('previous GitHub authentication request expired');

        killSpy.mockRestore();
      });
    });

    it('ignores malformed helper result JSON without throwing or leaking raw content', async () => {
      await withTempHome(async (homeDir) => {
        const stateDir = path.join(homeDir, DOLLHOUSE_DIR, '.auth');
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(path.join(stateDir, HELPER_RESULT_FILE), '{not-json', 'utf-8');

        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false, hasToken: false } as any);

        const response = await handler.checkGitHubAuth();
        const text = response.content[0].text;

        expect(text).toContain('Not Connected to GitHub');
        expect(text).not.toContain('{not-json');
      });
    });

    it('ignores malformed helper state JSON without checking an invalid process id', async () => {
      await withTempHome(async (homeDir) => {
        const stateDir = path.join(homeDir, DOLLHOUSE_DIR, '.auth');
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(
          path.join(stateDir, HELPER_STATE_FILE),
          JSON.stringify({
            pid: -1,
            userCode: 'BAD-PID',
            startTime: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 120_000).toISOString()
          }),
          'utf-8'
        );

        const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => undefined as any);
        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false, hasToken: false } as any);

        const response = await handler.checkGitHubAuth();
        const text = response.content[0].text;

        expect(text).toContain('Not Connected to GitHub');
        expect(text).not.toContain('BAD-PID');
        expect(killSpy).not.toHaveBeenCalled();

        killSpy.mockRestore();
      });
    });

    it('treats EPERM during helper process checks as alive', async () => {
      await withTempHome(async (homeDir) => {
        const stateDir = path.join(homeDir, DOLLHOUSE_DIR, '.auth');
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(
          path.join(stateDir, HELPER_STATE_FILE),
          JSON.stringify({
            pid: 9999,
            userCode: 'EPERM-9999',
            startTime: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 120_000).toISOString()
          }, null, 2),
          'utf-8'
        );

        const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => {
          throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
        });

        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false } as any);
        const response = await handler.checkGitHubAuth();

        expect(response.content[0].text).toContain(AUTH_IN_PROGRESS_TEXT);
        expect(response.content[0].text).toContain('Process Status:** ✅ Running');

        killSpy.mockRestore();
      });
    });

    it('sanitizes helper result messages before rendering them', async () => {
      await withTempHome(async (homeDir) => {
        const stateDir = path.join(homeDir, DOLLHOUSE_DIR, '.auth');
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(
          path.join(stateDir, HELPER_STATE_FILE),
          JSON.stringify({
            pid: 8888,
            userCode: 'FAILED-8888',
            startTime: new Date(Date.now() - 10_000).toISOString(),
            expiresAt: new Date(Date.now() + 120_000).toISOString()
          }, null, 2),
          'utf-8'
        );
        await fs.writeFile(
          path.join(stateDir, HELPER_RESULT_FILE),
          JSON.stringify({
            status: 'failed',
            attempts: 1,
            completedAt: new Date().toISOString(),
            errorCode: 'fatal_error',
            message: `Bad\u0000message ${'x'.repeat(700)}`
          }, null, 2),
          'utf-8'
        );

        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false, hasToken: false } as any);

        const response = await handler.checkGitHubAuth();
        const text = response.content[0].text;

        expect(text).toContain('Bad message');
        expect(text).not.toContain('\u0000');
        expect(text).not.toContain('x'.repeat(600));
      });
    });

    it('removes stale plaintext pending-token fallback files before reporting disconnected status', async () => {
      await withTempHome(async (homeDir) => {
        const stateDir = path.join(homeDir, DOLLHOUSE_DIR, '.auth');
        const pendingToken = path.join(stateDir, 'pending_token.txt');
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(pendingToken, 'gho_stale_plaintext_token_from_old_flow', { mode: 0o600 });

        authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false, hasToken: false } as any);

        const response = await handler.checkGitHubAuth();
        const text = response.content[0].text;

        expect(text).toContain('Not Connected to GitHub');
        expect(text).toContain('stale plaintext OAuth fallback file from an earlier failed flow was removed');
        await expect(fs.access(pendingToken)).rejects.toMatchObject({ code: 'ENOENT' });
      });
    });
  });

  describe('importCompletedOAuthHandoff (server-side #2334 handoff import)', () => {
    let authDir: string;
    let importHandler: GitHubAuthHandler;
    let originalSecret: string | undefined;
    const TOKEN = 'gho_server_import_token_1234567890';

    beforeEach(async () => {
      authDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oauth-import-'));
      importHandler = handlerWithAuthDir(authDir);
      originalSecret = process.env.DOLLHOUSE_TOKEN_SECRET;
      process.env.DOLLHOUSE_TOKEN_SECRET = 'handler-import-test-secret';
      authManager.getAuthStatus.mockResolvedValue({ isAuthenticated: false, hasToken: false } as any);
    });

    afterEach(async () => {
      if (originalSecret === undefined) delete process.env.DOLLHOUSE_TOKEN_SECRET;
      else process.env.DOLLHOUSE_TOKEN_SECRET = originalSecret;
      await fs.rm(authDir, { recursive: true, force: true });
    });

    async function seedState(flowId: string) {
      await fs.writeFile(
        path.join(authDir, HELPER_STATE_FILE),
        JSON.stringify({ pid: 4321, flowId, userCode: 'AB-CD', startTime: new Date().toISOString(), expiresAt: new Date(Date.now() + 120_000).toISOString() }),
        'utf-8'
      );
    }
    async function seedSuccessResult(flowId: string) {
      await fs.writeFile(
        path.join(authDir, HELPER_RESULT_FILE),
        JSON.stringify({ status: 'success', flowId, attempts: 1, completedAt: new Date().toISOString() }),
        'utf-8'
      );
    }

    it('imports the handoff token via the session store and cleans up when result matches state', async () => {
      await writeHandoffToken(authDir, IMPORT_FLOW_ID, TOKEN);
      await seedState(IMPORT_FLOW_ID);
      await seedSuccessResult(IMPORT_FLOW_ID);

      await importHandler.checkGitHubAuth();

      expect(authManager.importOAuthHelperToken).toHaveBeenCalledWith(TOKEN);
      // Handoff, result, and state removed after a verified import.
      await expect(fs.access(handoffTokenPath(authDir, IMPORT_FLOW_ID))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(path.join(authDir, HELPER_RESULT_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.access(path.join(authDir, HELPER_STATE_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('does NOT import when the result flowId does not match the state (stale/foreign flow)', async () => {
      await writeHandoffToken(authDir, IMPORT_FLOW_ID, TOKEN);
      await seedState(IMPORT_FLOW_ID);
      await seedSuccessResult('99999999-9999-4999-8999-999999999999');

      await importHandler.checkGitHubAuth();

      expect(authManager.importOAuthHelperToken).not.toHaveBeenCalled();
      // The correct flow's handoff is left intact.
      await expect(fs.access(handoffTokenPath(authDir, IMPORT_FLOW_ID))).resolves.toBeUndefined();
    });

    it('does not import when there is no terminal success result', async () => {
      await writeHandoffToken(authDir, IMPORT_FLOW_ID, TOKEN);
      await seedState(IMPORT_FLOW_ID);
      // No result file written.

      await importHandler.checkGitHubAuth();

      expect(authManager.importOAuthHelperToken).not.toHaveBeenCalled();
    });
  });
});
