import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { COMPANION_SOURCES } from '../../src/constants/companionSources.js';
import { DEFAULT_HOOK_ORIGIN, HookCliError } from '../../src/utils/hookCliDevice.js';

export const usage = `  dollhouse-hooks companion token mint --label LABEL --source ${COMPANION_SOURCES.join('|')}
    [--expires-days 1..365] [--quiet | --keychain [--keychain-service SERVICE]]
  dollhouse-hooks companion token list [--json]
  dollhouse-hooks companion token revoke TOKEN_ID
  All Companion commands accept --endpoint HTTPS_ORIGIN and use
  DOLLHOUSE_CONSOLE_SESSION and DOLLHOUSE_CONSOLE_CSRF from the same Console sign-in.`;

const path = '/api/v1/me/companion/ingest-tokens';
const uuid = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;
const sources = new Set<string>(COMPANION_SOURCES);
const invalid = 'Invalid Companion response. Check your tokens in the Console.';
const string = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const options = {
  endpoint: string, label: string, source: string, 'expires-days': string,
  quiet: flag, keychain: flag, 'keychain-service': string, json: flag,
};

function parse(args: string[]) {
  const [resource, action, ...rest] = args;
  if (resource !== 'token' || !['mint', 'list', 'revoke'].includes(action)) throw new HookCliError(usage);
  const allowed = new Set(['endpoint']);
  if (action === 'list') allowed.add('json');
  if (action === 'mint') {
    for (const key of ['label', 'source', 'expires-days', 'quiet', 'keychain', 'keychain-service']) allowed.add(key);
  }
  try {
    const { values, tokens, positionals } = parseArgs({ args: rest, options, tokens: true, allowPositionals: true });
    for (const token of tokens) {
      if (token.kind === 'option' && !allowed.delete(token.name)) throw new Error('Unexpected or duplicate Companion option.');
    }
    if (action === 'revoke' ? positionals.length !== 1 || !uuid.test(positionals[0]) : positionals.length !== 0) {
      throw new Error('Invalid positional arguments for Companion token command.');
    }
    return { action, values, id: positionals[0] };
  } catch {
    // parseArgs errors include arbitrary arguments.
    throw new HookCliError(usage);
  }
}

type Values = ReturnType<typeof parse>['values'];

function originFor(raw = DEFAULT_HOOK_ORIGIN) {
  try {
    const url = new URL(raw);
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    if ((local || url.protocol === 'https:') && (raw === url.origin || raw === url.origin + '/')) return url.origin;
  } catch { /* Parser errors may include userinfo. */ }
  throw new HookCliError('Use an HTTPS Console origin for --endpoint. HTTP is limited to localhost and 127.0.0.1.');
}

function headers(origin: string) {
  const session = process.env.DOLLHOUSE_CONSOLE_SESSION;
  const csrf = process.env.DOLLHOUSE_CONSOLE_CSRF;
  const credential = /^[A-Za-z0-9_-]{1,3500}$/u;
  if (!session || !csrf || !credential.test(session) || !credential.test(csrf)) {
    throw new HookCliError('Set DOLLHOUSE_CONSOLE_SESSION and DOLLHOUSE_CONSOLE_CSRF from the same Console sign-in.');
  }
  return {
    accept: 'application/json', cookie: `dh_session=${session}; dh_csrf=${csrf}`,
    origin, 'x-console-request': '1', 'x-csrf-token': csrf, 'idempotency-key': randomUUID(),
  };
}

async function request(origin: string, method: string, suffix = '', body?: object) {
  if (origin.startsWith('https:') && process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new HookCliError('Enable TLS certificate verification before using the Console.');
  }
  const auth = headers(origin);
  const response = await fetch(origin + path + suffix, {
    method, redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: body ? { ...auth, 'content-type': 'application/json' } : auth,
    body: body && JSON.stringify(body),
  }).catch(() => null);
  if (!response) throw new HookCliError('Could not reach the Console. Check --endpoint and the connection.');
  if (response.status === 401 || response.status === 403) throw new HookCliError('Sign in again and refresh both Console credentials.');
  if (response.status !== (method === 'POST' ? 201 : 200)) {
    throw new HookCliError(`Companion request failed (HTTP ${response.status}).`);
  }
  return response.json().catch(() => { throw new HookCliError(invalid); });
}

function validLabel(label: unknown): label is string {
  return typeof label === 'string' && !!label.trim() && label.length <= 128 &&
    !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(label) && !/dhc_ing_[A-Za-z0-9_-]{43}/u.test(label);
}

