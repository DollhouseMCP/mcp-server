import { appHome, withMigrationHome } from '../../../helpers/fixtureHomes.cjs';
import { isolatedServerEnv } from '../../../helpers/isolated-server-env.cjs';
/**
 * Importable provision + boot helpers, shared by the Playwright real-auth config.
 *
 * NOTE: the jest globalSetup (globalSetup.ts) intentionally inlines an equivalent
 * copy of this logic — jest loads globalSetup OUTSIDE its module registry, so it
 * cannot import local `.ts` modules. Keep the two in sync (same env-var contract,
 * same port/DB defaults). Playwright's loader has no such restriction, so it
 * imports this module directly.
 */
import { spawn, type ChildProcess, execFile } from 'node:child_process';
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

import postgres from 'postgres';

const execFileAsync = promisify(execFile);

export const PORT = Number(process.env.E2E_PW_PORT ?? 3102);
export const HOST = '127.0.0.1';
export const BASE_URL = `http://localhost:${PORT}`;
export const DB_NAME = process.env.E2E_PW_DB_NAME ?? 'dollhousemcp_console_e2e_pw';
const APP_ROLE = 'dollhouse_app';
const APP_ROLE_CREDENTIAL = process.env.E2E_APP_PASSWORD ?? ['dollhouse', 'app', 'local'].join('_');
const SUPERUSER_TEMPLATE = process.env.E2E_PG_SUPERUSER_URL ?? localSuperuserUrl();

function localSuperuserUrl(): string {
  const url = new URL('postgres://localhost:5432/postgres');
  const localRoleCredential = ['doll', 'house'].join('');
  url.username = localRoleCredential;
  url.password = localRoleCredential;
  return url.toString();
}

export function superuserUrlFor(database: string): string {
  const url = new URL(SUPERUSER_TEMPLATE);
  url.pathname = `/${database}`;
  return url.toString();
}
function appDatabaseUrl(): string {
  const url = new URL(SUPERUSER_TEMPLATE);
  url.username = APP_ROLE;
  url.password = APP_ROLE_CREDENTIAL;
  url.pathname = `/${DB_NAME}`;
  return url.toString();
}

export async function waitForHealth(baseUrl: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.status === 200) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 500)); // NOSONAR S9382: health checks intentionally poll sequentially.
  }
  const detail = lastErr instanceof Error ? lastErr.message : 'unknown health-check failure';
  throw new Error(`[console-e2e/pw] app at ${baseUrl} not healthy in ${timeoutMs}ms: ${detail}`);
}

