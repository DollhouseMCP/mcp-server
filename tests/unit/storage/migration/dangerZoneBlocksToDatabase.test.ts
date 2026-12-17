import { afterEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import type { BlockMutation } from '../../../../src/state/IDangerZoneBlockStore.js';

const persisted = new Map<string, Record<string, unknown>>();
const apply = jest.fn(async (user: string, mutation: BlockMutation) => {
  const blocks = persisted.get(user) ?? {};
  if (mutation.kind === 'put') blocks[mutation.name] = mutation.block;
  persisted.set(user, blocks);
  return true;
});
jest.unstable_mockModule('../../../../src/state/DatabaseDangerZoneBlockStore.js', () => ({
  DatabaseDangerZoneBlockStore: class {
    constructor(_db: unknown, private readonly user: string) {}
    apply(mutation: BlockMutation) { return apply(this.user, mutation); }
  },
}));
const userIds: string[] = [];
const receipts: unknown[] = [];
const listUsers = jest.fn(async () => userIds.map(id => ({ id })));
jest.unstable_mockModule('../../../../src/database/rls.js', () => ({
  withUserRead: async () => { throw new Error('Unexpected database read in migration fixture'); },
  withUserContext: async (_db: unknown, _user: string, callback: (tx: unknown) => Promise<unknown>) => callback({
    select: () => ({ from: () => ({ where: () => ({ limit: async () => receipts }) }) }),
    insert: () => ({ values: async (value: unknown) => { receipts.push(value); } }),
  }),
}));
jest.unstable_mockModule('../../../../src/database/admin.js', () => ({
  withSystemContext: async (_db: unknown, callback: (tx: unknown) => Promise<unknown>) => callback({
    execute: async () => [], select: () => ({ from: listUsers }),
  }),
}));
const { runDangerZoneBlocksToDatabaseMigration } = await import('../../../../src/storage/migration/dangerZoneBlocksToDatabase.js');
const { DangerZoneEnforcer } = await import('../../../../src/security/DangerZoneEnforcer.js');
const { SecurityMonitor } = await import('../../../../src/security/securityMonitor.js');
const { logger } = await import('../../../../src/utils/logger.js');
const { CANARY_USER_UUID } = await import('../../../../src/database/internalUsers.js');
const { env } = await import('../../../../src/config/env.js');
const { DollhouseContainer } = await import('../../../../src/di/Container.js');
const { bootstrapWebContainer } = await import('../../../../src/index.js');
const roots: string[] = [];
afterEach(async () => {
  jest.restoreAllMocks(); apply.mockClear(); persisted.clear(); userIds.splice(0); receipts.splice(0);
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});
async function fixture(layout: 'flat' | 'per-user' = 'per-user') {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'block-import-')); roots.push(root);
  const userId = randomUUID(); userIds.push(userId, CANARY_USER_UUID);
  const legacyRoot = path.join(root, 'legacy'), anchor = path.join(root, 'portfolio');
  const rootFile = path.join(legacyRoot, 'security', 'blocked-agents.json');
  const flatFile = path.join(anchor, 'security', 'blocked-agents.json');
  const database = { execute: async () => [], transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(database) } as unknown as DatabaseInstance;
  const options = { database, systemDatabase: database, userId, legacyRoot,
    pathResolver: { getLayout: () => layout, getDecisionReason: () => layout === 'flat' ? 'legacy' as const : 'database' as const, getAnchorRoot: () => anchor, getUserSecurityDir: () => path.dirname(flatFile) } };
  return { root, rootFile, flatFile, anchor, userId, options };
}
async function write(filename: string, blocks: Record<string, unknown> = { agent: { reason: 'Review', blockedAt: 'invalid', verificationId: 'code', requiresAdmin: true } }) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, JSON.stringify({ version: 1, blocks }), { mode: 0o600 });
}
it('imports root state once for the sole non-internal user and retains private evidence', async () => {
  const f = await fixture(); await write(f.rootFile);
  const info = jest.spyOn(logger, 'info');
  await runDangerZoneBlocksToDatabaseMigration(f.options);
  expect(persisted.get(f.userId)).toEqual({ agent: { reason: 'Review', blockedAt: 'invalid', verificationId: 'code', requiresAdmin: true } });
  const files = await fs.readdir(path.dirname(f.rootFile));
  expect(files).toHaveLength(1); expect(files[0]).toMatch(/^blocked-agents.json.imported-/);
  expect(info).toHaveBeenCalledWith('Legacy block state imported', { userId: f.userId, sourcePath: f.rootFile, count: 1, agentNames: ['agent'] });
  await runDangerZoneBlocksToDatabaseMigration(f.options);
  expect(apply).toHaveBeenCalledTimes(1);
});
it('imports per-user files and reports unknown or non-UUID directories', async () => {
  const f = await fixture(), other = randomUUID(); userIds.push(other);
  const filename = (id: string) => path.join(f.anchor, 'users', id, 'security', 'blocked-agents.json');
  await Promise.all([write(filename(other)), write(filename(randomUUID())), write(filename('unknown'))]);
  const warn = jest.spyOn(logger, 'warn');
  await runDangerZoneBlocksToDatabaseMigration(f.options);
  expect([...persisted.keys()]).toEqual([other]);
  expect(warn.mock.calls.filter(([message]) => message === 'Legacy block directory has no known user')).toHaveLength(2);
});
it.each(['root', 'flat'] as const)('retains an unattributed %s file without importing rows', async kind => {
  const f = await fixture('flat'); userIds.push(randomUUID());
  const filename = kind === 'root' ? f.rootFile : f.flatFile; await write(filename);
  const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
  await runDangerZoneBlocksToDatabaseMigration(f.options);
  expect(apply).not.toHaveBeenCalled();
  expect((await fs.readdir(path.dirname(filename)))[0]).toMatch(/\.unattributed-/);
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ severity: 'HIGH', additionalData: expect.objectContaining({ writerCount: 2 }) }));
});
it('imports a distinct flat file for a single user', async () => {
  const f = await fixture('flat'); await write(f.flatFile);
  await runDangerZoneBlocksToDatabaseMigration(f.options); expect(persisted.has(f.userId)).toBe(true);
});
it('does nothing when no legacy file exists', async () => {
  const f = await fixture(); await runDangerZoneBlocksToDatabaseMigration(f.options);
  expect(apply).not.toHaveBeenCalled();
});
it('retains a committed import after a rename failure without repeating puts', async () => {
  const f = await fixture(); await write(f.rootFile);
  jest.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('Rename unavailable'));
  await expect(runDangerZoneBlocksToDatabaseMigration(f.options)).rejects.toThrow(f.rootFile);
  persisted.set(f.userId, { agent: { reason: 'Newer review', blockedAt: '2099-01-01' } });
  const info = jest.spyOn(logger, 'info');
  const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
  await runDangerZoneBlocksToDatabaseMigration(f.options);
  expect(persisted.get(f.userId)).toEqual({ agent: { reason: 'Newer review', blockedAt: '2099-01-01' } });
  expect(apply).toHaveBeenCalledTimes(1);
  expect(info).not.toHaveBeenCalledWith('Legacy block state imported', expect.anything());
  expect(events).not.toHaveBeenCalledWith(expect.objectContaining({ details: 'Legacy block state imported' }));
});
it('preserves malformed entries for administrative handling', async () => {
  const f = await fixture(); await write(f.rootFile, { agent: null });
  await runDangerZoneBlocksToDatabaseMigration(f.options);
  const enforcer = new DangerZoneEnforcer({ location: 'test', load: async () => ({ status: 'loaded', value: persisted.get(f.userId)! }),
    apply: async () => true, reset: async () => '' });
  expect(await enforcer.check('agent')).toMatchObject({ blocked: true });
  expect(await enforcer.unblock('agent')).toBe(false);
  expect(persisted.get(f.userId)).toEqual({ agent: null });
});
it.each(['invalid', 'version', 'shape', 'oversized', 'unreadable'])('refuses %s source without changing its bytes', async kind => {
  const f = await fixture(); await write(f.rootFile);
  if (kind === 'invalid') await fs.writeFile(f.rootFile, '{');
  if (kind === 'version') await fs.writeFile(f.rootFile, '{"version":2,"blocks":{}}');
  if (kind === 'shape') await fs.writeFile(f.rootFile, '{"version":1,"blocks":[]}');
  if (kind === 'oversized') await fs.writeFile(f.rootFile, ' '.repeat(10 * 1024 * 1024 + 1));
  const before = await fs.readFile(f.rootFile);
  if (kind === 'unreadable') jest.spyOn(fs, 'open').mockRejectedValueOnce(new Error('Read unavailable'));
  await expect(runDangerZoneBlocksToDatabaseMigration(f.options)).rejects.toThrow(f.rootFile);
  expect(await fs.readFile(f.rootFile)).toEqual(before); expect(apply).not.toHaveBeenCalled();
});
it('refuses web bootstrap for an invalid attributable snapshot', async () => {
  const f = await fixture(); await write(f.rootFile); await fs.writeFile(f.rootFile, '{');
  const backend = env.DOLLHOUSE_STORAGE_BACKEND;
  env.DOLLHOUSE_STORAGE_BACKEND = 'database';
  jest.spyOn(DollhouseContainer.prototype, 'preparePortfolio').mockImplementation(() => runDangerZoneBlocksToDatabaseMigration(f.options));
  const handlers = jest.spyOn(DollhouseContainer.prototype, 'bootstrapHandlers');
  try {
    await expect(bootstrapWebContainer()).rejects.toThrow(f.rootFile);
    expect(handlers).not.toHaveBeenCalled();
    expect(await fs.readFile(f.rootFile, 'utf8')).toBe('{');
  } finally { env.DOLLHOUSE_STORAGE_BACKEND = backend; }
});

