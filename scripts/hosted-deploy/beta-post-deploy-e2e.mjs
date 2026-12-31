#!/usr/bin/env node
/** Offline tests: tests/unit/hosted-deploy/beta-post-deploy-e2e.test.ts */
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';

const BETA = new URL('https://beta.dollhousemcp.com');
const PRODUCTION = 'mcp.dollhousemcp.com';
const ELEMENTS = '/api/v1/me/portfolio/elements';
const TEMPLATES = ELEMENTS + '/templates';
const GATEWAY = '/api/v1/me/supervision-gateway/status';
const EVENTS = '/api/v1/companion/events';
const PUSH_KEYS = EVENTS + '/push-keys';
const REPLIES = EVENTS + '/replies';
const HOOK = '/hooks/v1/evaluate';
const READ = { tool_name: 'Read', input: { file_path: 'README.md' } };
const MAX_CONSOLE_MS = 5000;
const HELP = `Usage: node scripts/hosted-deploy/beta-post-deploy-e2e.mjs [options]
  --base-url <origin>          Defaults to ${BETA.origin} (HTTP only on loopback).
  --allow-custom-host          Trust another HTTPS host with test credentials.
  --allow-production-readonly  Permit production and disable every non-GET on any target.
  --env-file <path>            POSIX owner-only 0600 dotenv file. Environment takes precedence.
  --require-auth               Fail if any authenticated scenario is skipped.
  --json-out <path>            Create a new JSON receipt.
  --md-out <path>              Create a new Markdown summary.

Keep files under the working, home or temporary directory. Paths cannot contain
.. segments. The parent directory must already exist.

Use a dedicated test account. Supply credentials only in the environment or file.
  BETA_E2E_AUTH_TOKEN          dh_session=<value>; dh_csrf=<value>
                               A raw session value alone enables console reads.
                               A dhc_ing_ token is a companion-only fallback.
  BETA_E2E_COMPANION_TOKEN     Companion producer ingest token
  BETA_E2E_HOOK_TOKEN          Hosted hook credential
  BETA_E2E_HOOK_INSTALLATION_ID  Matching installation with a live session or baseline

The canary is a temporary template. Hook probes only evaluate policy. Normal
server audit records are retained. No notifications are sent or acknowledged.`;

// Only locally authored messages may cross the reporting boundary. In
// particular, fetch, JSON parse, filesystem and CLI errors can echo input.
class CheckError extends Error {}

function check(condition, message) {
  if (!condition) throw new CheckError(message);
}

function diagnostic(error) {
  return error instanceof CheckError ? error.message : 'Request or response processing failed.';
}

function argumentsForRun(args) {
  const flag = Object.freeze({ type: 'boolean' });
  const value = Object.freeze({ type: 'string' });
  try {
    return parseArgs({ args, options: {
      help: flag, 'base-url': value, 'env-file': value, 'json-out': value, 'md-out': value,
      'allow-production-readonly': flag, 'allow-custom-host': flag, 'require-auth': flag,
    } }).values;
  } catch {
    throw new CheckError('Invalid arguments. Use --help for usage.');
  }
}