function mintInput(values: Values) {
  const label = values.label?.normalize('NFC').trim();
  const source = values.source;
  const days = values['expires-days'] ?? '30';
  if (!validLabel(label) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(values.label ?? '')) {
    throw new HookCliError('Use --label with 1–128 visible characters.');
  }
  if (!source || !sources.has(source)) throw new HookCliError(`Choose --source from ${COMPANION_SOURCES.join(', ')}.`);
  if (!/^[1-9]\d{0,2}$/u.test(days) || Number(days) > 365) throw new HookCliError('Use --expires-days from 1 to 365.');
  return { label, source_scope: source, expires_in_days: Number(days) };
}

function keychainService(values: Values, platform: string) {
  if (!values.keychain && values['keychain-service'] === undefined) return;
  if (values.quiet) throw new HookCliError('Choose either --quiet or Keychain storage.');
  if (platform !== 'darwin') throw new HookCliError('Keychain requires macOS. Pipe --quiet to your secret manager instead.');
  const service = values['keychain-service'] ?? 'DollhouseMCP.Companion';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(service)) throw new HookCliError('Use a simple Keychain service name (letters, digits, dot, dash, underscore).');
  return service;
}

function saveToken(service: string, id: string, token: string, execute: typeof execFile) {
  // security -i accepts commands over stdin. All three fields are single,
  // allowlisted words. Keep both the token and Console credentials out of argv/env.
  return new Promise<void>((resolve, reject) => {
    const fail = () => reject(new HookCliError(`Keychain save failed. Revoke ${id} before minting again.`));
    const child = execute('/usr/bin/security', ['-i'], { timeout: 15_000, env: {} }, (error, _out, stderr) => {
      if (error || stderr.replaceAll('security>', '').trim()) fail();
      else resolve();
    });
    child.stdin?.on('error', fail);
    child.stdin?.end(`add-generic-password -a ${id} -s ${service} -w ${token}\n`);
  });
}

async function mint(origin: string, values: Values, platform: string, execute: typeof execFile) {
  const input = mintInput(values);
  const service = keychainService(values, platform);
  const result = await request(origin, 'POST', '', input);
  const { token, token_id: id } = result ?? {};
  if (typeof token !== 'string' || !/^dhc_ing_[A-Za-z0-9_-]{43}$/u.test(token) ||
      typeof id !== 'string' || !uuid.test(id)) throw new HookCliError(invalid);
  if (service) {
    await saveToken(service, id, token, execute);
    return `Saved in Keychain under service ${service}, account ${id}.`;
  }
  return values.quiet ? token : `Token ${id} (shown once)\n${token}`;
}

function timestamp(value: unknown) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new HookCliError(invalid);
  return new Date(value).toISOString();
}

function activeToken(row: Record<string, unknown>) {
  const { token_id, source_scope, created_at, expires_at, last_used_at } = row;
  // Older servers accepted Unicode line and paragraph separators in labels.
  const label = typeof row.label === 'string' ? row.label.replaceAll(/[\p{Zl}\p{Zp}]/gu, ' ') : row.label;
  if (typeof token_id !== 'string' || !uuid.test(token_id) || !validLabel(label) ||
      typeof source_scope !== 'string' || !sources.has(source_scope)) throw new HookCliError(invalid);
  return {
    token_id, label, source_scope, created_at: timestamp(created_at), expires_at: timestamp(expires_at),
    last_used_at: last_used_at === null ? null : timestamp(last_used_at), status: 'active',
  };
}

async function list(origin: string, json = false) {
  const body = await request(origin, 'GET');
  if (!Array.isArray(body?.tokens)) throw new HookCliError(invalid);
  const rows: Record<string, unknown>[] = body.tokens;
  const tokens = rows.filter(row => row?.status === 'active').map(activeToken);
  if (json) return JSON.stringify({ tokens });
  if (!tokens.length) return 'No active Companion tokens.';
  return ['ID\tLabel\tScope\tCreated\tExpires\tLast used', ...tokens.map(t =>
    [t.token_id, t.label, t.source_scope, t.created_at, t.expires_at, t.last_used_at ?? 'Never'].join('\t'))].join('\n');
}

export async function runCompanion(args: string[], platform = process.platform, execute = execFile) {
  const { action, values, id } = parse(args);
  const origin = originFor(values.endpoint);
  if (action === 'mint') return mint(origin, values, platform, execute);
  if (action === 'list') return list(origin, values.json);
  const result = await request(origin, 'DELETE', '/' + id);
  if (result?.revoked !== true || result.token_id !== id) throw new HookCliError(invalid);
  return `Revoked ${id}.`;
}
