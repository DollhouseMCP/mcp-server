import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, rm, readFile, writeFile, mkdir, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parse } from 'jsonc-parser';
import { CONNECT_CLIENTS, clientTarget, mergeClientConfig } from '../../../../src/cli/connect/clients.js';
import { connectOrigin, sameOriginUrl } from '../../../../src/cli/connect/network.js';
import { parseConnectOptions } from '../../../../src/cli/connect.js';
import { commitLocalFiles, readLocalFile } from '../../../../src/cli/connect/files.js';

let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'connect-config-test-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });
describe('connect client configurations', () => {
  it.each(CONNECT_CLIENTS)('merges %s without losing unrelated servers or comments and is idempotent', client => {
    const target = clientTarget(client, 'https://mcp.example.test/mcp');
    const original = target.toml ? '# keep this\n[mcp_servers.other]\nurl = "https://other.test/mcp"\n' : '{\n// keep this\n"otherSetting":true,"' + target.key + '":{"other":{"url":"https://other.test/mcp"}}\n}\n';
    const merged = mergeClientConfig(original, target, 'dollhouse-beta');
    expect(merged).toContain('keep this'); expect(merged).toContain('https://other.test/mcp');
    expect(merged).toContain('https://mcp.example.test/mcp'); expect(merged).not.toMatch(/Bearer|token|Authorization/u);
    if (!target.toml) expect(parse(merged)[target.key]['dollhouse-beta']).toEqual(target.value);
    expect(mergeClientConfig(merged, target, 'dollhouse-beta')).toBe(merged);
    expect(() => mergeClientConfig(merged, clientTarget(client, 'https://different.test/mcp'), 'dollhouse-beta')).toThrow('already exists');
  });
  it('preserves an inline Codex mcp_servers table and refuses to extend it', () => {
    const original = 'mcp_servers = { other = { url = "https://other.test/mcp" } }\n';
    const target = clientTarget('codex', 'https://mcp.example.test/mcp');
    expect(mergeClientConfig(original, clientTarget('codex', 'https://other.test/mcp'), 'other')).toBe(original);
    expect(() => mergeClientConfig(original, target, 'dollhouse')).toThrow('would produce invalid TOML');
  });
  it.each(['{"mcpServers":1}', '{"mcpServers":{},"mcpServers":{}}', '[1]', '{bad'])('refuses invalid or ambiguous config %s', text => {
    expect(() => mergeClientConfig(text, clientTarget('cursor', 'https://mcp.example.test/mcp'), 'dollhouse')).toThrow();
  });
  it('refuses prototype keys and traversal through the connection name', () => {
    for (const name of ['../bad', 'foo.bar', '__proto__', 'x\ny']) expect(() => mergeClientConfig('{}', clientTarget('cursor', 'https://mcp.example.test/mcp'), name)).toThrow();
  });
  it('uses platform-specific user configuration locations', () => {
    expect(clientTarget('vscode', 'https://mcp.test/mcp', 'win32').relative).toContain('AppData');
    expect(clientTarget('devin', 'https://mcp.test/mcp', 'win32').relative).toContain('AppData');
    expect(clientTarget('antigravity', 'https://mcp.test/mcp').relative).toBe(join('.gemini', 'config', 'mcp_config.json'));
  });
  it('rejects remote plaintext, credential-bearing or non-origin targets', () => {
    for (const url of ['http://remote.test', 'https://name:secret@remote.test', 'https://remote.test/mcp', 'https://remote.test/?token=secret', 'https://remote.test\n']) expect(() => connectOrigin(url)).toThrow();
    expect(connectOrigin('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
    expect(() => sameOriginUrl('https://evil.test/token', 'https://mcp.test')).toThrow();
  });
  it('parses explicit opt-in, multiple clients, dry-run, and rejects unknown options', () => {
    expect(parseConnectOptions(['--client', 'codex,cursor', '--client', 'codex', '--with-hooks', '--dry-run'])).toMatchObject({ clients: ['codex', 'cursor'], withHooks: true, dryRun: true });
    for (const args of [['--client', 'unknown'], ['--token', 'secret'], ['--url'], ['--name', '__proto__']]) expect(() => parseConnectOptions(args)).toThrow();
  });
});
describe('guarded local file commit', () => {
  it('writes private files atomically and preserves existing config permissions', async () => {
    await writeFile(join(home, 'config.json'), '{}', { mode: 0o640 });
    const original = await readLocalFile(home, 'config.json');
    await commitLocalFiles(home, [{ ...original, after: Buffer.from('{"merged":true}') }, { relative: '.dollhouse/run/profile.json', after: Buffer.from('PRIVATE'), private: true }]);
    expect(await readFile(join(home, 'config.json'), 'utf8')).toBe('{"merged":true}');
    if (process.platform !== 'win32') {
      expect((await stat(join(home, 'config.json'))).mode & 0o777).toBe(0o640);
      expect((await stat(join(home, '.dollhouse/run/profile.json'))).mode & 0o777).toBe(0o600);
    }
  });
  it('refuses a concurrent edit and restores only its own earlier replacement', async () => {
    await writeFile(join(home, 'first'), 'original');
    const first = await readLocalFile(home, 'first'), second = await readLocalFile(home, 'second');
    await writeFile(join(home, 'second'), 'concurrent');
    await expect(commitLocalFiles(home, [{ ...first, after: Buffer.from('updated') }, { ...second, after: Buffer.from('refused') }])).rejects.toThrow('restored');
    expect(await readFile(join(home, 'first'), 'utf8')).toBe('original');
    expect(await readFile(join(home, 'second'), 'utf8')).toBe('concurrent');
  });
  it('refuses linked files and directories without touching their destinations', async () => {
    if (process.platform === 'win32') return; // Windows symlink creation requires elevation.
    await mkdir(join(home, 'real')); await writeFile(join(home, 'real/config'), 'untouched');
    await symlink(join(home, 'real'), join(home, 'link'));
    await expect(readLocalFile(home, 'link/config')).rejects.toThrow();
    await symlink(join(home, 'real/config'), join(home, 'file'));
    await expect(readLocalFile(home, 'file')).rejects.toThrow();
    expect(await readFile(join(home, 'real/config'), 'utf8')).toBe('untouched');
  });
});
