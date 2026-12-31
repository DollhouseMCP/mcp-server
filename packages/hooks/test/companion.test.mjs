import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runCompanion } from '../dist/packages/hooks/companion.js';

const entry = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const run = promisify(execFile);
const path = '/api/v1/me/companion/ingest-tokens';
const token = 'dhc_ing_' + randomBytes(32).toString('base64url');
const id = randomUUID();
const auth = {
  DOLLHOUSE_CONSOLE_SESSION: randomBytes(32).toString('base64url'),
  DOLLHOUSE_CONSOLE_CSRF: randomBytes(32).toString('base64url'),
};
const mint = ['mint', '--label', ' Cafe\u0301 ', '--source', 'zulip'];
const row = {
  token_id: id, label: 'bridge', source_scope: 'zulip', status: 'active', last_used_at: null,
  created_at: '2026-12-15T02:00:00.000Z', expires_at: '2027-01-14T02:00:00.000Z',
};

function cli(origin, args, env = auth) {
  return run(process.execPath, [entry, 'companion', 'token', ...args, '--endpoint', origin], {
    env: { HOME: process.env.HOME, ...env }, timeout: 10_000,
  });
}

async function server(t, respond) {
  const requests = [];
  const fixture = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const { status, body, location } = respond(req);
    res.writeHead(status, { 'content-type': 'application/json', ...(location && { location }) });
    res.end(JSON.stringify(body));
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    fixture.closeAllConnections();
    fixture.close();
  });
  return { origin: 'http://127.0.0.1:' + fixture.address().port, requests };
}

function failsSafely(command, reason) {
  return assert.rejects(command, error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, reason);
    for (const secret of [token, ...Object.values(auth)]) assert.equal(error.stderr.includes(secret), false);
    return true;
  });
}

test('mint authenticates with matching session/CSRF and prints the secret exactly once', async t => {
  const { origin, requests } = await server(t, () => ({ status: 201, body: { ...row, token } }));
  const quiet = await cli(origin, [...mint, '--quiet', '--expires-days', '365']);
  assert.equal(quiet.stdout, token + '\n');
  assert.equal(quiet.stderr, '');
  const normal = await cli(origin, mint);
  assert.equal(normal.stdout.split(token).length, 2);
  assert.equal(normal.stderr, '');
  const [{ method, url, headers, body }] = requests;
  assert.equal(method, 'POST');
  assert.equal(url, path);
  assert.equal(headers.origin, origin);
  assert.equal(headers.cookie, 'dh_session=' + auth.DOLLHOUSE_CONSOLE_SESSION + '; dh_csrf=' + auth.DOLLHOUSE_CONSOLE_CSRF);
  assert.equal(headers['x-console-request'], '1');
  assert.equal(headers['x-csrf-token'], auth.DOLLHOUSE_CONSOLE_CSRF);
  assert.deepEqual(JSON.parse(body), { label: 'Café', source_scope: 'zulip', expires_in_days: 365 });
  assert.equal(JSON.parse(requests[1].body).expires_in_days, 30);
});

test('mint and list round-trip the dedicated Dollhouse source', async t => {
  const core = { ...row, source_scope: 'dollhouse' };
  const { origin, requests } = await server(t, req => req.method === 'POST'
    ? { status: 201, body: { ...core, token } }
    : { status: 200, body: { tokens: [core] } });
  await cli(origin, ['mint', '--label', core.label, '--source', core.source_scope]);
  assert.equal(JSON.parse(requests[0].body).source_scope, core.source_scope);
  const listed = await cli(origin, ['list', '--json']);
  assert.deepEqual(JSON.parse(listed.stdout), { tokens: [core] });
});

test('list allowlists only active metadata, revoke addresses the UUID and sends CSRF and an idempotency key', async t => {
  const { origin, requests } = await server(t, req => req.method === 'DELETE'
    ? { status: 200, body: { revoked: true, token_id: id, token } }
    : { status: 200, body: { tokens: [{ ...row, token, token_hash: 'private' }, { ...row, status: 'expired' }, { ...row, status: 'revoked' }] } });
  const json = await cli(origin, ['list', '--json']);
  assert.deepEqual(JSON.parse(json.stdout), { tokens: [row] });
  const text = await cli(origin, ['list']);
  assert.ok(text.stdout.includes(id));
  const revoked = await cli(origin, ['revoke', id]);
  assert.ok(revoked.stdout.includes(id));
  for (const result of [text, json, revoked]) {
    assert.equal(result.stdout.includes(token), false);
    assert.equal(result.stderr, '');
  }
  assert.equal(requests[2].method, 'DELETE');
  assert.equal(requests[2].url, path + '/' + id);
  assert.equal(requests[2].headers['x-csrf-token'], auth.DOLLHOUSE_CONSOLE_CSRF);
  assert.ok(requests[2].headers['idempotency-key']);
});

