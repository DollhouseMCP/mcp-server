import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Secret, TOTP } from 'otpauth';
import { ConsoleTokenStore } from '../../../src/web/console/consoleToken.js';
import { hookHandoffActive } from '../../../scripts/permission-hook-profile.mjs';

async function enrolledStore(path: string) {
  const store = new ConsoleTokenStore(path);
  await store.ensureInitialized('Fixture');
  const enrollment = store.beginTotpEnrollment();
  const authenticator = new TOTP({ issuer: 'DollhouseMCP', label: 'fixture', algorithm: 'SHA1', digits: 6,
    period: 30, secret: Secret.fromBase32(enrollment.secret) });
  return store.confirmTotpEnrollment(enrollment.pendingId, authenticator.generate());
}

describe('offline owner CLI configured enrollment', () => {
  let home: string;
  let runDir: string;
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'owner-cli-')); runDir = join(home, 'private-runtime'); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });

  async function run(tokenFile: string, proof: string) {
    // Only the terminal is a fixture. Run the actual CLI, enrollment loader,
    // one-time proof verification and owner control against disposable files.
    const entry = pathToFileURL(resolve('src/cli/permission-hook-owner.ts')).href;
    const fixture = `Object.defineProperty(process.stdin, 'isTTY', {value:true});
      Object.defineProperty(process.stderr, 'isTTY', {value:true});
      process.argv = ['node', 'permission-hook-owner', 'handoff', '1'];
      await import(${JSON.stringify(entry)});`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', fixture], {
      env: { ...process.env, HOME: home, USERPROFILE: home, NODE_ENV: 'test',
        DOLLHOUSE_RUN_DIR: runDir, DOLLHOUSE_CONSOLE_TOKEN_FILE: tokenFile },
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000,
    });
    let stdout = '', stderr = '', sent = false;
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => {
      stderr += String(chunk);
      if (!sent && stderr.includes('Owner authenticator or backup code (hidden): ')) {
        sent = true;
        child.stdin.end(proof + '\n');
      }
    });
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveResult, reject) => {
      child.once('error', reject);
      child.once('close', code => resolveResult({ code, stdout, stderr }));
    });
  }

  it('uses the configured enrollment with no default enrollment and consumes its backup proof', async () => {
    const path = join(home, 'configured', 'owner.auth.json');
    const { backupCodes } = await enrolledStore(path);
    const result = await run(path, backupCodes[0]);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('Owner hook control completed');
    expect(result.stdout + result.stderr).not.toContain(backupCodes[0]);
    expect(await hookHandoffActive(runDir)).toBe(true);
    const restarted = new ConsoleTokenStore(path);
    await restarted.loadEnrolledOwner();
    expect(await restarted.verifyTotp(backupCodes[0])).toMatchObject({ ok: false });
  });

  it('never falls back to a separate default enrollment when the configured store is unenrolled', async () => {
    const { backupCodes } = await enrolledStore(join(home, '.dollhouse', 'run', 'console-token.auth.json'));
    const path = join(home, 'configured', 'owner.auth.json');
    await new ConsoleTokenStore(path).ensureInitialized('Unenrolled fixture');
    const result = await run(path, backupCodes[0]);
    expect(result.code).toBe(1);
    expect(result.stderr).not.toContain('Owner authenticator or backup code');
    expect(await hookHandoffActive(runDir)).toBe(false);
  });
});
