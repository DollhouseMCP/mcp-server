import { describe, expect, it } from '@jest/globals';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isolatedServerEnv } from '../helpers/isolated-server-env.cjs';

const TOKEN = 'console-token.auth.json';
const BASELINE = 'memories/system/dollhousemcp-baseline-knowledge.yaml';
const EXPLICIT = 'EXPLICIT_ROOT_SENTINEL';
const DEFAULT = 'FAKE_DEFAULT_SENTINEL';
type Listing = { totalCount: number; elements: Record<string, { name: string; filename: string }[]> };

async function addPersona(portfolio: string, name: string) {
  await mkdir(join(portfolio, 'personas'), { recursive: true });
  await writeFile(join(portfolio, 'personas', `${name}.md`),
    `---\nname: ${name}\ntype: persona\ndescription: Fixture persona\nversion: 1.0.0\nauthor: QA\n---\nTest persona.\n`);
}

// Include directory metadata to catch transient writes as well as changes to existing files.
async function snapshot(root: string) {
  const paths = ['', ...await readdir(root, { recursive: true })].sort();
  return Promise.all(paths.map(async name => {
    const file = join(root, name);
    const info = await stat(file, { bigint: true });
    const { ino, mode, mtimeNs, ctimeNs, size } = info;
    const bytes = info.isFile() ? await readFile(file) : undefined;
    return { name, ino, mode, mtimeNs, ctimeNs, size, bytes };
  }));
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  await new Promise<void>(done => server.close(() => done()));
  if (!address || typeof address === 'string') throw new Error('No test port');
  return address.port;
}

async function checkShell(base: string, explicit: boolean) {
  const response = await fetch(base);
  const html = await response.text();
  expect(response.headers.get('x-frame-options')).toBe('DENY');
  expect(response.headers.get('content-security-policy')?.split(';').map(rule => rule.trim()))
    .toContain("connect-src 'self' raw.githubusercontent.com");
  const stateDir = explicit ? '$DOLLHOUSE_STATE_DIR' : '~/.dollhouse';
  expect(html).toContain(`data-state-dir="${stateDir}"`);
  expect(html).toContain(`${stateDir}/license.json`);
  expect(html).not.toMatch(/<meta[^>]*x-frame-options/i);
  for (const file of ['js-yaml.min.js', 'purify.min.js']) {
    expect(html).toContain(`src="/vendor/${file}"`);
    const script = await fetch(`${base}/vendor/${file}`);
    expect(script.headers.get('content-type')).toContain('javascript');
    const body = await script.text();
    expect(body).not.toContain('sourceMappingURL');
    expect(html).toContain(`integrity="sha384-${createHash('sha384').update(body).digest('base64')}"`);
  }
  const token = /name="dollhouse-console-token" content="([a-f0-9]{64})"/.exec(html)?.[1];
  if (!token) throw new Error('Missing console token');
  return { authorization: `Bearer ${token}` };
}

async function checkStarters(list: Listing, portfolio: string, sentinel: boolean) {
  const expected = (await readdir(resolve('data'), { recursive: true }))
    .filter(file => file.includes(sep) && /\.(md|yaml)$/.test(file)).map(file => file.split(sep).join('/'));
  expect(expected).toHaveLength(51);
  expected.push(BASELINE);
  if (sentinel) expected.push(`personas/${EXPLICIT}.md`);
  const actual = Object.entries(list.elements).flatMap(([type, items]) => items.map(item => `${type}/${item.filename}`));
  expect(actual.sort()).toEqual(expected.sort());
  expect(list.totalCount).toBe(expected.length);
  const names = Object.values(list.elements).flat().map(item => item.name);
  expect(names).toEqual(expect.arrayContaining(['Creative Writer', 'dollhouse-upgrade-migration', 'dollhouse-migration-guide']));
  expect(names).not.toContain(DEFAULT);
  if (sentinel) expect(names).toContain(EXPLICIT);
  await Promise.all(expected.map(async file => expect((await stat(join(portfolio, file))).isFile()).toBe(true)));
}

