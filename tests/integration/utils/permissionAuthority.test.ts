import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { getDollhouseMcpServerNames } from '../../../src/config/mcpServerNames.js';
import {
  type AuthorityPolicySnapshot,
  type PermissionAuthorityMode,
  getPermissionAuthorityStatePath,
  readPermissionAuthorityState,
  setPermissionAuthorityMode,
} from '../../../src/utils/permissionAuthority.js';

const host = 'claude-code';
const start = Date.parse('2026-04-17T14:00:00.000Z');
const forced = getDollhouseMcpServerNames().flatMap(name => [`mcp__${name}__mcp_aql_execute*`, `mcp__${name}__mcp_aql`]);
const baseline = { allow: ['Read'], ask: ['Bash', 'Write'], deny: ['Delete'] };
const extra = { custom: { nested: ['keep'] } };
const hooks = { PreToolUse: [{ matcher: 'Read', hooks: [] }] };
const original = JSON.stringify({ permissions: { ...baseline, ...extra }, hooks }, null, 4) + '\r\n';
const snapshot = {
  combinedAllowPatterns: ['Bash:git status*'],
  combinedConfirmPatterns: ['Write'],
  combinedDenyPatterns: ['Delete', 'Temporary'],
};
const empty = { allow: [], ask: [], deny: [] };

