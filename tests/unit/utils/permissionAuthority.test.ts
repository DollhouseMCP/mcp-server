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
  const previousMode = env.MCP_AQL_ENDPOINT_MODE;
  const previousServerName = settings.DOLLHOUSE_MCP_SERVER_NAME;
  const forced = ['mcp__dollhousemcp__mcp_aql_execute*', 'mcp__DollhouseMCP__mcp_aql_execute*'];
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
    env.MCP_AQL_ENDPOINT_MODE = previousMode;
    settings.DOLLHOUSE_MCP_SERVER_NAME = previousServerName;
    await rm(tempHome, { recursive: true, force: true });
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

  it('ranks deny above ask above allow, including default, legacy and configured execute aliases', async () => {
    settings.DOLLHOUSE_MCP_SERVER_NAME = 'PersonalTools';
    const configured = 'mcp__PersonalTools__mcp_aql_execute*';
    const written = await sync({
      combinedAllowPatterns: ['Triple', 'Double', ...forced, configured],
      combinedConfirmPatterns: ['Triple', 'Double', 'Double', forced[0]],
      combinedDenyPatterns: ['Triple', configured, 'Triple'],
    });
    expect(written.permissions).toEqual({
      allow: [], ask: ['Double', ...forced], deny: ['Triple', configured],
    });
    expect(written._dollhousePermissionAuthority.added).toEqual(written.permissions);
  });

  it('asks on the shared Single endpoint and preserves stricter denies', async () => {
    env.MCP_AQL_ENDPOINT_MODE = 'single';
    settings.DOLLHOUSE_MCP_SERVER_NAME = 'PersonalTools';
    const aliases = ['mcp__dollhousemcp__mcp_aql', 'mcp__DollhouseMCP__mcp_aql'];
    const custom = 'mcp__PersonalTools__mcp_aql';
    await writeFile(settingsPath, JSON.stringify({ permissions: { allow: aliases } }));
    const written = await sync({ combinedAllowPatterns: [...aliases, custom], combinedDenyPatterns: [custom] });
    expect(written.permissions).toEqual({ allow: [], ask: aliases, deny: [custom] });
    expect((await sync()).permissions.ask).toEqual([...aliases, custom]);
  });

  it('suppresses managed wildcard allows that cover the shared Single endpoint', async () => {
    env.MCP_AQL_ENDPOINT_MODE = 'single';
    const shared = 'mcp__dollhousemcp__mcp_aql';
    const written = await sync({ combinedAllowPatterns: [`${shared}*`, `${shared}_read*`] });
    expect(written.permissions.ask).toContain(shared);
    expect(written.permissions.allow).toEqual([`${shared}_read*`]);
  });

  it('removes a wildcard written by an earlier v2 export on the next sync', async () => {
    env.MCP_AQL_ENDPOINT_MODE = 'crude';
    const wildcard = 'mcp__dollhousemcp__mcp_aql*';
    const previous = await sync();
    previous.permissions.allow.push(wildcard);
    previous._dollhousePermissionAuthority.added.allow.push(wildcard);
    await writeFile(settingsPath, JSON.stringify(previous));

    const updated = await sync({ combinedAllowPatterns: [wildcard] });
    expect(updated.permissions).toEqual({ allow: [], ask: forced, deny: [] });
    expect(updated._dollhousePermissionAuthority.added.allow).toEqual([]);
  });

  it('asks for all server aliases even when the snapshot allows them', async () => {
    settings.DOLLHOUSE_MCP_SERVER_NAME = 'PersonalTools';
    const aliases = [...forced, 'mcp__PersonalTools__mcp_aql_execute*'];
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
