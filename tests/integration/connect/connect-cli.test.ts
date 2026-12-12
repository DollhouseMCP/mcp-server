import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'connect-entry-test-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });
function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(process.execPath, [fileURLToPath(new URL('../../../dist/index.js', import.meta.url)), 'connect', ...args], {
      cwd: home, env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot }, timeout: 15_000,
    }, (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr }));
  });
}
describe('packaged connect entry dispatch', () => {
  it.each([['--help'], ['--client', 'cursor', '--url', 'https://mcp.example.test', '--with-hooks', '--dry-run', '--non-interactive']].map(args => [args]))('does not bootstrap a server or write files for %j', async args => {
    const r = await cli(args); expect(r.code).toBe(0); expect(r.stdout).toMatch(/Usage:|Plan:/u);
    expect(r.stdout + r.stderr).not.toMatch(/server ready|listening|console token|Bearer|dhk_/iu);
    expect(await readdir(home)).toEqual([]);
  });
  it('refuses non-interactive implicit selection without starting OAuth or a server', async () => {
    const r = await cli(['--non-interactive']); expect(r.code).toBe(1); expect(r.stderr).toContain('Select --client');
    expect(await readdir(home)).toEqual([]);
  });
});