const describePosix = process.platform === 'win32' ? describe.skip : describe;
describePosix('legacy source filesystem properties', () => {
  it('retains evidence with private mode bits', async () => {
    const f = await fixture(); await write(f.rootFile);
    await runDangerZoneBlocksToDatabaseMigration(f.options);
    const [name] = await fs.readdir(path.dirname(f.rootFile));
    expect((await fs.stat(path.join(path.dirname(f.rootFile), name))).mode & 0o777).toBe(0o600);
  });
  it.each(['symlink', 'hardlink'])('refuses a %s source without changing its bytes', async kind => {
    const f = await fixture(); await write(f.rootFile);
    const target = path.join(f.root, 'target'); await fs.rename(f.rootFile, target);
    if (kind === 'symlink') await fs.symlink(target, f.rootFile); else await fs.link(target, f.rootFile);
    const before = await fs.readFile(f.rootFile);
    await expect(runDangerZoneBlocksToDatabaseMigration(f.options)).rejects.toThrow(f.rootFile);
    expect(await fs.readFile(f.rootFile)).toEqual(before); expect(apply).not.toHaveBeenCalled();
  });
});
it('compares canonical source and parent paths when the filesystem expands an alias', async () => {
  const f = await fixture(); await write(f.rootFile);
  jest.spyOn(fs, 'realpath').mockImplementation(async filename => path.join(f.root, 'canonical', path.relative(f.root, String(filename))));
  await runDangerZoneBlocksToDatabaseMigration(f.options);
  expect(persisted.has(f.userId)).toBe(true);
});

