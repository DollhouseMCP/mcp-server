import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { STDIO_DEFAULT_USER_ID } from '../../../src/context/StdioSession.js';
import { MIGRATION_MARKER_FILENAME } from '../../../src/paths/LegacyDetectingPathResolver.js';
import { IMPORT_FILE_BYTES } from '../../../src/web-console/ui/portfolio-import-source.js';
import { exportBundle, importReport } from '../../helpers/web-console/portfolioImportClient.js';

const { mkdir, mkdtemp, rm, truncate, writeFile } = fs;
const readdir = jest.fn(fs.readdir);
jest.unstable_mockModule('node:fs/promises', () => ({ ...fs, readdir }));
const { runPortfolioCli } = await import('../../../src/cli/portfolio-import.js');

const ORIGIN = 'https://console.example.test';
const BASE = ['import', '--url', ORIGIN];
const SESSION = 'test-session-credential';
const CSRF = 'test-csrf-credential';
const PRIVATE = 'Private imported element body';
const REVIEW_SKILL = `---\nname: Review\n---\n${PRIVATE}`;
const LOCAL_PORTFOLIO = ['users', STDIO_DEFAULT_USER_ID, 'portfolio'];

function dependencies() {
  const fetcher = jest.fn<typeof fetch>().mockImplementation(async (_url, request) => {
    const body = JSON.parse(String(request?.body));
    return Response.json(importReport((body.items ?? body.elements).length));
  });
  return {
    env: { DOLLHOUSE_CONSOLE_SESSION: SESSION, DOLLHOUSE_CONSOLE_CSRF: CSRF },
    write: jest.fn<(line: string) => void>(),
    readToken: jest.fn<() => Promise<string>>().mockResolvedValue(SESSION),
    wait: jest.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined),
    fetcher,
  };
}