function target(raw, readOnly, allowCustomHost) {
  const invalid = 'Expected an HTTPS origin or HTTP loopback origin without credentials, path, query or fragment.';
  check(/^https?:\/\/[^\s/?#@\\]+\/?$/iu.test(raw) && URL.canParse(raw), invalid);
  const url = new URL(raw);
  const host = url.hostname;
  check(host && !host.endsWith('.'), 'Expected a hostname without a trailing dot.');
  const local = host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/u.test(host);
  check(url.protocol === 'https:' || local, invalid);
  if (host === PRODUCTION) {
    check(readOnly, 'Production refused. Use --allow-production-readonly for GET requests only.');
  } else {
    check(local || host === BETA.hostname || allowCustomHost,
      'Unrecognized host. Use --allow-custom-host only for a trusted HTTPS host.');
  }
  return url.origin;
}

function cliRoots() {
  const roots = [process.cwd(), os.homedir(), os.tmpdir()];
  // macOS normally sets TMPDIR under /var/folders and also provides /tmp.
  if (process.platform === 'darwin') roots.push('/tmp');
  const canonical = roots.flatMap(root => {
    try {
      return [realpathSync(root)];
    } catch {
      // A container may have no home directory. Never trust an unresolved root.
      return [];
    }
  });
  check(canonical.length > 0, 'Could not resolve any allowed directory.');
  return canonical;
}

function resolveSafeCliPath(rawPath, { allowedRoots, label }) {
  if (!rawPath.trim() || rawPath.includes('\0') || rawPath.split(/[\\/]/u).includes('..')) {
    throw new CheckError(`Invalid ${label} path. Use a nonempty filename without NUL bytes or .. segments.`);
  }
  const candidate = path.resolve(rawPath);
  // Resolve directory links only. Receipts are new files, and O_NOFOLLOW
  // must see the original leaf if the env file itself is a symlink.
  let parent;
  try {
    parent = realpathSync(path.dirname(candidate));
  } catch {
    throw new CheckError(`Cannot resolve the parent directory for ${label}.`);
  }
  const resolved = path.join(parent, path.basename(candidate));
  for (const root of allowedRoots) {
    if (resolved === root || resolved.startsWith(root + path.sep)) return resolved;
  }
  throw new CheckError(`${label} resolves outside the working, home or temporary directory.`);
}

function readPrivateFile(rawPath) {
  check(typeof process.getuid === 'function',
    '--env-file requires POSIX ownership and mode checks. Use environment variables on this platform.');
  const filePath = resolveSafeCliPath(rawPath, { allowedRoots: cliRoots(), label: '--env-file' });
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    check(file.isFile() && file.uid === process.getuid() && (file.mode & 0o7777) === 0o600 &&
      file.size <= 65536, 'Expected a regular 0600 env file owned by the current user, at most 64 KiB.');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function readEnvironment(path) {
  if (path === undefined) return {};
  try {
    return parseEnv(readPrivateFile(path));
  } catch (error) {
    if (error instanceof CheckError) throw error;
    throw new CheckError('Could not read or parse the 0600 env file.');
  }
}

function consoleCookies(value) {
  if (!value) return {};
  if (!value.includes('=')) return { session: value };
  const cookies = new Map();
  for (const part of value.split(';')) {
    const [name, token] = part.trim().split('=');
    check(['dh_session', 'dh_csrf'].includes(name) && token && !cookies.has(name) &&
      part.trim() === name + '=' + token, 'Invalid console cookie pair.');
    cookies.set(name, token);
  }
  check(cookies.has('dh_session'), 'A console session is required with CSRF.');
  return { session: cookies.get('dh_session'), csrf: cookies.get('dh_csrf') };
}

function credentials(environment, file) {
  const get = key => (environment[key] ?? file[key])?.trim();
  const auth = get('BETA_E2E_AUTH_TOKEN');
  // Producer routes require a dedicated ingest bearer. Never forward a
  // console cookie to a producer or hook, or an ingest token to the console.
  const ingest = auth?.startsWith('dhc_ing_');
  const values = {
    ...consoleCookies(ingest ? undefined : auth),
    companion: get('BETA_E2E_COMPANION_TOKEN') ?? (ingest ? auth : undefined),
    hook: get('BETA_E2E_HOOK_TOKEN'),
    installation: get('BETA_E2E_HOOK_INSTALLATION_ID'),
  };
  for (const value of Object.values(values)) {
    check(!value || /^[\w.~-]{1,8192}$/u.test(value), 'Invalid credential format.');
  }
  return values;
}

/** @typedef {{method?: string, expected?: number[], body?: object, format?: string,
 *             consoleAuth?: boolean, bearer?: string, etag?: string}} RequestOptions */

function requestHeaders(ctx, options) {
  const { consoleAuth, bearer, method = 'GET', body, etag } = options;
  const headers = { accept: options.format === 'text' ? '*/*' : 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (bearer) headers.authorization = 'Bearer ' + bearer;
  if (etag) headers['if-match'] = etag;
  if (consoleAuth) {
    headers.cookie = 'dh_session=' + ctx.auth.session;
    if (method !== 'GET') {
      headers.cookie += '; dh_csrf=' + ctx.auth.csrf;
      headers['x-csrf-token'] = ctx.auth.csrf;
      headers['x-console-request'] = '1';
      headers.origin = ctx.origin;
      headers['idempotency-key'] = randomUUID();
    }
  }
  return headers;
}

async function responseText(response) {
  if (!response.body) return '';
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    check(bytes <= 8 * 1024 * 1024, 'Response exceeded 8 MiB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** @param {RequestOptions} options */
async function request(ctx, step, path, options = {}) {
  const { method = 'GET', expected = [200], body, format = 'json' } = options;
  check(!ctx.readOnly || method === 'GET', 'Read-only mode blocked a write.');
  const timing = { step };
  ctx.requests.push(timing);
  const start = performance.now();
  try {
    const response = await fetch(ctx.origin + path, {
      method, headers: requestHeaders(ctx, options), redirect: 'manual',
      signal: AbortSignal.timeout(15000), body: JSON.stringify(body),
    });
    timing.status = response.status;
    const text = await responseText(response);
    check(response.status < 300 || response.status >= 400, step + ' refused a redirect.');
    check(expected.includes(response.status), step + ' returned HTTP ' + response.status + '.');
    const data = format === 'json' ? JSON.parse(text) : text;
    return { data, headers: response.headers, status: response.status, timing };
  } catch (error) {
    if (error instanceof CheckError) throw error;
    throw new CheckError(step + ' failed to fetch or decode the response.');
  } finally {
    timing.durationMs = Math.round(performance.now() - start);
  }
}

function consoleRequest(ctx, step, path, options) {
  return request(ctx, step, path, { ...options, consoleAuth: true });
}

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;

function deploymentInfo(ctx, data) {
  // Health and readiness are public, but never forward arbitrary response
  // fields, release annotations, or strings containing supplied credentials.
  const safe = (value, pattern) => typeof value === 'string' && pattern.test(value) &&
    !Object.values(ctx.auth).some(secret => secret && value.includes(secret));
  if (safe(data?.version, /^v?\d{1,8}\.\d{1,8}\.\d{1,8}(?:-(?:alpha|beta|rc)\.?\d{0,8})?$/u)) {
    ctx.deployment.version = data.version;
  }
  const sha = data?.sha ?? data?.git_sha ?? data?.gitSha ?? data?.commit_sha ?? data?.commitSha;
  if (safe(sha, /^(?:[a-f\d]{7,40}|[a-f\d]{64})$/iu)) ctx.deployment.sha = sha;
}

async function health(ctx) {
  const { data, headers } = await request(ctx, 'Health', '/api/v1/health');
  deploymentInfo(ctx, data);
  const ready = await request(ctx, 'Readiness', '/readyz');
  deploymentInfo(ctx, ready.data);
  check(data?.status === 'ok' && ready.data?.ready === true, 'Health or readiness is negative.');
  // ConsoleSecurityHeaders applies to /api/v1, including local deployments.
  check(/\bmax-age=[1-9]\d*\b/iu.test(headers.get('strict-transport-security') ?? '') &&
    headers.get('x-content-type-options') === 'nosniff' &&
    headers.get('content-security-policy')?.includes("frame-ancestors 'none'"),
    'Console security headers are missing or unsafe.');
  return 'Healthy, ready and serving console security headers.';
}

async function failClosed(ctx) {
  const rejection = { expected: [401, 403, 503], format: 'text' };
  const probes = [
    request(ctx, 'Push keys', PUSH_KEYS, rejection),
    request(ctx, 'Replies', REPLIES, rejection),
    request(ctx, 'Gateway', GATEWAY, rejection),
  ];
  if (!ctx.readOnly) probes.push(request(ctx, 'Invalid hook', HOOK, {
    ...rejection, method: 'POST', bearer: 'invalid-' + randomUUID(), body: READ,
  }));
  const results = await Promise.allSettled(probes);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  return ctx.readOnly ? 'Protected reads rejected. Hook POST omitted in read-only mode.' :
    'All four protected requests were rejected.';
}

function validCard(item) {
  return nonempty(item?.name) && nonempty(item.type) &&
    (item.description === undefined || nonempty(item.description));
}

function validPlan(plan) {
  return plan?.billingEnabled === true && ['free', 'pro', 'team', 'business', 'enterprise'].includes(plan.effectiveTier) &&
    count(plan.usage?.elements) && count(plan.usage.storageBytes) && count(plan.usage.sessions) &&
    count(plan.limits?.maxStorageBytes) && (plan.limits.maxElements === null || count(plan.limits.maxElements)) &&
    Array.isArray(plan.modules) && plan.modules.some(item => item?.module === 'dollhouse');
}

async function portfolio(ctx) {
  const cards = await consoleRequest(ctx, 'Portfolio', ELEMENTS);
  const plan = await consoleRequest(ctx, 'Billing', '/api/v1/me/billing');
  check(cards.data?.complete !== false && Array.isArray(cards.data?.elements) && cards.data.elements.every(validCard),
    'Portfolio is incomplete or has invalid summaries or blank descriptions.');
  check(validPlan(plan.data), 'Invalid plan, limits or owner usage aggregates.');
  check(Math.max(cards.timing.durationMs, plan.timing.durationMs) <= MAX_CONSOLE_MS, 'Console read exceeded 5 seconds.');
  return `Portfolio ${cards.timing.durationMs} ms, Billing & Plan ${plan.timing.durationMs} ms.`;
}

function ownedTemplate(data, name) {
  return data?.type === 'templates' && data.name === name && Array.isArray(data.tags) && data.tags.includes(name);
}

function hasIssue(data, code) {
  return Array.isArray(data?.issues) && data.issues.some(issue => issue?.path === 'content' && issue.code === code);
}

async function exerciseTemplate(ctx, template, path, etag) {
  const read = await consoleRequest(ctx, 'Read template', path);
  check(ownedTemplate(read.data, template.name) && read.data.content?.trim() === template.content &&
    read.headers.get('etag') === etag, 'Template readback or ETag mismatch.');
  const list = await consoleRequest(ctx, 'Find template', ELEMENTS + '?type=templates&tag=' + template.name);
  check(list.data?.elements?.some(item => item.name === template.name &&
    item.description === template.metadata.description), 'Canary description missing from portfolio list.');

  // /validate checks the payload shape. Only the actual PATCH exercises
  // manager-level template validation, including unbalanced placeholders.
  const preview = await consoleRequest(ctx, 'Validate empty template', path + '/validate', {
    method: 'POST', body: { content: '' },
  });
  check(preview.data?.valid === false && hasIssue(preview.data, 'required'), 'Empty template passed validation.');
  const edit = await consoleRequest(ctx, 'Reject invalid edit', path, {
    method: 'PATCH', etag, body: { content: 'Unfinished {{placeholder' }, expected: [422],
  });
  check(edit.data?.code === 'validation_failed' && hasIssue(edit.data, 'request_validation'),
    'Edit did not return a template validation issue.');
  const unchanged = await consoleRequest(ctx, 'Verify rejected edit', path);
  check(unchanged.headers.get('etag') === etag && unchanged.data?.content === read.data.content,
    'Rejected edit changed the stored template.');
}

async function locateTemplate(ctx, name, path) {
  const current = await consoleRequest(ctx, 'Check template', path, { expected: [200, 404] });
  if (current.status === 404) {
    check(current.data?.code === 'portfolio_element_not_found', 'Unexpected not-found response.');
    return null;
  }
  const etag = current.headers.get('etag');
  check(ownedTemplate(current.data, name) && etag, 'Cannot identify the tagged template and ETag.');
  return etag;
}

async function cleanup(ctx, name, path, createdEtag) {
  // A lost POST response may still mean a committed write. Only recover
  // by our exact UUID, tag and type. Never use a wildcard If-Match.
  let etag = createdEtag ?? await locateTemplate(ctx, name, path);
  let failure;
  for (let attempt = 0; etag && attempt < 2; attempt++) {
    try {
      const result = await consoleRequest(ctx, 'Delete template', path, { method: 'DELETE', etag });
      check(result.data?.deleted === true && result.data.name === name && result.data.type === 'templates',
        'Invalid delete receipt.');
    } catch (error) {
      failure ??= diagnostic(error);
    }
    // Re-read even on a lost DELETE receipt. An unexpectedly accepted
    // PATCH can move the ETag, in which case retry only the owned template.
    etag = await locateTemplate(ctx, name, path);
  }
  check(!etag, 'Template still present after deletion.');
  if (failure) throw new CheckError(failure + ' Absence verified.');
}

async function canary(ctx) {
  const name = 'e2e-beta-canary-' + randomUUID();
  const path = TEMPLATES + '/' + name;
  const template = {
    name, metadata: { description: 'Temporary deployment verification template', version: '1.0.0' },
    tags: [name], content: 'Deployment verification for ' + name,
  };
  let etag;
  let collision = false;
  let failure;
  try {
    const created = await consoleRequest(ctx, 'Create template', TEMPLATES, {
      method: 'POST', body: template, expected: [201, 409], format: 'text',
    });
    collision = created.status === 409;
    check(!collision, 'Canary name already exists. Left it untouched.');
    check(ownedTemplate(JSON.parse(created.data), name), 'Invalid template creation receipt.');
    etag = created.headers.get('etag');
    check(etag, 'Missing ETag on template creation.');
    await exerciseTemplate(ctx, template, path, etag);
  } catch (error) {
    failure = diagnostic(error);
  } finally {
    if (!collision) {
      await cleanup(ctx, name, path, etag).catch(error => {
        failure = [failure, `Cleanup failed for ${name}. ${diagnostic(error)}`].filter(Boolean).join(' ');
      });
    }
  }
  if (failure) throw new CheckError(failure);
  return 'Created and read a template, rejected invalid changes and verified deletion.';
}

const envelopeAlgorithm = 'x25519-hkdf-sha256-aes256gcm-v1';

function validKey(key) {
  return nonempty(key?.device_id) && nonempty(key.key_id) && nonempty(key.public_key) &&
    key.alg === envelopeAlgorithm;
}

function validReply(reply) {
  return nonempty(reply?.reply_id) && nonempty(reply.alert_id) && nonempty(reply.source) && reply.alg === envelopeAlgorithm &&
    nonempty(reply.key_id) && nonempty(reply.epk) && nonempty(reply.nonce) && nonempty(reply.ct);
}

async function discoverSource(ctx, replies) {
  if (replies.some(reply => reply.source === 'dollhouse')) return 'reply mailbox';
  if (ctx.auth.session) {
    const { data } = await consoleRequest(ctx, 'Inspect source scopes', '/api/v1/me/companion/ingest-tokens');
    check(Array.isArray(data?.tokens), 'Invalid companion scope listing.');
    if (data.tokens.some(item => item?.source_scope === 'dollhouse')) return 'console scope listing';
  }
  // Neither producer GET enumerates supported scopes. On an empty account
  // check the deployed selector without executing JS or creating an alert.
  const asset = await request(ctx, 'Discover sources', '/ui/companion-tokens.js', { format: 'text' });
  const scopes = /\bSCOPES\s*=\s*\[([^\]]{1,512})\]/u.exec(asset.data)?.[1];
  check(scopes?.split(',').some(scope => ["'dollhouse'", '"dollhouse"'].includes(scope.trim())),
    'The console does not advertise the dollhouse source.');
  return 'console selector';
}

async function companion(ctx) {
  const bearer = ctx.auth.companion;
  const keys = await request(ctx, 'Discover push keys', PUSH_KEYS, { bearer });
  const mailbox = await request(ctx, 'Poll replies', REPLIES, { bearer });
  check(Array.isArray(keys.data?.push_keys) && keys.data.push_keys.every(validKey), 'Invalid push key list.');
  check(Array.isArray(mailbox.data?.replies) && mailbox.data.replies.every(validReply), 'Invalid reply mailbox.');
  const evidence = await discoverSource(ctx, mailbox.data.replies);
  return `Push keys and mailbox valid. Found dollhouse in the ${evidence}.`;
}

function decision(data, installation, tool) {
  check(data?._dollhouseHook?.version === 1 && data._dollhouseHook.installationId === installation,
    'Hook installation binding mismatch.');
  // Only Codex represents an allowed Read with just the installation binding.
  if (tool === 'Read' && Object.keys(data).length === 1) return { platform: 'codex', value: 'allow' };
  const fields = ['hookSpecificOutput', 'decision', 'permission', 'allowed'].filter(key => Object.hasOwn(data, key));
  check(fields.length === 1, 'Missing or ambiguous hook decision.');
  const [field] = fields;
  if (field === 'allowed') {
    check(typeof data.allowed === 'boolean', 'Invalid Windsurf hook decision.');
    return { platform: 'windsurf', value: data.allowed ? 'allow' : 'deny' };
  }
  if (field === 'permission') return { platform: 'cursor', value: data.permission };
  if (field === 'hookSpecificOutput') {
    const nested = data.hookSpecificOutput;
    check(nested?.hookEventName === 'PreToolUse', 'Unexpected hook event.');
    return { field, value: nested.permissionDecision };
  }
  return { field, value: data[field] };
}

async function hooks(ctx) {
  const evaluate = async body => {
    const { data } = await request(ctx, 'Evaluate ' + body.tool_name, HOOK, {
      method: 'POST', bearer: ctx.auth.hook, body,
    });
    return decision(data, ctx.auth.installation, body.tool_name);
  };
  const read = await evaluate(READ);
  check(read.value === 'allow', 'Benign Read was not allowed.');
  // HostedHookRouter checks a supplied platform against the credential's hostPlatform.
  // This confirms an implicit Codex allow without requiring a console session.
  // ToolClassification blocks the sudo prefix. This is JSON input only.
  const shell = await evaluate({ tool_name: 'Bash', input: { command: 'sudo --version' }, platform: read.platform });
  const gated = read.platform === 'codex'
    ? shell.field === 'hookSpecificOutput' && shell.value === 'deny'
    : shell.platform === read.platform && (shell.value === 'deny' || shell.value === 'ask');
  check(gated, 'Shell probe did not return deny or ask.');
  return 'Installation matched. Read allowed and shell gated.';
}

async function gateway(ctx) {
  const { data } = await consoleRequest(ctx, 'Gateway status', GATEWAY);
  check(typeof data?.linked === 'boolean', 'Invalid supervision gateway status.');
  check(!data.linked || data.ready === true, 'Linked supervision gateway is not ready.');
  return data.linked ? 'Gateway linked.' : 'Gateway unlinked.';
}

function scenarios(auth) {
  const { session, csrf, companion: producer, hook, installation } = auth;
  return [
    { name: 'health_and_readiness', run: health },
    { name: 'unauthenticated_fail_closed', run: failClosed },
    { name: 'portfolio_and_console_perf', run: portfolio, missing: !session && 'Needs a console session.' },
    { name: 'element_lifecycle_canary', run: canary, writes: true,
      missing: !(session && csrf) && 'Needs a console session and matching CSRF value.' },
    { name: 'companion_contract', run: companion, missing: !producer && 'Needs a companion producer credential.' },
    { name: 'hook_wire_evaluate', run: hooks, writes: true,
      missing: !(hook && installation) && 'Needs a hook credential and installation ID.' },
    { name: 'supervision_gateway_status', run: gateway, missing: !session && 'Needs a console session.' },
  ];
}

async function runScenario(ctx, scenario) {
  const start = performance.now();
  const result = { name: scenario.name, status: 'FAIL', detail: '', requests: [] };
  try {
    if (ctx.readOnly && scenario.writes) {
      result.status = 'SKIPPED_READONLY';
      result.detail = 'Disabled in read-only mode.';
    } else if (scenario.missing) {
      result.status = 'SKIPPED_NO_CRED';
      result.detail = scenario.missing;
    } else {
      result.detail = await scenario.run({ ...ctx, requests: result.requests });
      result.status = 'PASS';
    }
  } catch (error) {
    result.detail = diagnostic(error);
  }
  return { ...result, durationMs: Math.round(performance.now() - start) };
}

async function run(options, environment) {
  const readOnly = Boolean(options['allow-production-readonly']);
  const requireAuth = Boolean(options['require-auth']);
  const origin = target(options['base-url'] ?? BETA.origin, readOnly, Boolean(options['allow-custom-host']));
  const auth = credentials(environment, readEnvironment(options['env-file']));
  const deployment = {};
  const startedAt = new Date().toISOString();
  const results = [];
  for (const scenario of scenarios(auth)) {
    results.push(await runScenario({ origin, auth, readOnly, deployment }, scenario));
  }
  const passed = results.filter(row => row.status === 'PASS').length;
  const failed = results.filter(row => row.status === 'FAIL').length;
  const skipped = results.length - passed - failed;
  const ok = failed === 0 && !(requireAuth && skipped);
  return {
    startedAt, origin, readOnly, requireAuth, deployment, ok,
    counts: { passed, failed, skipped }, scenarios: results,
  };
}

function markdown(report) {
  const { passed, failed, skipped } = report.counts;
  const { version, sha } = report.deployment;
  return [
    '# Post-deploy checks — ' + (report.ok ? 'PASS' : 'FAIL'),
    '',
    `${report.origin} · ${report.startedAt}${report.readOnly ? ' · Read-only' : ''}`,
    '',
    `Version ${version ?? 'unreported'} · SHA ${sha ?? 'unreported'}`,
    '',
    `**${passed} passed, ${failed} failed, ${skipped} skipped.**`,
    ...(report.requireAuth && skipped ? ['Required authenticated checks were skipped.'] : []),
    '',
    '| Scenario | Result | Time | Detail |',
    '| --- | --- | ---: | --- |',
    ...report.scenarios.map(row => `| ${row.name} | ${row.status} | ${row.durationMs} ms | ${row.detail} |`),
    '',
  ].join('\n');
}

function receipt(rawPath, label) {
  if (rawPath === undefined) return;
  const filePath = resolveSafeCliPath(rawPath, { allowedRoots: cliRoots(), label });
  const parent = path.dirname(filePath);
  return text => {
    try {
      // The checks can take time. Refuse a directory redirected since validation.
      check(realpathSync(parent) === parent, `Directory changed for ${label}.`);
      writeFileSync(filePath, text, { mode: 0o600, flag: 'wx' });
    } catch (error) {
      if (error instanceof CheckError) throw error;
      throw new CheckError('Could not create receipt. Use a new writable output path for each report.');
    }
  };
}

/**
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} environment
 * @param {(message: string) => void} print
 */
export async function main(args, environment, print) {
  try {
    const options = argumentsForRun(args);
    if (options.help) {
      print(HELP);
      return 0;
    }
    const writeJson = receipt(options['json-out'], '--json-out');
    const writeMarkdown = receipt(options['md-out'], '--md-out');
    const report = await run(options, environment);
    const summary = markdown(report);
    print(summary);
    writeJson?.(JSON.stringify(report, null, 2) + '\n');
    writeMarkdown?.(summary);
    return report.ok ? 0 : 1;
  } catch (error) {
    print(diagnostic(error));
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2), process.env, console.log);
}