it.each([{ 'invalid/name': null }, { agent: null, ' agent ': null }])('refuses invalid snapshot names before import', async blocks => {
  const f = await fixture(); await write(f.rootFile, blocks);
  const before = await fs.readFile(f.rootFile);
  const { DangerZoneBlockMigrationError } = await import('../../../../src/storage/migration/DangerZoneBlockMigrationError.js');
  await expect(runDangerZoneBlocksToDatabaseMigration(f.options)).rejects.toBeInstanceOf(DangerZoneBlockMigrationError);
  expect(await fs.readFile(f.rootFile)).toEqual(before);
  expect(apply).not.toHaveBeenCalled(); expect(receipts).toEqual([]);
});

async function failed(options: Parameters<typeof runDangerZoneBlocksToDatabaseMigration>[0], location: string, reason: string, cause?: Error) {
  const logs = jest.spyOn(logger, 'error');
  const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
  const error = await runDangerZoneBlocksToDatabaseMigration(options).catch(value => value as Error);
  expect(error).toBeInstanceOf(Error);
  const failure = error as Error;
  expect(failure.message).toContain(location);
  expect(failure.message).toContain(reason);
  expect(failure.message).toContain('then restart');
  expect(failure.message).toContain('docs/security/architecture.md (Blocked-agent persistence)');
  expect(failure.cause).toBeDefined();
  if (cause) expect(failure.cause).toBe(cause);
  expect(logs).toHaveBeenCalledTimes(1);
  expect(logs).toHaveBeenCalledWith('Legacy block state import failed', expect.objectContaining({ reason: expect.stringContaining(reason) }));
  const failures = events.mock.calls.filter(([event]) => event.details === 'Legacy block state import failed');
  expect(failures).toHaveLength(1);
  expect(failures[0][0]).toMatchObject({ type: 'DANGER_ZONE_OPERATION', severity: 'HIGH' });
  const printed = '[DollhouseMCP] Server startup failed: ' + failure.message;
  expect(printed).toContain(reason);
  expect(printed).toContain('then restart');
  expect(printed).not.toContain('private-credential');
  expect(JSON.stringify(logs.mock.calls)).not.toContain('private-credential');
  expect(JSON.stringify(failures)).not.toContain('private-credential');
  return failure;
}
describe('actionable import failures', () => {
  it.each([
    ['{private-credential', 'invalid JSON'],
    ['{"version":2,"blocks":{}}', 'unsupportedVersion'],
    ['{"version":1,"blocks":[]}', 'Invalid block snapshot'],
    ['{"version":1,"blocks":{"../bad":null}}', 'restore: Agent name contains invalid characters'],
    ['{"version":1,"blocks":{"agent":null," agent ":null}}', 'Duplicate persisted agent name'],
    [' '.repeat(10 * 1024 * 1024 + 1), 'Block snapshot exceeds size limit'],
  ])('classifies snapshot failure %#', async (content, reason) => {
    const f = await fixture(); await write(f.rootFile); await fs.writeFile(f.rootFile, content);
    await failed(f.options, f.rootFile, reason);
    expect(await fs.readFile(f.rootFile, 'utf8')).toBe(content);
  });
  it.each(['open', 'lstat', 'chmod', 'rename'] as const)('classifies %s errors and preserves their cause', async operation => {
    const f = await fixture('flat'); await write(f.rootFile);
    const cause = Object.assign(new Error('private-credential'), { code: 'EACCES' });
    jest.spyOn(fs, operation).mockRejectedValueOnce(cause);
    const reasons = { open: 'could not read', lstat: 'could not inspect', chmod: 'could not set permissions', rename: 'could not rename the imported file' };
    const error = await failed(f.options, f.rootFile, reasons[operation], cause);
    expect(error.message).toContain('EACCES');
    if (operation === 'rename' || operation === 'chmod') {
      expect(error.message).toContain('The import itself was recorded');
      expect(error.message).toContain('retry only the retention rename');
    }
  });
  it.each(['retention', 'chmod', 'rename'] as const)('gives the set-aside remedy for an unattributed %s failure', async stage => {
    const f = await fixture('flat'); userIds.push(randomUUID()); await write(f.rootFile);
    const cause = Object.assign(new Error('Retention unavailable'), { code: 'EACCES' });
    if (stage === 'retention') {
      const inspect = await fs.lstat(f.rootFile);
      jest.spyOn(fs, 'lstat').mockResolvedValueOnce(inspect).mockRejectedValueOnce(cause);
    } else {
      jest.spyOn(fs, stage).mockRejectedValueOnce(cause);
    }
    const reasons = { retention: 'could not inspect the file before retention', chmod: 'could not set permissions', rename: 'could not rename the unattributed file' };
    const error = await failed(f.options, f.rootFile, reasons[stage], cause);
    expect(error.message).toContain('could not set this file aside for review because it cannot be attributed to a single user');
    expect(error.message).toContain('Preserve the file, check permissions on the security directory, then restart.');
    expect(error.message).not.toContain('could not be imported');
    expect(error.message).not.toContain('The import itself was recorded');
    expect(apply).not.toHaveBeenCalled();
  });
  it('keeps the recorded-import remedy for a retention inspection failure', async () => {
    const f = await fixture('flat'); await write(f.rootFile);
    const cause = Object.assign(new Error('Retention unavailable'), { code: 'EACCES' });
    const inspect = await fs.lstat(f.rootFile);
    jest.spyOn(fs, 'lstat').mockResolvedValueOnce(inspect).mockRejectedValueOnce(cause);
    const error = await failed(f.options, f.rootFile, 'could not inspect the file before retention', cause);
    expect(receipts).toHaveLength(1);
    expect(error.message).toContain('The import itself was recorded');
    expect(error.message).toContain('retry only the retention rename');
    expect(error.message).not.toContain('could not set this file aside');
  });
  it('classifies database errors without displaying their raw text', async () => {
    const f = await fixture(); await write(f.rootFile);
    const cause = Object.assign(new Error('postgres://private-credential@localhost/database'), { code: '08006' });
    jest.spyOn(f.options.database, 'transaction').mockRejectedValueOnce(cause);
    const error = await failed(f.options, f.rootFile, 'database error during import', cause);
    expect(error.message).toContain('08006');
  });
  it('classifies a user-list failure without requiring a source path', async () => {
    const f = await fixture();
    const cause = new Error('private-credential');
    listUsers.mockRejectedValueOnce(cause);
    await failed(f.options, 'listing users', 'could not list users', cause);
  });
  it('classifies a users-directory failure', async () => {
    const f = await fixture(); await fs.mkdir(path.join(f.anchor, 'users'), { recursive: true });
    const cause = Object.assign(new Error('private-credential'), { code: 'EACCES' });
    jest.spyOn(fs, 'readdir').mockRejectedValueOnce(cause);
    await failed(f.options, path.join(f.anchor, 'users'), 'could not list the users directory', cause);
  });
  it('classifies a file changed after import and preserves the source', async () => {
    const f = await fixture(); await write(f.rootFile);
    apply.mockImplementationOnce(async () => { await fs.appendFile(f.rootFile, ' '); return true; });
    await failed(f.options, f.rootFile, 'file changed during import');
    expect(await fs.stat(f.rootFile)).toBeDefined();
  });
  describePosix('linked sources', () => {
    it.each(['symlink', 'link'] as const)('classifies a %s', async operation => {
      const f = await fixture(); await write(f.rootFile);
      const target = path.join(f.root, 'target.json');
      await fs.rename(f.rootFile, target);
      await fs[operation](target, f.rootFile);
      await failed(f.options, f.rootFile, 'file is not a regular, singly linked file');
    });
  });
});