describe('dollhouse-portfolio import', () => {
  let directory: string;
  let bundle: string;
  beforeEach(async () => {
    readdir.mockClear();
    directory = await mkdtemp(join(tmpdir(), 'portfolio-import-cli-'));
    bundle = join(directory, 'export.json');
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it('previews a folder by default and sends the Console session with its CSRF binding', async () => {
    const deps = dependencies();
    await mkdir(join(directory, 'skills', 'nested'), { recursive: true });
    await writeFile(join(directory, 'skills', 'nested', 'review.md'), REVIEW_SKILL);
    await writeFile(join(directory, 'skills', '.DS_Store'), 'ignored');
    await writeFile(join(directory, 'skills', 'oversized.md'), Buffer.alloc(IMPORT_FILE_BYTES + 1));
    const env = { ...deps.env, DOLLHOUSE_HOME_DIR: directory, DOLLHOUSE_PORTFOLIO_DIR: join(directory, 'other') };
    expect(await runPortfolioCli([...BASE, '--portfolio-dir', directory], { ...deps, env })).toBe(0);
    expect(deps.fetcher).toHaveBeenCalledTimes(1);
    const [url, request] = deps.fetcher.mock.calls[0];
    expect(url).toBe(ORIGIN + '/api/v1/me/portfolio/import');
    expect(request).toMatchObject({ redirect: 'manual', headers: {
      cookie: `dh_session=${SESSION}; dh_csrf=${CSRF}`, origin: ORIGIN,
      'x-console-request': '1', 'x-csrf-token': CSRF, 'idempotency-key': expect.any(String),
    } });
    expect(JSON.parse(String(request?.body))).toMatchObject({
      mode: 'dry_run', onConflict: 'skip', items: [{ name: 'Review', content: PRIVATE, type: 'skills' }],
    });
    const output = JSON.stringify(deps.write.mock.calls);
    expect(output).toContain('Dry-run preview');
    expect(output).toContain('Estimated quota impact');
    expect(output).toContain('1 invalid');
    expect(output).toContain('exceeded the upload limits');
    for (const secret of [SESSION, CSRF, PRIVATE, 'Review']) expect(output).not.toContain(secret);
  });

  it.each(['personas', 'skills', 'templates', 'agents', 'memories', 'ensembles'])(
    'never lists backup directory contents under %s', async type => {
      const deps = dependencies();
      const typeDir = join(directory, type);
      const nestedDir = join(typeDir, 'nested');
      for (const backupDir of [join(typeDir, 'backups'), join(typeDir, 'backup'), join(nestedDir, 'Backups')]) {
        await mkdir(backupDir, { recursive: true });
        await writeFile(join(backupDir, 'old.md'), '---\nname: Old\n---\n');
      }
      await writeFile(join(nestedDir, 'database-backup-guide.md'), REVIEW_SKILL);
      await writeFile(join(typeDir, '_index.json'), '{"name":"Generated Index"}');

      expect(await runPortfolioCli([...BASE, '--portfolio-dir', directory], deps)).toBe(0);
      expect(readdir.mock.calls.map(([path]) => path)).toEqual([directory, typeDir, nestedDir]);
      expect(deps.fetcher).toHaveBeenCalledTimes(1);
      const [, request] = deps.fetcher.mock.calls[0];
      expect(JSON.parse(String(request?.body)).items).toMatchObject([{ name: 'Review', type }]);
    },
  );

  it.each([
    { layout: 'fresh per-user', portfolio: ['DollhouseMCP', ...LOCAL_PORTFOLIO] },
    { layout: 'migrated per-user', portfolio: ['.dollhouse', ...LOCAL_PORTFOLIO], migrated: true },
    { layout: 'legacy flat', portfolio: ['.dollhouse', 'portfolio'] },
    { layout: 'custom per-user', portfolio: ['custom', 'users', 'custom-user', 'portfolio'], override: 'custom', user: 'custom-user' },
    { layout: 'custom flat', portfolio: ['custom'], override: 'custom' },
    { layout: 'flat with database environment', portfolio: ['.dollhouse', 'portfolio'], backend: 'database' },
  ])('reads the $layout portfolio when no source flag is passed', async ({ portfolio, migrated, override, user, backend }) => {
    const deps = dependencies();
    const env: NodeJS.ProcessEnv = { ...deps.env, DOLLHOUSE_HOME_DIR: directory, DOLLHOUSE_USER: user, DOLLHOUSE_STORAGE_BACKEND: backend };
    if (override) env.DOLLHOUSE_PORTFOLIO_DIR = join(directory, override);
    const typeDir = join(directory, ...portfolio, 'skills');
    await mkdir(typeDir, { recursive: true });
    await writeFile(join(typeDir, 'review.md'), REVIEW_SKILL);
    if (migrated) await writeFile(join(directory, '.dollhouse', MIGRATION_MARKER_FILENAME), '');

    expect(await runPortfolioCli(BASE, { ...deps, env })).toBe(0);
    expect(deps.fetcher).toHaveBeenCalledTimes(1);
    const [, request] = deps.fetcher.mock.calls[0];
    expect(JSON.parse(String(request?.body)).items).toMatchObject([{ name: 'Review', type: 'skills' }]);
  });

  it('rejects an oversized bundle before parsing it', async () => {
    const deps = dependencies();
    await writeFile(bundle, '');
    await truncate(bundle, 64 * 1024 * 1024 + 1);
    expect(await runPortfolioCli([...BASE, '--bundle', bundle], deps)).toBe(1);
    expect(deps.write).toHaveBeenCalledWith(expect.stringContaining('exceeds 64 MiB'));
    expect(deps.fetcher).not.toHaveBeenCalled();
  });

  it('rejects a directory passed as a bundle', async () => {
    const deps = dependencies();
    expect(await runPortfolioCli([...BASE, '--bundle', directory], deps)).toBe(1);
    expect(deps.write).toHaveBeenCalledWith(expect.stringContaining('regular portfolio export file'));
    expect(deps.fetcher).not.toHaveBeenCalled();
  });

  it('blocks decoded YAML memory credentials before sending an export', async () => {
    const deps = dependencies();
    const exported = exportBundle(1);
    Object.assign(exported.elements[0], {
      type: 'memories', content: String.raw`entries:
  - content: "api\u005fkey=SyntheticFixture1234"`,
    });
    exported.counts_by_type.personas = 0;
    exported.counts_by_type.memories = 1;
    await writeFile(bundle, JSON.stringify(exported));
    expect(await runPortfolioCli([...BASE, '--bundle', bundle], deps)).toBe(1);
    expect(deps.fetcher).not.toHaveBeenCalled();
  });

  it('commits an exported bundle only on request, with stable keys during rate-limit retries', async () => {
    const deps = dependencies();
    deps.fetcher.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '2' } }));
    await writeFile(bundle, JSON.stringify(exportBundle(1001, PRIVATE)));
    expect(await runPortfolioCli([...BASE, '--bundle', bundle, '--commit', '--on-conflict=rename', '--token-stdin'], deps)).toBe(0);
    expect(deps.readToken).toHaveBeenCalledTimes(1);
    expect(deps.wait).toHaveBeenCalledWith(2000);
    const calls = deps.fetcher.mock.calls.map(([, request]) => request!);
    const keys = calls.map(request => new Headers(request.headers).get('idempotency-key'));
    expect(keys[0]).toBe(keys[1]);
    expect(new Set(keys).size).toBe(6);
    for (const key of keys) expect(key).toMatch(/^[a-f0-9-]{36}$/u);
    expect(calls.slice(1).map(request => JSON.parse(String(request.body)).total_elements)).toEqual([200, 200, 200, 200, 200, 1]);
    for (const request of calls) {
      expect(JSON.parse(String(request.body))).toMatchObject({ mode: 'commit', onConflict: 'rename' });
    }
    expect(deps.write).toHaveBeenCalledWith(expect.stringContaining('1001 new'));
  });

  it('stops on failure, reports completed chunks, and omits untrusted details in the output', async () => {
    const deps = dependencies();
    deps.fetcher.mockResolvedValueOnce(Response.json(importReport(200)));
    deps.fetcher.mockResolvedValueOnce(Response.json({ detail: PRIVATE + SESSION }, { status: 402 }));
    await writeFile(bundle, JSON.stringify(exportBundle(401, PRIVATE)));
    expect(await runPortfolioCli([...BASE, '--bundle', bundle, '--commit'], deps)).toBe(1);
    expect(deps.fetcher).toHaveBeenCalledTimes(2);
    expect(deps.write).toHaveBeenCalledWith(expect.stringContaining('1 of 3 chunks confirmed'));
    expect(deps.write).toHaveBeenCalledWith(expect.stringContaining('read-only grace'));
    expect(JSON.stringify(deps.write.mock.calls)).not.toContain(PRIVATE);
    expect(JSON.stringify(deps.write.mock.calls)).not.toContain(SESSION);
  });

  it('groups server rejection reasons without printing unrecognized reasons or source filenames', async () => {
    const deps = dependencies();
    await writeFile(bundle, JSON.stringify(exportBundle(4, PRIVATE)));
    deps.fetcher.mockResolvedValueOnce(Response.json({
      ...importReport(4),
      items: ['missing_content', 'security_content_rejected', 'missing_content', PRIVATE]
        .map((reason, index) => ({ index, outcome: 'invalid', reason })),
    }));
    expect(await runPortfolioCli([...BASE, '--bundle', bundle, '--commit'], deps)).toBe(1);
    expect(deps.write).toHaveBeenCalledWith(
      'Validation issues: 2 missing content, 1 blocked by security scan, 1 invalid definition',
    );
    const output = JSON.stringify(deps.write.mock.calls);
    expect(output).not.toContain(PRIVATE);
    expect(output).not.toContain(bundle);
  });

  it('stops after two Retry-After waits and retains one idempotency key for the chunk', async () => {
    const deps = dependencies();
    deps.fetcher.mockImplementation(() => Promise.resolve(
      new Response(null, { status: 429, headers: { 'retry-after': '3' } }),
    ));
    await writeFile(bundle, JSON.stringify(exportBundle(1)));
    expect(await runPortfolioCli([...BASE, '--bundle', bundle], deps)).toBe(1);
    expect(deps.wait.mock.calls).toEqual([[3000], [3000]]);
    expect(deps.fetcher).toHaveBeenCalledTimes(3);
    const keys = deps.fetcher.mock.calls.map(([, request]) => new Headers(request?.headers).get('idempotency-key'));
    expect(new Set(keys).size).toBe(1);
    expect(deps.write).toHaveBeenCalledWith(expect.stringContaining('Try again in 3 seconds'));
  });

  it('rejects conflicting options, raw token flags, and insecure origins without sending requests', async () => {
    const deps = dependencies();
    for (const args of [
      [...BASE, '--bundle', bundle, '--portfolio-dir', directory],
      [...BASE, '--dry-run', '--commit'],
      [...BASE, '--token', SESSION],
      ['import', '--url', 'http://console.example.test'],
      ['import', '--url', `https://${SESSION}@console.example.test`],
    ]) {
      expect(await runPortfolioCli(args, deps)).toBe(1);
    }
    expect(deps.fetcher).not.toHaveBeenCalled();
    expect(JSON.stringify(deps.write.mock.calls)).not.toContain(SESSION);
  });
});