describe('Claude Code permission authority on disk', () => {
  let homeDir: string;
  let settingsPath: string;
  let statePath: string;
  let tick: number;

  beforeEach(async () => {
    homeDir = await fs.mkdtemp(join(tmpdir(), 'permission-authority-integration-'));
    settingsPath = join(homeDir, '.claude', 'settings.json');
    statePath = getPermissionAuthorityStatePath(homeDir);
    tick = start;
    await fs.mkdir(dirname(settingsPath));
    await fs.writeFile(settingsPath, original);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  function change(mode: PermissionAuthorityMode, policies: AuthorityPolicySnapshot = {}) {
    const now = new Date(tick);
    tick += 1000;
    return setPermissionAuthorityMode({ homeDir, host, mode, policies, now });
  }

  async function settings() {
    return JSON.parse(await fs.readFile(settingsPath, 'utf8'));
  }

  async function enter(policies: AuthorityPolicySnapshot = snapshot) {
    const state = await change('authoritative', policies);
    const path = state.hosts[host]?.backupPath;
    if (!path) {
      throw new Error('Missing backup path after sync');
    }
    return path;
  }

  it.each(['shared', 'off'] as const)('retains overlapping restrictions through resync and restores bytes on %s', async mode => {
    const path = await enter();
    const saved = await fs.readFile(path, 'utf8');
    expect(JSON.parse(saved)).toEqual({ version: 1, existed: true, raw: original });
    const first = await settings();
    expect(first.permissions).toEqual({
      ...baseline, ...extra, ask: [...baseline.ask, ...forced], deny: ['Delete', 'Temporary'],
    });
    expect(first.hooks).toEqual(hooks);
    expect(first._dollhousePermissionAuthority).toEqual({
      version: 2, host, syncedAt: new Date(start).toISOString(), baseline,
      added: { allow: [], ask: forced, deny: ['Temporary'] }, hiddenAllows: [],
    });

    const writes = jest.spyOn(fs, 'rename');
    await change('authoritative');
    const second = await settings();
    expect(second.permissions).toEqual({ ...baseline, ...extra, ask: [...baseline.ask, ...forced] });
    expect(second._dollhousePermissionAuthority.added).toEqual({ ...empty, ask: forced });
    const fresh = await readPermissionAuthorityState(homeDir);
    expect(fresh.version).toBe(1);
    expect(fresh.hosts[host]).toMatchObject({
      mode: 'authoritative', backupPath: path, lastSyncedAt: second._dollhousePermissionAuthority.syncedAt,
    });
    await change('authoritative');
    second._dollhousePermissionAuthority.syncedAt = new Date(start + 2000).toISOString();
    expect(await settings()).toEqual(second);

    await change(mode);
    expect((await readPermissionAuthorityState(homeDir)).hosts[host]).toEqual({
      mode, scope: 'user', updatedAt: new Date(start + 3000).toISOString(),
    });
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(original);
    expect(await fs.readFile(path, 'utf8')).toBe(saved);
    expect(await fs.readdir(dirname(path))).toEqual([basename(path)]);
    expect(writes.mock.calls.map(([, target]) => target)).toEqual([
      settingsPath, statePath, settingsPath, statePath, settingsPath, statePath,
    ]);
  });

  it.each(['shared', 'off'] as const)('merges manual edits and restores hidden allows on %s', async mode => {
    const path = await enter({ ...snapshot, combinedConfirmPatterns: ['Read', 'Write'] });
    const manual = await settings();
    expect(manual.permissions.allow).toEqual([]);
    manual.permissions.deny.push('Manual');
    manual.permissions.ask.push('Review');
    manual.permissions.custom.nested.push('edited');
    manual.theme = 'dark';
    await fs.writeFile(settingsPath, JSON.stringify(manual));
    await change('authoritative', {
      combinedAllowPatterns: ['Generated'],
      combinedConfirmPatterns: ['Review'],
      combinedDenyPatterns: ['Read', 'Manual'],
    });
    const second = await settings();
    expect(second._dollhousePermissionAuthority.added).toEqual({
      allow: ['Generated'], ask: forced, deny: ['Read'],
    });
    expect(second._dollhousePermissionAuthority.hiddenAllows).toEqual(['Read']);
    second.permissions.deny.push('Late');
    await fs.writeFile(settingsPath, JSON.stringify(second));
    await change(mode);
    expect(await settings()).toEqual({
      hooks, theme: 'dark',
      permissions: {
        allow: ['Read'], ask: ['Bash', 'Write', 'Review'], deny: ['Delete', 'Manual', 'Late'],
        custom: { nested: ['keep', 'edited'] },
      },
    });
    expect(JSON.parse(await fs.readFile(path, 'utf8')).raw).toBe(original);
  });

  it('keeps deleted allows deleted and restores missing original restrictions', async () => {
    await enter();
    const manual = await settings();
    manual.permissions.allow = [];
    manual.permissions.ask = ['Write'];
    manual.permissions.deny = [];
    await fs.writeFile(settingsPath, JSON.stringify(manual));
    await change('authoritative');
    expect((await settings()).permissions).toEqual({
      ...extra, allow: [], ask: [...baseline.ask, ...forced], deny: baseline.deny,
    });
    await change('off');
    expect((await settings()).permissions).toEqual({ ...extra, ...baseline, allow: [] });
  });

  it.each(['authoritative', 'shared'] as const)('recovers v1 ownership and dropped subkeys on %s', async mode => {
    const path = await enter();
    const legacy = {
      hooks,
      permissions: {
        allow: ['Generated'], ask: ['Write', ...forced], deny: ['Manual', 'Temporary'], defaultMode: 'plan',
      },
      _dollhousePermissionAuthority: {
        version: 1, host, syncedAt: new Date(start).toISOString(),
        managedPermissions: { allow: ['Generated'], ask: ['Write', ...forced], deny: ['Temporary'] },
      },
    };
    await fs.writeFile(settingsPath, JSON.stringify(legacy));
    await change(mode);
    const recovered = {
      ...extra, allow: [], ask: baseline.ask, deny: ['Delete', 'Manual'], defaultMode: 'plan',
    };
    if (mode === 'authoritative') {
      const migrated = await settings();
      expect(migrated.permissions).toEqual({ ...recovered, ask: [...baseline.ask, ...forced] });
      expect(migrated._dollhousePermissionAuthority).toMatchObject({
        version: 2, baseline: { allow: [], ask: baseline.ask, deny: recovered.deny },
        added: { ...empty, ask: forced },
      });
      await change('off');
    }
    expect(await settings()).toEqual({ hooks, permissions: recovered });
    expect(JSON.parse(await fs.readFile(path, 'utf8')).raw).toBe(original);
  });

  it('restores the exact original bytes after a v1 export lost an ask and shared a deny', async () => {
    await enter();
    await fs.writeFile(settingsPath, JSON.stringify({
      hooks,
      permissions: { allow: ['Read', 'Bash:git*'], ask: ['Write', ...forced], deny: ['Delete'] },
      _dollhousePermissionAuthority: {
        version: 1, host, syncedAt: new Date(start).toISOString(),
        managedPermissions: { allow: ['Bash:git*'], ask: forced, deny: ['Delete'] },
      },
    }));
    await change('authoritative');
    expect((await settings())._dollhousePermissionAuthority.baseline).toEqual(baseline);
    await change('shared');
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(original);
  });

  it.each(['', '  \r\n\t'])('recovers the original blank v1 settings bytes %j', async raw => {
    await fs.writeFile(settingsPath, raw);
    const path = await enter();
    const legacy = await settings();
    legacy._dollhousePermissionAuthority = {
      version: 1, host, syncedAt: new Date(start).toISOString(), managedPermissions: legacy.permissions,
    };
    await fs.writeFile(settingsPath, JSON.stringify(legacy));
    await change('authoritative');
    expect((await settings())._dollhousePermissionAuthority.baseline).toEqual(empty);
    await change('shared');
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(raw);
    expect(JSON.parse(await fs.readFile(path, 'utf8'))).toEqual({ version: 1, existed: true, raw });
  });

  it('normalizes duplicate rules and generated empty lists only for comparison', async () => {
    const raw = '{ "permissions": { "deny": ["Delete","Delete"], "ask": [] } }';
    await fs.writeFile(settingsPath, raw);
    await enter();
    expect((await settings()).permissions.deny).toEqual(['Delete', 'Temporary']);
    await change('off');
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(raw);
  });

  it('removes an initially absent settings file only when no manual settings remain', async () => {
    await fs.rm(settingsPath);
    const path = await enter();
    expect(JSON.parse(await fs.readFile(path, 'utf8'))).toEqual({ version: 1, existed: false });
    await change('authoritative');
    await change('off');
    await expect(fs.readFile(settingsPath)).rejects.toMatchObject({ code: 'ENOENT' });

    await enter();
    const manual = await settings();
    manual.permissions.deny.push('Manual');
    await fs.writeFile(settingsPath, JSON.stringify(manual));
    await change('shared');
    expect(await settings()).toEqual({ permissions: { deny: ['Manual'] } });
  });

  async function rejectWithoutWrites() {
    const before = await fs.readFile(settingsPath, 'utf8');
    const state = await fs.readFile(statePath, 'utf8');
    const writes = jest.spyOn(fs, 'writeFile');
    const renames = jest.spyOn(fs, 'rename');
    await expect(change('authoritative')).rejects.toThrow();
    await expect(change('off')).rejects.toThrow();
    expect(writes).not.toHaveBeenCalled();
    expect(renames).not.toHaveBeenCalled();
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(before);
    expect(await fs.readFile(statePath, 'utf8')).toBe(state);
  }

  const valid = { version: 2, host, syncedAt: new Date(start).toISOString(), baseline, added: empty, hiddenAllows: [] };
  it.each([
    ['missing', undefined],
    ['wrong host', { ...valid, host: 'codex' }],
    ['unknown version', { ...valid, version: 3 }],
    ['stale timestamp', { ...valid, syncedAt: new Date(start - 1000).toISOString() }],
    ['missing baseline list', { ...valid, baseline: { ask: [], deny: [] } }],
    ['malformed list', { ...valid, added: { ...empty, ask: [null] } }],
    ['duplicate ownership', { ...valid, added: { ...empty, deny: ['New', 'New'] } }],
    ['baseline overlap', { ...valid, added: { ...empty, deny: ['Delete'] } }],
    ['missing original restriction', { ...valid, baseline: empty }],
    ['conflicting decisions', { ...valid, added: { ...empty, ask: ['New'], deny: ['New'] } }],
    ['conflicting allow', { ...valid, added: { ...empty, allow: ['Bash:git'] } }],
    ['unknown hidden allow', { ...valid, hiddenAllows: ['Delete'] }],
    ['unjustified hidden allow', { ...valid, hiddenAllows: ['Read'] }],
    ['missing hidden allow', { ...valid, added: { ...empty, ask: ['Read'] } }],
    ['mixed versions', { ...valid, managedPermissions: empty }],
    ['invalid legacy lists', { version: 1, host, syncedAt: valid.syncedAt, managedPermissions: { ...empty, ask: 1 } }],
  ])('refuses %s metadata on both sync and exit', async (_label, metadata) => {
    const path = await enter();
    const current = await settings();
    current._dollhousePermissionAuthority = metadata;
    await fs.writeFile(settingsPath, JSON.stringify(current));
    await rejectWithoutWrites();
    expect(JSON.parse(await fs.readFile(path, 'utf8')).raw).toBe(original);
  });

  it.each([
    ['missing', null],
    ['invalid JSON', '{'],
    ['wrong version', '{"version":2,"existed":false}'],
    ['missing raw', '{"version":1,"existed":true}'],
    ['contradictory absence', '{"version":1,"existed":false,"raw":"{}"}'],
    ['unparseable settings', '{"version":1,"existed":true,"raw":"{"}'],
    ['invalid rule', JSON.stringify({ version: 1, existed: true, raw: '{"permissions":{"deny":[1]}}' })],
    ['already managed', JSON.stringify({ version: 1, existed: true, raw: '{"_dollhousePermissionAuthority":{}}' })],
  ])('refuses a %s backup on both sync and exit', async (_label, raw) => {
    const path = await enter();
    if (raw === null) {
      await fs.rm(path);
    } else {
      await fs.writeFile(path, raw);
    }
    await rejectWithoutWrites();
    expect((await readPermissionAuthorityState(homeDir)).hosts[host]?.mode).toBe('authoritative');
  });

  it('does not replace a missing backup path with a new snapshot of managed rules', async () => {
    const path = await enter();
    const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
    delete state.hosts[host].backupPath;
    await fs.writeFile(statePath, JSON.stringify(state));
    await rejectWithoutWrites();
    expect(await fs.readdir(dirname(path))).toEqual([basename(path)]);
  });

  it('rejects an orphaned marker instead of backing up managed settings', async () => {
    const path = await enter();
    await fs.rm(statePath);
    await expect(change('authoritative')).rejects.toThrow('Inconsistent');
    await expect(change('shared')).rejects.toThrow('Inconsistent');
    await expect(fs.readFile(statePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readdir(dirname(path))).toEqual([basename(path)]);
  });

  function failStateRename(interveningEdit?: () => Promise<void>) {
    const rename = fs.rename;
    return jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === statePath) {
        await interveningEdit?.();
        throw new Error('state rename failed');
      }
      await rename(from, to);
    });
  }

  it.each([true, false])('rolls back first entry if state persistence fails with existing settings = %s', async existed => {
    if (!existed) {
      await fs.rm(settingsPath);
    }
    const failure = failStateRename();
    await expect(change('authoritative', snapshot)).rejects.toThrow('state rename failed');
    await expect(fs.readFile(statePath)).rejects.toMatchObject({ code: 'ENOENT' });
    if (existed) {
      expect(await fs.readFile(settingsPath, 'utf8')).toBe(original);
    } else {
      await expect(fs.readFile(settingsPath)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    failure.mockRestore();
    const path = await enter();
    expect(JSON.parse(await fs.readFile(path, 'utf8')).existed).toBe(existed);
  });

  it.each(['authoritative', 'shared', 'off'] as const)('allows retry after state persistence fails on %s', async mode => {
    const path = await enter();
    const manual = await settings();
    manual.permissions.deny.push('Manual');
    const before = JSON.stringify(manual);
    await fs.writeFile(settingsPath, before);
    const state = await fs.readFile(statePath, 'utf8');
    const failure = failStateRename();
    await expect(change(mode)).rejects.toThrow('state rename failed');
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(before);
    expect(await fs.readFile(statePath, 'utf8')).toBe(state);
    failure.mockRestore();
    await change(mode);
    expect((await readPermissionAuthorityState(homeDir)).hosts[host]?.mode).toBe(mode);
    expect((await settings()).permissions.deny).toEqual(['Delete', 'Manual']);
    expect(JSON.parse(await fs.readFile(path, 'utf8')).raw).toBe(original);
  });

  it('does not roll back over a concurrent settings edit after a state failure', async () => {
    await enter();
    const edit = JSON.stringify({ permissions: { deny: ['Manual'] } });
    failStateRename(() => fs.writeFile(settingsPath, edit));
    await expect(change('authoritative')).rejects.toThrow('state rename failed');
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(edit);
  });

  it.each(['authoritative', 'shared', 'off'] as const)('leaves state untouched on a failed settings rename to %s', async mode => {
    await enter();
    if (mode === 'off') {
      const manual = await settings();
      manual.permissions.deny.push('Manual');
      await fs.writeFile(settingsPath, JSON.stringify(manual));
    }
    const before = await fs.readFile(settingsPath, 'utf8');
    const state = await fs.readFile(statePath, 'utf8');
    const renames = jest.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('settings rename failed'));
    await expect(change(mode)).rejects.toThrow('settings rename failed');
    expect(renames.mock.calls.map(([, target]) => target)).toEqual([settingsPath]);
    expect(await fs.readFile(settingsPath, 'utf8')).toBe(before);
    expect(await fs.readFile(statePath, 'utf8')).toBe(state);
    expect(await fs.readdir(dirname(settingsPath))).toEqual([basename(settingsPath)]);
  });
});