it('imports the anchor flat source alongside per-user sources with shared ownership rules', async () => {
  const f = await fixture(), other = randomUUID(); userIds.push(other);
  const known = path.join(f.anchor, 'users', other, 'security', 'blocked-agents.json');
  const unknown = path.join(f.anchor, 'users', randomUUID(), 'security', 'blocked-agents.json');
  await Promise.all([write(f.flatFile), write(known), write(unknown)]);
  await runDangerZoneBlocksToDatabaseMigration(f.options);
  expect([...persisted.keys()]).toEqual([other]);
  expect((await fs.readdir(path.dirname(f.flatFile))).some(name => name.includes('.unattributed-'))).toBe(true);
  expect(await fs.readFile(unknown, 'utf8')).toContain('agent');
});
it('inspects a shared source once through two real-path spellings', async () => {
  const f = await fixture(); await write(f.rootFile);
  const alias = path.join(f.root, 'historical-alias');
  await fs.symlink(f.options.legacyRoot, alias, 'junction');
  f.options.pathResolver.getAnchorRoot = () => alias;
  const inspect = jest.spyOn(fs, 'lstat');
  await runDangerZoneBlocksToDatabaseMigration(f.options);
  const sources = inspect.mock.calls.filter(([filename]) => path.basename(String(filename)) === 'blocked-agents.json');
  // The one source is inspected at discovery and rechecked before archival.
  expect(sources.map(([filename]) => filename)).toEqual([f.rootFile, f.rootFile]);
  expect(apply).toHaveBeenCalledTimes(1); expect(receipts).toHaveLength(1);
});
it('leaves an independent recorded root source untouched', async () => {
  const f = await fixture(); await write(f.flatFile);
  const { LegacyDetectingPathResolver, PORTFOLIO_LAYOUT_MARKER_FILENAME } = await import('../../../../src/paths/LegacyDetectingPathResolver.js');
  await fs.writeFile(path.join(f.anchor, PORTFOLIO_LAYOUT_MARKER_FILENAME), 'fixture');
  const resolver = await LegacyDetectingPathResolver.detect({ legacyRoot: f.options.legacyRoot, portfolioRoot: f.anchor, databaseStorage: true });
  expect(resolver.getDecisionReason()).toBe('recorded');
  const before = await fs.readFile(f.flatFile);
  const inspect = jest.spyOn(fs, 'lstat');
  await runDangerZoneBlocksToDatabaseMigration({ ...f.options, pathResolver: resolver });
  expect(apply).not.toHaveBeenCalled();
  expect(inspect.mock.calls.map(([filename]) => filename)).not.toContain(f.flatFile);
  expect(await fs.readFile(f.flatFile)).toEqual(before);
  expect(await fs.readdir(path.dirname(f.flatFile))).toEqual(['blocked-agents.json']);
});
it('imports an anchor flat source on a custom-home per-user layout', async () => {
  const f = await fixture(); await write(f.flatFile);
  await runDangerZoneBlocksToDatabaseMigration(f.options);
  expect(persisted.has(f.userId)).toBe(true);
});