export async function provisionDatabase(): Promise<void> {
  const admin = postgres(superuserUrlFor('postgres'), { ssl: false, max: 1, onnotice: () => {} });
  try {
    const role = (await admin`SELECT 1 FROM pg_roles WHERE rolname = ${APP_ROLE}`).at(0);
    await admin.unsafe(`${role ? 'ALTER' : 'CREATE'} ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_ROLE_CREDENTIAL}' NOBYPASSRLS`);
    const db = (await admin`SELECT 1 FROM pg_database WHERE datname = ${DB_NAME}`).at(0);
    if (!db) await admin.unsafe(`CREATE DATABASE ${DB_NAME}`);
  } finally {
    await admin.end({ timeout: 5 });
  }
  const { stderr } = await withMigrationHome(migrationHome => execFileAsync(process.execPath, [path.join(process.cwd(), 'node_modules/drizzle-kit/bin.cjs'), 'migrate'], {
    env: isolatedServerEnv(migrationHome, { ...process.env, DOLLHOUSE_DATABASE_ADMIN_URL: superuserUrlFor(DB_NAME) }),
    cwd: process.cwd(), maxBuffer: 32 * 1024 * 1024,
  }));
  if (process.env.E2E_DEBUG && stderr) console.log('[pw migrate]', stderr);

  const onDb = postgres(superuserUrlFor(DB_NAME), { ssl: false, max: 1, onnotice: () => {} });
  try {
    await onDb.unsafe(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
    await onDb.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`);
    await onDb.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE}`);
    await onDb.unsafe(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_ROLE}`);
    await onDb.unsafe(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${APP_ROLE}`);
    await onDb.unsafe(`REVOKE INSERT, UPDATE, DELETE ON TABLE users FROM ${APP_ROLE}`);
    await onDb.unsafe(`GRANT USAGE ON SCHEMA drizzle TO ${APP_ROLE}`).catch(() => {});
    await onDb.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO ${APP_ROLE}`).catch(() => {});
  } finally {
    await onDb.end({ timeout: 5 });
  }
}

export interface BootedApp {
  child: ChildProcess;
  opaqueHmacKey: string;
  logPath: string;
}

export function createBootKeys() {
  const b64 = () => randomBytes(32).toString('base64');
  const hex = () => randomBytes(32).toString('hex');
  return {
    opaque: b64(), consoleKey: b64(), correlation: b64(), wrapping: b64(),
    cookie: hex(), invite: hex(), master: b64(),
  };
}

export function bootApp(runDir: string, options: { fresh?: boolean; keys?: ReturnType<typeof createBootKeys> } = {}): BootedApp {
  const homeDir = appHome(runDir, options);
  mkdirSync(path.join(runDir, 'logs'), { recursive: true });
  for (const d of ['cwd', 'run', 'portfolio', 'cache', 'logs']) mkdirSync(path.join(homeDir, d), { recursive: true });
  const keys = options.keys ?? createBootKeys();
  const opaqueHmacKey = keys.opaque;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'development',
    DOLLHOUSE_UNSAFE_NO_TLS: 'true',
    DOLLHOUSE_HTTP_HOST: HOST,
    DOLLHOUSE_HTTP_PORT: String(PORT),
    DOLLHOUSE_PUBLIC_BASE_URL: BASE_URL,
    DOLLHOUSE_HTTP_ALLOWED_HOSTS: 'localhost,127.0.0.1',
    DOLLHOUSE_TRUSTED_PROXIES: 'loopback',
    DOLLHOUSE_AUTH_ENABLED: 'true',
    DOLLHOUSE_AUTH_PROVIDER: 'embedded',
    DOLLHOUSE_AUTH_METHODS: 'local-password',
    DOLLHOUSE_AUTH_STORAGE_BACKEND: 'postgres',
    DOLLHOUSE_AUTH_OPEN_DCR: 'true',
    DOLLHOUSE_STORAGE_BACKEND: 'database',
    DOLLHOUSE_DATABASE_URL: appDatabaseUrl(),
    DOLLHOUSE_DATABASE_ADMIN_URL: superuserUrlFor(DB_NAME),
    DOLLHOUSE_DATABASE_SSL: 'disable',
    DOLLHOUSE_RATE_LIMIT_BACKEND: 'postgres',
    DOLLHOUSE_HTTP_WEB_CONSOLE: 'false',
    DOLLHOUSE_WEB_AUTH_ENABLED: 'false',
    DOLLHOUSE_WEB_CONSOLE_API_V1_ENABLED: 'true',
    DOLLHOUSE_WEB_CONSOLE_PRODUCTION_DATABASE_NAME: DB_NAME,
    DOLLHOUSE_WEB_CONSOLE_PRODUCTION_DATABASE_USER: APP_ROLE,
    DOLLHOUSE_WEB_CONSOLE_PORTFOLIO_WRITE_ROUTES_ENABLED: 'true',
    DOLLHOUSE_WEB_CONSOLE_OPAQUE_HMAC_KEY: opaqueHmacKey,
    DOLLHOUSE_WEB_CONSOLE_SECRET_ENCRYPTION_KEY: keys.consoleKey,
    DOLLHOUSE_WEB_CONSOLE_SECRET_ENCRYPTION_KEY_ID: 'web-console-e2e-pw-v1',
    DOLLHOUSE_WEB_CONSOLE_PROTECTED_CORRELATION_HMAC_KEY: keys.correlation,
    DOLLHOUSE_COOKIE_SIGNING_SECRET: keys.cookie,
    DOLLHOUSE_INVITE_TOKEN_SECRET: keys.invite,
    DOLLHOUSE_MASTER_ENCRYPTION_KEY: keys.master,
    DOLLHOUSE_DB_SECRET_WRITE_FORMAT: 'v2',
    DOLLHOUSE_DB_SECRET_KEK: keys.wrapping,
    DOLLHOUSE_DB_SECRET_KEK_ID: 'pw-db',
    DOLLHOUSE_SECURITY_MODE: 'strict',
    DOLLHOUSE_RUN_DIR: path.join(homeDir, 'run'),
    DOLLHOUSE_PORTFOLIO_DIR: path.join(homeDir, 'portfolio'),
    DOLLHOUSE_CACHE_DIR: path.join(homeDir, 'cache'),
    DOLLHOUSE_LOG_DIR: path.join(homeDir, 'logs'),
    GITHUB_TOKEN: '',
    GITHUB_TEST_TOKEN: '',
    TEST_GITHUB_TOKEN: '',
  };
  const logPath = path.join(runDir, 'logs', `pw-app-${randomBytes(4).toString('hex')}.log`);
  const logStream = createWriteStream(logPath, { flags: 'a' });
  const appEntry = process.env.E2E_APP_ENTRY ?? 'src/index.ts';
  const resolvedEntry = path.resolve(process.cwd(), appEntry);
  const runsTypeScript = appEntry.endsWith('.ts');
  const command = process.execPath;
  const args = runsTypeScript
    ? [path.resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs'), resolvedEntry, '--streamable-http']
    : [resolvedEntry, '--streamable-http'];
  const child = spawn(command, args, {
    cwd: path.join(homeDir, 'cwd'), env: isolatedServerEnv(homeDir, env), stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  child.stdout.pipe(logStream);
  child.stderr.pipe(logStream);
  return { child, opaqueHmacKey, logPath };
}

// Only the spawned test app can be restarted. Keep the ephemeral keys out of
// the pid file, command line, browser context and Playwright attachments.
export async function restartTestApp() {
  const runDir = path.join(process.cwd(), '.console-e2e-pw');
  const pid = Number(process.env.E2E_PW_INITIAL_PID);
  const encoded = process.env.E2E_PW_BOOT_KEYS;
  if (!Number.isSafeInteger(pid) || pid < 2 || !encoded) throw new Error('Missing Playwright boot state');
  const keys: ReturnType<typeof createBootKeys> = JSON.parse(encoded);
  process.kill(-pid, 'SIGTERM');
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { break; }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  const { child, logPath } = bootApp(runDir, { fresh: true, keys });
  writeFileSync(path.join(runDir, 'app.pid'), String(child.pid));
  await waitForHealth(BASE_URL, 90000);
  return { logPath, keys };
}
