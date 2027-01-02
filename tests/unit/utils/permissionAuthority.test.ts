import { authorityWarnings } from '../../../src/handlers/mcp-aql/GatekeeperHandler.js';
import { env } from '../../../src/config/env.js';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type AuthorityPolicySnapshot,
  getPermissionAuthorityStatePath,
  readPermissionAuthorityState,
  setPermissionAuthorityMode,
} from '../../../src/utils/permissionAuthority.js';

describe('permissionAuthority', () => {
  const settings = env as unknown as Record<string, unknown>;
  const previousServerName = settings.DOLLHOUSE_MCP_SERVER_NAME;
  const forced = ['mcp__dollhousemcp__mcp_aql_execute*', 'mcp__dollhousemcp__mcp_aql',
    'mcp__DollhouseMCP__mcp_aql_execute*', 'mcp__DollhouseMCP__mcp_aql'];
  const now = new Date('2026-04-17T14:00:00.000Z');
  let tempHome: string;
  let settingsPath: string;

  async function sync(policies: AuthorityPolicySnapshot = {}) {
    await setPermissionAuthorityMode({ homeDir: tempHome, host: 'claude-code', mode: 'authoritative', now, policies });
    return JSON.parse(await readFile(settingsPath, 'utf8'));
  }

  beforeEach(async () => {
    settings.DOLLHOUSE_MCP_SERVER_NAME = undefined;
    tempHome = await mkdtemp(join(tmpdir(), 'permission-authority-'));
    settingsPath = join(tempHome, '.claude', 'settings.json');
    await mkdir(join(tempHome, '.claude'));
  });

  afterEach(async () => {
    settings.DOLLHOUSE_MCP_SERVER_NAME = previousServerName;
    await rm(tempHome, { recursive: true, force: true });
  });

  it('reports removed managed rules only at sync and hides rule text from remote sessions', async () => {
    const retired = 'mcp__dollhousemcp__get_agent_state';
    await sync({ combinedDenyPatterns: [retired] });
    const before = await readPermissionAuthorityState(tempHome);
    const owner = { userId: 'owner', sessionId: 'local', tenantId: null, createdAt: Date.now(), transport: 'stdio' as const };
    expect(authorityWarnings(before, owner).warnings?.join(' ')).toContain(retired);
    expect(authorityWarnings(before, { ...owner, transport: 'http' }).warnings).toEqual(['Review Claude Code permission settings locally.']);
    const after = await setPermissionAuthorityMode({ homeDir: tempHome, host: 'claude-code', mode: 'authoritative', now, policies: {} });
    expect(after.warnings?.join(' ')).toContain('Removed from Claude Code settings');
    expect(after.warnings?.join(' ')).toContain(retired);
    expect((await readPermissionAuthorityState(tempHome)).warnings?.join(' ') ?? '').not.toContain(retired);
  });

  it('flags dead host rules on read and sync while preserving the host entry', async () => {
    settings.DOLLHOUSE_MCP_SERVER_NAME = 'personal';
    const deny = ['mcp__personal__get_agent_state'];
    await writeFile(settingsPath, JSON.stringify({ permissions: { deny } }));
    const initial = await readPermissionAuthorityState(tempHome);
    expect(initial.warnings?.join(' ')).toContain('get_execution_state');
    expect(initial.warnings?.join(' ')).toContain('no longer matches anything and must be rewritten');
    expect(initial.warnings?.join(' ')).not.toContain('The hook checks');
    const result = await setPermissionAuthorityMode({ homeDir: tempHome, host: 'claude-code', mode: 'authoritative',
      policies: { combinedAllowPatterns: ['mcp__personal__delete_element'] } });
    expect(result.warnings?.join(' ')).toContain('delete_element via mcp_aql_delete');
    expect(JSON.parse(await readFile(settingsPath, 'utf8')).permissions.deny).toEqual(deny);
  });

  it('does not warn about the managed endpoint asks at sync or read', async () => {
    const result = await setPermissionAuthorityMode({ homeDir: tempHome, host: 'claude-code', mode: 'authoritative', policies: {} });
    expect(JSON.parse(await readFile(settingsPath, 'utf8')).permissions.ask).toEqual(expect.arrayContaining(forced));
    expect(result.warnings).toBeUndefined();
    expect((await readPermissionAuthorityState(tempHome)).warnings).toBeUndefined();
  });

  it('defaults to shared mode when no state file exists', async () => {
    const state = await readPermissionAuthorityState(tempHome);

    expect(state.defaultMode).toBe('shared');
    expect(state.hosts).toEqual({});
  });

  it('keeps user asks and denies ahead of managed additions and records only new rules', async () => {
    const baseline = { allow: ['Read'], ask: ['Bash', 'Write'], deny: ['Delete'] };
    await writeFile(settingsPath, JSON.stringify({ permissions: baseline }));
    const first = await sync({
      combinedAllowPatterns: ['Read', 'Bash:git status*', 'Edit', 'Edit'],
      combinedConfirmPatterns: ['Write', 'Write:README.md'],
      combinedDenyPatterns: ['Delete', 'Bash:rm -rf*'],
    });
    expect(first.permissions).toEqual({
      allow: ['Read', 'Edit'],
      ask: ['Bash', 'Write', 'Write:README.md', ...forced],
      deny: ['Delete', 'Bash:rm -rf*'],
    });
    expect(first._dollhousePermissionAuthority).toEqual({
      version: 2, host: 'claude-code', syncedAt: now.toISOString(), baseline,
      added: { allow: ['Edit'], ask: ['Write:README.md', ...forced], deny: ['Bash:rm -rf*'] },
      hiddenAllows: [],
    });
    const second = await sync();
    expect(second.permissions).toEqual({ ...baseline, ask: [...baseline.ask, ...forced] });
    expect(second._dollhousePermissionAuthority.baseline).toEqual(baseline);
  });

  it('suppresses only managed allows covered by exact, tool or trailing wildcard restrictions', async () => {
    const permissions = { allow: ['Bash:user'], ask: ['Bash', 'Read:private*'], deny: ['Delete', 'Edit*'] };
    await writeFile(settingsPath, JSON.stringify({ permissions }));
    const written = await sync({
      combinedAllowPatterns: [
        'Bash', 'Bash:git*', 'Bashful', 'Read:private.md', 'Read:public*', 'Delete', 'Edit:foo', 'Other*',
      ],
    });
    expect(written.permissions).toEqual({
      allow: ['Bash:user', 'Bashful', 'Read:public*', 'Other*'],
      ask: [...permissions.ask, ...forced], deny: permissions.deny,
    });
    expect(written._dollhousePermissionAuthority.hiddenAllows).toEqual([]);
  });

  it.each(['user', 'managed'])('suppresses %s grants only against mandatory MCP asks and releases cleanly', async owner => {
    settings.DOLLHOUSE_MCP_SERVER_NAME = 'PersonalTools';
    const conflicts = ['mcp__dollhousemcp__*', 'mcp__DollhouseMCP__mcp_aql*', 'mcp__*__mcp_aql',
      'mcp__DollhouseMCP__mcp_aql_execute', 'mcp__PersonalTools__mcp_aql_execute*', 'mcp__PersonalTools__*',
      'mcp__PersonalTools__mcp_aql', 'mcp__PersonalTools__mcp_aql_execute_more*'];
    const grants = ['First', ...conflicts, 'mcp__other__*', 'mcp__PersonalTools__mcp_aql_read'];
    const raw = JSON.stringify({ permissions: { allow: owner === 'user' ? grants : [] } }, null, 2);
    await writeFile(settingsPath, raw);
    const policies = { combinedAllowPatterns: owner === 'managed' ? grants : [] };
    const written = await sync(policies);
    expect(written.permissions.ask).toEqual([...forced, 'mcp__PersonalTools__mcp_aql_execute*', 'mcp__PersonalTools__mcp_aql']);
    expect(written.permissions.allow).toEqual(['First', 'mcp__other__*', 'mcp__PersonalTools__mcp_aql_read']);
    expect(written._dollhousePermissionAuthority.hiddenAllows).toEqual(owner === 'user' ? conflicts : []);
    expect(await sync(policies)).toEqual(written);
    await setPermissionAuthorityMode({ homeDir: tempHome, host: 'claude-code', mode: 'off', now });
    expect(await readFile(settingsPath, 'utf8')).toBe(raw);
  });

  it.each(['combinedConfirmPatterns', 'combinedDenyPatterns'] as const)(
    'keeps the previous handling of user and managed allows against element %s', async key => {
      const allow = ['Bash', 'Read*', 'Edit:file', 'Exact', 'mcp__other__*'];
      await writeFile(settingsPath, JSON.stringify({ permissions: { allow } }));
      const rules = ['Bash:rm -rf*', 'Read:private', 'Edit:*', 'Exact', 'mcp__other__tool', 'Write:file', 'Fetch:*'];
      const written = await sync({ [key]: rules, combinedAllowPatterns: ['Write*', 'Fetch:item'] });
      expect(written.permissions.allow).toEqual(['Bash', 'Read*', 'Edit:file', 'mcp__other__*', 'Write*']);
      expect(written.permissions[key === 'combinedConfirmPatterns' ? 'ask' : 'deny']).toEqual(expect.arrayContaining(rules));
      expect(written._dollhousePermissionAuthority.hiddenAllows).toEqual(['Exact']);
      expect((await sync()).permissions.allow).toEqual(allow);
    });

  it('recovers a user grant hidden by an earlier broad overlap check', async () => {
    const baseline = { allow: ['Bash'], ask: [], deny: [] };
    const raw = JSON.stringify({ permissions: baseline });
    await writeFile(settingsPath, raw);
    await sync();
    const added = { allow: [], ask: forced, deny: ['Bash:rm -rf*'] };
    await writeFile(settingsPath, JSON.stringify({
      permissions: added,
      _dollhousePermissionAuthority: {
        version: 2, host: 'claude-code', syncedAt: now.toISOString(), baseline, added, hiddenAllows: ['Bash'],
      },
    }));
    const updated = await sync({ combinedDenyPatterns: added.deny });
    expect(updated.permissions).toEqual({ ...added, allow: ['Bash'] });
    expect(updated._dollhousePermissionAuthority.hiddenAllows).toEqual([]);
    await setPermissionAuthorityMode({ homeDir: tempHome, host: 'claude-code', mode: 'off', now });
    expect(await readFile(settingsPath, 'utf8')).toBe(raw);
  });

  it('reads a prior v2 export with overlapping grants and re-applies ownership on sync', async () => {
    const baseline = { allow: ['mcp__dollhousemcp__*'], ask: [], deny: [] };
    const raw = JSON.stringify({ permissions: baseline });
    await writeFile(settingsPath, raw);
    await sync();
    const added = { allow: ['mcp__DollhouseMCP__mcp_aql*'], ask: forced, deny: [] };
    await writeFile(settingsPath, JSON.stringify({
      permissions: { ...added, allow: [...baseline.allow, ...added.allow] },
      _dollhousePermissionAuthority: {
        version: 2, host: 'claude-code', syncedAt: now.toISOString(), baseline, added, hiddenAllows: [],
      },
    }));
    const updated = await sync({ combinedAllowPatterns: added.allow });
    expect(updated.permissions.allow).toEqual([]);
    expect(updated._dollhousePermissionAuthority.hiddenAllows).toEqual(baseline.allow);
    await setPermissionAuthorityMode({ homeDir: tempHome, host: 'claude-code', mode: 'shared', now });
    expect(await readFile(settingsPath, 'utf8')).toBe(raw);
  });

  it('ranks deny above ask above allow, including default, legacy and configured execute aliases', async () => {
    settings.DOLLHOUSE_MCP_SERVER_NAME = 'PersonalTools';
    const configured = 'mcp__PersonalTools__mcp_aql_execute*';
    const written = await sync({
      combinedAllowPatterns: ['Triple', 'Double', ...forced, configured],
      combinedConfirmPatterns: ['Triple', 'Double', 'Double', forced[0]],
      combinedDenyPatterns: ['Triple', configured, 'Triple'],
    });
    expect(written.permissions).toEqual({
      allow: [], ask: ['Double', ...forced, 'mcp__PersonalTools__mcp_aql'], deny: ['Triple', configured],
    });
    expect(written._dollhousePermissionAuthority.added).toEqual(written.permissions);
  });

  it('asks for all server aliases even when the snapshot allows them', async () => {
    settings.DOLLHOUSE_MCP_SERVER_NAME = 'PersonalTools';
    const aliases = [...forced, 'mcp__PersonalTools__mcp_aql_execute*', 'mcp__PersonalTools__mcp_aql'];
    const written = await sync({ combinedAllowPatterns: aliases });
    expect(written.permissions).toEqual({ allow: [], ask: aliases, deny: [] });
  });

  it('restores only exact hidden allows at their original positions when managed restrictions retire', async () => {
    const allow = ['First', 'Read', 'Bash:git', 'Last'];
    await writeFile(settingsPath, JSON.stringify({ permissions: { allow } }));
    const policies = { combinedConfirmPatterns: ['First', 'Bash'], combinedDenyPatterns: ['Read'] };
    const first = await sync(policies);
    expect(first.permissions.allow).toEqual(['Bash:git', 'Last']);
    expect(first._dollhousePermissionAuthority.hiddenAllows).toEqual(['First', 'Read']);
    expect(await sync(policies)).toEqual(first);
    const retired = await sync();
    expect(retired.permissions.allow).toEqual(allow);
    expect(retired._dollhousePermissionAuthority.hiddenAllows).toEqual([]);
  });

  it.each([
    'null', '[]', '{"permissions":null}', '{"permissions":{"deny":"Delete"}}',
    '{"permissions":{"ask":["Bash",42]}}', '{"permissions":{"allow":["  "]}}',
    '{"_dollhousePermissionAuthority":null}',
  ])('rejects invalid initial settings without creating state or backup for %s', async raw => {
    await writeFile(settingsPath, raw);
    await expect(sync()).rejects.toThrow();
    expect(await readFile(settingsPath, 'utf8')).toBe(raw);
    await expect(readFile(getPermissionAuthorityStatePath(tempHome))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(tempHome, '.dollhouse', 'run', 'permission-authority-backups')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects an invalid policy snapshot before entering authoritative mode', async () => {
    await expect(sync({ combinedDenyPatterns: [''] })).rejects.toThrow('Invalid permission rule list');
    await expect(readFile(settingsPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('restores the original Claude Code settings when leaving authoritative mode', async () => {
    const original = JSON.stringify({
      permissions: {
        ask: ['Bash'],
      },
    }, null, 2) + '\n';
    await writeFile(settingsPath, original, 'utf-8');

    await setPermissionAuthorityMode({
      homeDir: tempHome,
      host: 'claude-code',
      mode: 'authoritative',
      now: new Date('2026-04-17T14:10:00.000Z'),
      policies: {
        combinedAllowPatterns: ['Bash:git status*'],
      },
    });

    const reverted = await setPermissionAuthorityMode({
      homeDir: tempHome,
      host: 'claude-code',
      mode: 'shared',
      now: new Date('2026-04-17T14:11:00.000Z'),
    });

    expect(reverted.hosts['claude-code']?.mode).toBe('shared');
    expect(await readFile(settingsPath, 'utf-8')).toBe(original);
  });

  it('persists off mode for hooks to read from the authority state file', async () => {
    await setPermissionAuthorityMode({
      homeDir: tempHome,
      host: 'claude-code',
      mode: 'off',
      now: new Date('2026-04-17T14:12:00.000Z'),
    });

    const raw = await readFile(getPermissionAuthorityStatePath(tempHome), 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect((parsed.hosts as Record<string, { mode: string }>)['claude-code'].mode).toBe('off');
  });

  it('normalizes authority mode reasons before persisting them', async () => {
    const state = await setPermissionAuthorityMode({
      homeDir: tempHome,
      host: 'claude-code',
      mode: 'shared',
      reason: 'Cafe\u0301 review',
      now: new Date('2026-04-17T14:15:00.000Z'),
    });

    expect(state.hosts['claude-code']?.reason).toBe('Café review');
  });
});