async function detectedFixture(reason: 'database' | 'recorded' = 'database') {
  const f = await fixture(); await fs.mkdir(f.anchor, { recursive: true });
  const { LegacyDetectingPathResolver, PORTFOLIO_LAYOUT_MARKER_FILENAME } = await import('../../../../src/paths/LegacyDetectingPathResolver.js');
  if (reason === 'recorded') await fs.writeFile(path.join(f.anchor, PORTFOLIO_LAYOUT_MARKER_FILENAME), 'fixture');
  const resolver = await LegacyDetectingPathResolver.detect({
    legacyRoot: reason === 'database' ? f.anchor : f.options.legacyRoot,
    portfolioRoot: reason === 'database' ? path.join(f.root, 'independent') : f.anchor,
    databaseStorage: true,
  });
  expect(resolver.getDecisionReason()).toBe(reason);
  return { ...f, options: { ...f.options, pathResolver: resolver } };
}
it.each(['users', 'user', 'security'] as const)('skips a regular %s entry on the database route and imports the legacy source', async component => {
  const f = await detectedFixture(); await write(f.flatFile);
  const users = path.join(f.anchor, 'users'), user = path.join(users, f.userId);
  const directory = component === 'users' ? users : component === 'user' ? user : path.join(user, 'security');
  await fs.mkdir(path.dirname(directory), { recursive: true }); await fs.writeFile(directory, 'unrelated');
  const warning = jest.spyOn(logger, 'warn');
  await runDangerZoneBlocksToDatabaseMigration(f.options);
  expect(warning).toHaveBeenCalledWith('Legacy block path is not a directory', { directory });
  expect(persisted.has(f.userId)).toBe(true);
  expect(await fs.readFile(directory, 'utf8')).toBe('unrelated');
});
it('surfaces directory access failures through the migration diagnostic', async () => {
  const f = await detectedFixture();
  const directory = path.join(f.anchor, 'users');
  const cause = Object.assign(new Error('Unavailable'), { code: 'EACCES' });
  jest.spyOn(fs, 'lstat').mockRejectedValueOnce(cause);
  const error = await failed(f.options, directory, 'could not inspect the directory', cause);
  expect(error).toMatchObject({ step: 'inspecting directory', code: 'EACCES' });
  expect(error.message).toContain('EACCES');
});
describePosix('per-user source directories', () => {
  it.each([['database', 'users'], ['database', 'user'], ['database', 'security'],
    ['recorded', 'users'], ['recorded', 'user'], ['recorded', 'security']] as const)('rejects a linked %s source component: %s', async (reason, component) => {
      const f = await detectedFixture(reason);
      const users = path.join(f.anchor, 'users'), user = path.join(users, f.userId), security = path.join(user, 'security');
      const directory = component === 'users' ? users : component === 'user' ? user : security;
      const filename = path.join(security, 'blocked-agents.json'); await write(filename);
      const target = path.join(f.root, 'linked-target'); await fs.rename(directory, target); await fs.symlink(target, directory, 'dir');
      const error = await failed(f.options, directory, 'directory is a link');
      expect(error).toMatchObject({ step: 'inspecting directory' });
      expect(error.message).toContain('Replace the linked directory with a real directory, then restart');
      expect(error.message).not.toContain('read permissions');
      expect(await fs.readFile(filename, 'utf8')).toContain('agent');
      expect(apply).not.toHaveBeenCalled();
  });
  it('accepts an alias for the anchor itself', async () => {
    const f = await detectedFixture();
    await write(path.join(f.anchor, 'users', f.userId, 'security', 'blocked-agents.json'));
    const alias = path.join(f.root, 'anchor-alias'); await fs.symlink(f.anchor, alias, 'dir');
    const resolver = { getAnchorRoot: () => alias, getLayout: () => f.options.pathResolver.getLayout(),
      getDecisionReason: () => f.options.pathResolver.getDecisionReason(),
      getUserSecurityDir: (id: string) => path.join(alias, 'users', id, 'security') };
    await runDangerZoneBlocksToDatabaseMigration({ ...f.options, pathResolver: resolver });
    expect(persisted.has(f.userId)).toBe(true);
  });
});

