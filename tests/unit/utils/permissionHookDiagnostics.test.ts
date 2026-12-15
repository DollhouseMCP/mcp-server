import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { execFile } from 'node:child_process';
import { appendFile, chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  appendPermissionDiagnostic,
  getPermissionDiagnosticPath,
  readLatestPermissionDiagnostic,
} from '../../../scripts/permission-hook-diagnostics.mjs';

const describePosix = process.getuid ? describe : describe.skip;
const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('../../../scripts/permission-hook-diagnostics.mjs', import.meta.url));

describePosix('private permission-hook diagnostics', () => {
  let home: string;
  let log: string;
  const base = { platform: 'codex', stage: 'curl_retry', outcome: 'retrying' };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'private-hook-diagnostics-'));
    log = getPermissionDiagnosticPath(join(home, 'run'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('uses mode 0600 and persists only allowlisted fields', async () => {
    const secret = 'fixture-private-tool-data';
    await appendPermissionDiagnostic(log, {
      ...base, toolName: 'Bash', elapsedMs: 1000, attempt: 1, timeoutSeconds: 5, curlExit: 28,
      rawInput: secret, toolInput: secret, payload: secret, response: secret,
    });
    const stored = await readFile(log, 'utf8');
    expect(stored).not.toContain(secret);
    expect(JSON.parse(stored)).toEqual({
      ...base, toolName: 'Bash', elapsedMs: 1000, attempt: 1, timeoutSeconds: 5, curlExit: 28,
      timestamp: expect.any(String),
    });
    expect((await stat(log)).mode & 0o777).toBe(0o600);
    expect(await readLatestPermissionDiagnostic(log)).toEqual(JSON.parse(stored));
  });

  it('rotates by size and retains every segment as a private file', async () => {
    await appendPermissionDiagnostic(log, { ...base, toolName: 'Tool1' });
    const oneRecord = (await stat(log)).size;
    for (const toolName of ['Tool2', 'Tool3', 'Tool4', 'Tool5']) {
      await appendPermissionDiagnostic(log, { ...base, toolName }, oneRecord + 8);
    }

    const segments = await readdir(dirname(log), { withFileTypes: true });
    const rotatedTools = [];
    for (const segment of segments.filter(entry => entry.isDirectory())) {
      expect(segment.name).toMatch(/^rotated-/);
      const rotation = join(dirname(log), segment.name);
      expect((await stat(rotation)).mode & 0o777).toBe(0o700);
      const stored = join(rotation, basename(log));
      rotatedTools.push(JSON.parse(await readFile(stored, 'utf8')).toolName);
      const info = await stat(stored);
      expect(info.mode & 0o777).toBe(0o600);
      expect(info.size).toBeLessThanOrEqual(oneRecord + 8);
    }
    expect(rotatedTools.sort()).toEqual(['Tool1', 'Tool2', 'Tool3', 'Tool4']);
    expect(await readLatestPermissionDiagnostic(log)).toMatchObject({ toolName: 'Tool5' });
    expect((await stat(log)).mode & 0o777).toBe(0o600);
  });

  it('leaves the historical archive and previous log untouched during rotation', async () => {
    const archiveDir = join(home, 'diagnostics-archive');
    const history = join(archiveDir, 'permission-hook-diagnostics-through-2026-11-27.jsonl');
    const previousLog = join(home, 'run', basename(log));
    await mkdir(archiveDir, { mode: 0o700 });
    await mkdir(dirname(previousLog), { mode: 0o700 });
    await writeFile(history, 'historical fixture', { mode: 0o600 });
    await writeFile(previousLog, '', { mode: 0o600 });

    await appendPermissionDiagnostic(log, { ...base, toolName: 'Tool1' });
    await appendPermissionDiagnostic(log, { ...base, toolName: 'Tool2' }, (await stat(log)).size);

    expect(await readdir(archiveDir)).toEqual([basename(history)]);
    expect(await readFile(history, 'utf8')).toBe('historical fixture');
    expect(await readFile(previousLog, 'utf8')).toBe('');
    expect((await stat(history)).mode & 0o777).toBe(0o600);
    expect((await stat(previousLog)).mode & 0o777).toBe(0o600);
  });

  it('leaves an existing nonprivate file unchanged', async () => {
    await mkdir(dirname(log), { recursive: true, mode: 0o700 });
    await writeFile(log, 'unmodified fixture');
    await chmod(log, 0o644);
    await expect(appendPermissionDiagnostic(log, base)).rejects.toThrow('private regular file');
    expect(await readFile(log, 'utf8')).toBe('unmodified fixture');
    expect((await stat(log)).mode & 0o777).toBe(0o644);
    expect(await readLatestPermissionDiagnostic(log)).toBeNull();
  });

  it('reads the latest complete record during a partial append', async () => {
    await appendPermissionDiagnostic(log, { ...base, toolName: 'Read' });
    await appendFile(log, '{"toolName":"Write"');
    expect(await readLatestPermissionDiagnostic(log)).toMatchObject({ toolName: 'Read' });
  });

  it('rotates a day-old active segment without deleting or rewriting it', async () => {
    await mkdir(dirname(log), { recursive: true, mode: 0o700 });
    const retained = JSON.stringify({ ...base, timestamp: '2000-01-01T00:00:00.000Z' }) + '\n';
    await writeFile(log, retained, { mode: 0o600 });
    await appendPermissionDiagnostic(log, { ...base, toolName: 'Read' });
    const segments = (await readdir(dirname(log), { withFileTypes: true })).filter(entry => entry.isDirectory());
    expect(segments).toHaveLength(1);
    expect(await readFile(join(dirname(log), segments[0].name, basename(log)), 'utf8')).toBe(retained);
    expect(await readLatestPermissionDiagnostic(log)).toMatchObject({ toolName: 'Read' });
    expect((await stat(log)).mode & 0o777).toBe(0o600);
  });

  it('records only fixed reason codes, never an arbitrary response or input reason', async () => {
    await appendPermissionDiagnostic(log, { ...base, reason: 'session_unavailable' });
    expect(await readLatestPermissionDiagnostic(log)).toMatchObject({ reason: 'session_unavailable' });
    await appendPermissionDiagnostic(log, { ...base, reason: 'private_fixture_value', payload: 'private_fixture_value' });
    expect(await readLatestPermissionDiagnostic(log)).not.toHaveProperty('reason');
    expect(await readFile(log, 'utf8')).not.toContain('private_fixture_value');
  });

  describe('CLI destination confinement', () => {
    const runCli = (target: string, runDir: string) => execFileAsync(process.execPath, [
      cli, target, 'codex', 'curl_retry', 'retrying', 'Bash', '1', '1', '5', '28',
    ], { env: { ...process.env, HOME: home, DOLLHOUSE_RUN_DIR: runDir }, timeout: 5000 });

    beforeEach(async () => {
      await mkdir(join(home, 'run'), { mode: 0o700 });
    });

    it('writes only the fixed private destination under the configured root', async () => {
      await expect(runCli(log, join(home, 'run'))).resolves.toMatchObject({ stdout: '', stderr: '' });
      expect(await readLatestPermissionDiagnostic(log)).toMatchObject({ ...base, toolName: 'Bash', curlExit: 28 });
      expect((await stat(log)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(log))).mode & 0o777).toBe(0o700);
    });

    it.each(['outside.jsonl', 'run-other/permission-hook-diagnostics/permission-hook-diagnostics.jsonl',
      'run/permission-hook-diagnostics/wrong.jsonl', 'run/permission-hook-diagnostics/../../escaped.jsonl'])(
      'refuses an arbitrary, sibling or traversal destination: %s', async relative => {
        const target = `${home}/${relative}`;
        await expect(runCli(target, join(home, 'run'))).rejects.toMatchObject({ code: 1, stdout: '', stderr: '' });
        await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readdir(join(home, 'run'))).toEqual([]);
      });

    it('refuses a missing runtime root without creating it', async () => {
      const missing = join(home, 'missing');
      await expect(runCli(getPermissionDiagnosticPath(missing), missing)).rejects.toMatchObject({ code: 1 });
      await expect(stat(missing)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('uses the private HOME runtime root when no override is configured', async () => {
      const runDir = join(home, '.dollhouse', 'run');
      await mkdir(runDir, { recursive: true, mode: 0o700 });
      const target = getPermissionDiagnosticPath(runDir);
      await execFileAsync(process.execPath, [cli, target, 'codex', 'authority_off', 'no_decision'], {
        env: { ...process.env, HOME: home, DOLLHOUSE_RUN_DIR: '' }, timeout: 5000,
      });
      expect(await readLatestPermissionDiagnostic(target)).toMatchObject({ stage: 'authority_off' });
    });

    it.each([0o770, 0o777])('refuses a writable runtime root (%i)', async mode => {
      await chmod(join(home, 'run'), mode);
      await expect(runCli(log, join(home, 'run'))).rejects.toMatchObject({ code: 1 });
      expect(await readdir(join(home, 'run'))).toEqual([]);
    });

    it('refuses a symlink runtime root', async () => {
      const alias = join(home, 'alias');
      await symlink(join(home, 'run'), alias);
      await expect(runCli(getPermissionDiagnosticPath(alias), alias)).rejects.toMatchObject({ code: 1 });
      expect(await readdir(join(home, 'run'))).toEqual([]);
    });

    it('does not follow a symlink diagnostics directory', async () => {
      const outside = join(home, 'outside');
      await mkdir(outside, { mode: 0o700 });
      await symlink(outside, dirname(log));
      await runCli(log, join(home, 'run'));
      expect(await readdir(outside)).toEqual([]);
    });

    it.each(['symlink', 'hardlink'])('refuses a %s log without changing its target', async kind => {
      await mkdir(dirname(log), { mode: 0o700 });
      const outside = join(home, 'retained.jsonl');
      await writeFile(outside, 'retained fixture', { mode: 0o600 });
      if (kind === 'symlink') await symlink(outside, log);
      else await link(outside, log);
      await expect(runCli(log, join(home, 'run'))).rejects.toMatchObject({ code: 1 });
      expect(await readFile(outside, 'utf8')).toBe('retained fixture');
    });
  });
});