async function checkListener(state: string, port: number, pid: number | undefined) {
  const run = join(state, 'run');
  const deadline = Date.now() + 10000;
  // The startup banner signals bind. Discovery is published asynchronously afterwards.
  const portFile = join(run, 'permission-server.port');
  while (Date.now() < deadline && !await readFile(portFile, 'utf8').catch(() => '')) await delay(25);
  expect(await readFile(portFile, 'utf8')).toBe(String(port));
  expect(JSON.parse(await readFile(join(run, 'console-leader.auth.lock'), 'utf8'))).toMatchObject({ pid, port });
}

async function exerciseConsole(root: string, home: string, scenario: string) {
  const explicit = scenario !== 'fresh';
  const portfolio = explicit ? join(root, 'explicit-portfolio') : join(home, 'DollhouseMCP', 'users', 'local-user', 'portfolio');
  const state = explicit ? join(root, 'explicit-state') : join(home, '.dollhouse');
  const tokenPath = join(state, 'run', TOKEN);
  const env = isolatedServerEnv(home, {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: root, TEMP: root, TMP: root,
    // Exercise first-request visibility independently of the normal delayed index write.
    DOLLHOUSE_INDEX_DEBOUNCE_MS: '30000',
    ...(explicit && { DOLLHOUSE_PORTFOLIO_DIR: portfolio, DOLLHOUSE_STATE_DIR: state }),
  });
  delete env.DOLLHOUSE_HOME_DIR;
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const args = [resolve('dist/index.js'), '--web', '--no-open'];
  if (scenario === 'empty') {
    // With no CLI port the console must read the selected state tree's config.
    await writeFile(join(state, 'config.yml'), `console:\n  port: ${port}\n`);
  } else {
    args.push(`--port=${port}`);
  }
  const child = spawn(process.execPath, args,
    { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let output = '';
  for (const stream of [child.stderr, child.stdout]) stream.on('data', chunk => { output += chunk; });
  try {
    const deadline = Date.now() + 90000;
    while (!output.includes('Session token:') && child.exitCode === null && Date.now() < deadline) await delay(50);
    expect(output).toContain(`Session token: ${tokenPath}`);
    expect((await stat(tokenPath)).isFile()).toBe(true);
    const headers = await checkShell(base, explicit);
    const get = async (route: string) => {
      const res = await fetch(`${base}/api/${route}`, { headers });
      expect(res.status).toBe(200);
      return res.json();
    };
    await checkStarters(await get('elements') as Listing, portfolio, scenario === 'sentinel');
    await checkListener(state, port, child.pid);
    // The initial Setup tab also reconciles permission hook files on disk.
    await get('setup/detect');
    await get('setup/license');
    expect(await get('pages')).toMatchObject({ directory: join(explicit ? state : resolve(portfolio, '..'), 'pages') });
    const health = await get('health') as { permissionHooks: { diagnosticsPath: string } };
    expect(health.permissionHooks.diagnosticsPath.startsWith(join(state, 'run') + sep)).toBe(true);
    expect(JSON.stringify(await get('logs?limit=500'))).not.toContain('ENOENT');
  } finally {
    child.kill();
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    await closed;
    clearTimeout(force);
  }
  expect(output).not.toMatch(/ENOENT|Failed to (list|load)|bootstrap failed|\[ERROR\]/i);
}

describe('built standalone --web startup (#3500)', () => {
  it.each(['fresh', 'sentinel', 'empty'])('uses the intended portfolio and state on %s startup', async scenario => {
    const root = await mkdtemp(join(tmpdir(), 'web-startup-'));
    try {
      const home = join(root, 'fake-home');
      await mkdir(home);
      if (scenario !== 'fresh') {
        await addPersona(join(home, '.dollhouse', 'portfolio'), DEFAULT);
        await mkdir(join(root, 'explicit-state'));
        const portfolio = join(root, 'explicit-portfolio');
        if (scenario === 'sentinel') await addPersona(portfolio, EXPLICIT);
        else await mkdir(portfolio);
      }
      const before = await snapshot(home);
      await exerciseConsole(root, home, scenario);
      if (scenario !== 'fresh') expect(await snapshot(home)).toEqual(before);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120000);
});