it('names the second entry comparison lookup and preserves its access error', async () => {
  const f = await detectedFixture(); await write(f.flatFile); await write(f.rootFile);
  const actualRealpath = fs.realpath.bind(fs);
  const cause = Object.assign(new Error('Unavailable'), { code: 'EACCES' });
  const lookup = jest.spyOn(fs, 'realpath').mockImplementation(async filename => {
    if (filename === path.dirname(f.rootFile)) throw cause;
    return actualRealpath(filename);
  });
  const error = await failed(f.options, f.rootFile, 'could not inspect the block-state file', cause);
  expect(lookup.mock.calls.map(([filename]) => filename)).toEqual([path.dirname(f.flatFile), path.dirname(f.rootFile)]);
  expect(error).toMatchObject({ code: 'EACCES', sourcePath: f.rootFile, step: 'inspect' });
  expect(error.message).not.toContain('Check database-mode configuration');
});
it('reports an anchored non-directory security entry through leaf inspection', async () => {
  const f = await detectedFixture();
  const entry = path.dirname(f.flatFile);
  await fs.writeFile(entry, 'regular entry');
  const inspect = jest.spyOn(fs, 'lstat');
  if (process.platform === 'win32') {
    // Windows reports ENOENT for a child of a regular file.
    await expect(runDangerZoneBlocksToDatabaseMigration(f.options)).resolves.toBeUndefined();
  } else {
    const error = await failed(f.options, f.flatFile, 'could not inspect the block-state file');
    expect(error).toMatchObject({ code: 'ENOTDIR', sourcePath: f.flatFile, step: 'inspect' });
  }
  expect(inspect.mock.calls.map(([filename]) => filename)).toContain(f.flatFile);
  expect(apply).not.toHaveBeenCalled();
  expect(receipts).toEqual([]);
  expect(await fs.readFile(entry, 'utf8')).toBe('regular entry');
});
describePosix('shared source entry identity', () => {
  it('inspects and refuses a linked leaf pointing at the historical file', async () => {
    const f = await detectedFixture(); await write(f.rootFile);
    await fs.mkdir(path.dirname(f.flatFile), { recursive: true }); await fs.symlink(f.rootFile, f.flatFile);
    const inspect = jest.spyOn(fs, 'lstat');
    await failed(f.options, f.flatFile, 'file is not a regular, singly linked file');
    expect(inspect.mock.calls.map(([filename]) => filename)).toContain(f.flatFile);
    expect((await fs.lstat(f.flatFile)).isSymbolicLink()).toBe(true);
  });
  it('keeps the shared security-directory link policy unchanged', async () => {
    const f = await detectedFixture();
    const target = path.join(f.root, 'shared-security'); await fs.mkdir(target);
    await fs.symlink(target, path.dirname(f.flatFile), 'dir'); await write(f.flatFile);
    await runDangerZoneBlocksToDatabaseMigration(f.options);
    expect(persisted.has(f.userId)).toBe(true);
  });
});
