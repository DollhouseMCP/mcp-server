import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { httpLayoutFixture } from '../../../helpers/httpLayoutFixture.js';
import { env } from '../../../../src/config/env.js';
import { StorageServiceRegistrar } from '../../../../src/di/registrars/StorageServiceRegistrar.js';
import type { DiContainerFacade } from '../../../../src/di/DiContainerFacade.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { TOKEN_FILE_NAME } from '../../../../src/security/tokenStores/FileTokenStore.js';

let f: Awaited<ReturnType<typeof httpLayoutFixture>>;
beforeEach(async () => { f = await httpLayoutFixture(); });
afterEach(async () => { jest.restoreAllMocks(); await f.dispose(); });
it('detects a flat token in a database per-user layout without changing auth files', async () => {
  const auth = path.join(f.legacy, '.auth'); await mkdir(auth, { recursive: true });
  const token = path.join(auth, TOKEN_FILE_NAME); await writeFile(token, 'encrypted fixture');
  env.DOLLHOUSE_STORAGE_BACKEND = 'database';
  const { instance } = await f.start(); instance.register('BootstrappedUserId', () => 'alice');
  const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
  const registrar = new StorageServiceRegistrar() as unknown as { detectLegacyFilesystemToken(container: DiContainerFacade): Promise<void> };
  await registrar.detectLegacyFilesystemToken(instance);
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ source: 'StorageServiceRegistrar.detectLegacyFilesystemToken', severity: 'HIGH' }));
  expect(await readFile(token, 'utf8')).toBe('encrypted fixture');
});

it.each(['flat', 'per-user'] as const)('detects the other token when the %s probe has a regular-file parent', async broken => {
  await mkdir(f.legacy); env.DOLLHOUSE_STORAGE_BACKEND = 'database';
  const { instance, paths } = await f.start(); instance.register('BootstrappedUserId', () => 'alice');
  const flat = path.join(f.legacy, '.auth'), perUser = paths.getUserAuthDir('alice');
  const unavailable = broken === 'flat' ? flat : perUser, available = broken === 'flat' ? perUser : flat;
  await mkdir(path.dirname(unavailable), { recursive: true }); await writeFile(unavailable, 'not a directory');
  await mkdir(available, { recursive: true }); await writeFile(path.join(available, TOKEN_FILE_NAME), 'token');
  const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
  await (new StorageServiceRegistrar() as unknown as { detectLegacyFilesystemToken(container: DiContainerFacade): Promise<void> }).detectLegacyFilesystemToken(instance);
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ source: 'StorageServiceRegistrar.detectLegacyFilesystemToken', severity: 'HIGH' }));
});
it.each([false, true])('checks the per-user token without an anchor method (resolver registered: %s)', async registered => {
  const instance = f.container(), auth = path.join(f.home, 'user-auth');
  await mkdir(auth); await writeFile(path.join(auth, TOKEN_FILE_NAME), 'token');
  instance.register('PathService', () => ({ getUserAuthDir: () => auth }));
  instance.register('BootstrappedUserId', () => 'alice');
  if (registered) instance.register('UserPathResolver', () => ({}));
  const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
  await (new StorageServiceRegistrar() as unknown as { detectLegacyFilesystemToken(container: DiContainerFacade): Promise<void> }).detectLegacyFilesystemToken(instance);
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ severity: 'HIGH' }));
});
