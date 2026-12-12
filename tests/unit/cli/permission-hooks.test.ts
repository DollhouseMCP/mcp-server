import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { readHookProfile } from '../../../scripts/permission-hook-profile.mjs';

describe('offline remote hook installer CLI', () => {
  let home: string;
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'hosted-hook-cli-')); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });
  async function run(endpoint: string, token: string, tty = true) {
    const entry = pathToFileURL(resolve('src/cli/permission-hooks.ts')).href;
    const args = ['install', '--platform', 'claude-code', '--endpoint', endpoint, '--installation-id', randomUUID()];
    const fixture = `Object.defineProperty(process.stdin,'isTTY',{value:${tty}});Object.defineProperty(process.stderr,'isTTY',{value:${tty}});process.argv=['node','permission-hooks',...${JSON.stringify(args)}];await import(${JSON.stringify(entry)});`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', fixture], { env: { ...process.env, HOME: home, USERPROFILE: home,
      DOLLHOUSE_RUN_DIR: join(home, '.dollhouse', 'run'), NODE_ENV: 'test' }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000 });
    let stdout = '', stderr = '', sent = false;
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); if (!sent && stderr.includes('Hosted Hook Token (hidden;')) { sent = true; child.stdin.end(token + '\n'); } });
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => { child.once('error', reject); child.once('close', code => resolve({ code, stdout, stderr })); });
  }
  it('accepts the token only through a hidden owner prompt and never emits it or stores it in host command settings', async () => {
    const token = 'opaque-private-fixture'; const result = await run('https://hooks.example.test/hooks/v1/evaluate', token);
    expect(result).toEqual({ code: 0, stdout: '', stderr: expect.stringContaining('profile and wrapper installed') }); expect(result.stdout + result.stderr).not.toContain(token);
    expect((await readHookProfile(join(home, '.dollhouse', 'run'), 'claude_code'))?.token).toBe(token);
    expect(await readFile(join(home, '.claude', 'settings.json'), 'utf8')).not.toContain(token);
  });
  it('rejects plaintext remote targets before prompting and refuses non-interactive secret input', async () => {
    const invalid = await run('http://hooks.example.test/hooks/v1/evaluate', 'fixture');
    expect(invalid.code).toBe(1); expect(invalid.stderr).not.toContain('Hosted Hook Token (hidden;');
    const piped = await run('https://hooks.example.test/hooks/v1/evaluate', 'fixture', false);
    expect(piped.code).toBe(1); expect(piped.stderr).not.toContain('Hosted Hook Token (hidden;');
  });
});