test('list keeps legacy labels on one line without dropping other tokens', async t => {
  const legacy = { ...row, token_id: randomUUID(), label: 'Ops\u2028night\u2029shift' };
  const { origin } = await server(t, () => ({ status: 200, body: { tokens: [legacy, row] } }));
  const json = await cli(origin, ['list', '--json']);
  assert.deepEqual(JSON.parse(json.stdout).tokens, [{ ...legacy, label: 'Ops night shift' }, row]);
  const text = await cli(origin, ['list']);
  assert.match(text.stdout, /Ops night shift/u);
  assert.doesNotMatch(text.stdout, /[\u2028\u2029]/u);
});

test('fails closed before sending invalid inputs or credentials and never follows redirects', async t => {
  const { origin, requests } = await server(t, () => ({ status: 307, location: origin + '/leak', body: { token } }));
  for (const args of [
    ['mint'], ['mint', '--label', 'x'.repeat(129), '--source', 'agent'], ['mint', '--label', 'a\nb', '--source', 'agent'],
    ...['a\u2028b', 'a\u2029b', '\u2028a', 'b\u2029', 'bridge ' + token].map(label => ['mint', '--label', label, '--source', 'agent']),
    ['mint', '--label', 'x', '--source', 'unknown'], ['revoke', '../x'], ['list', '--quiet'], ['list', '--json', '--json'],
    ...['0', '366', '1.4', '3e1'].map(value => [...mint, '--expires-days', value]),
  ]) await failsSafely(cli(origin, args), /label|source|expires-days|companion token/u);
  await failsSafely(cli(origin, ['list'], {}), /DOLLHOUSE_CONSOLE_SESSION/u);
  await failsSafely(cli('https://example.test', mint, { ...auth, NODE_TLS_REJECT_UNAUTHORIZED: '0' }), /certificate/u);
  for (const target of ['http://example.test', 'http://localhost.example.test', 'https://x@host', origin + '/x', origin + '?' + token]) {
    await failsSafely(cli(target, mint), /HTTPS/u);
  }
  assert.equal(requests.length, 0);
  await failsSafely(cli(origin, mint), /reach/u);
  assert.equal(requests.length, 1);
});

test('never prints a server error, malformed mint reply or reflected credential', async t => {
  const { origin } = await server(t, req => req.method === 'POST'
    ? { status: 201, body: { token: token + 'wrong', token_id: id } }
    : { status: 403, body: { error: token } });
  await failsSafely(cli(origin, mint), /Invalid/u);
  await failsSafely(cli(origin, ['list']), /Sign in/u);
});

test('Keychain is opt-in, validates before mint and feeds only stdin to a mocked security process', async t => {
  const { origin, requests } = await server(t, () => ({ status: 201, body: { token, token_id: id } }));
  const previous = { ...process.env };
  Object.assign(process.env, auth);
  t.after(() => {
    for (const key of Object.keys(auth)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const calls = [];
  const fake = (file, args, opts, done) => ({ stdin: {
    on() {},
    end(input) {
      calls.push({ file, args, opts, input });
      done(null, '', 'security> ');
    },
  } });
  const invoke = (platform, flags, execute = fake) =>
    runCompanion(['token', ...mint, '--endpoint', origin, ...flags], platform, execute);
  await assert.rejects(invoke('linux', ['--keychain']), /macOS/u);
  await assert.rejects(invoke('darwin', ['--keychain-service', 'unsafe\nquit']), /service name/u);
  await assert.rejects(invoke('darwin', ['--keychain', '--quiet']), /either/u);
  assert.equal(requests.length, 0);
  const result = await invoke('darwin', ['--keychain-service', 'my.bridge']);
  assert.ok(result.includes(id));
  assert.equal(result.includes(token), false);
  assert.equal(calls[0].file, '/usr/bin/security');
  assert.deepEqual(calls[0].args, ['-i']);
  assert.deepEqual(calls[0].opts.env, {});
  assert.equal(calls[0].input, `add-generic-password -a ${id} -s my.bridge -w ${token}\n`);
  await assert.rejects(invoke('darwin', ['--keychain'], (_file, _args, _opts, done) => {
    done(new Error(token), '', token);
    return {};
  }), error => error.message.includes(id) && !error.message.includes(token));
});
