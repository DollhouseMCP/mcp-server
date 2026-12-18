import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeNativeCaddyfile } from '../../scripts/ci/caddy-native-render.mjs';
import { qualifyTlsFloor } from '../../scripts/ci/caddy-tls-floor.mjs';

const hybrid = { version: 'TLS 1.3', group: 'X25519MLKEM768', verification: 'verified' };
const compatibility = { version: 'TLS 1.2', group: 'X25519', verification: 'verified' };
const refusal = { version: 'TLS 1.2', group: '', verification: 'protocol_version' };

for (const [minimum, tls12] of [['TLSv1.2', compatibility], ['TLSv1.3', refusal]]) {
  test(minimum + ' requires fresh hybrid probes around the TLS 1.2 control', () => {
    const calls = [];
    const result = qualifyTlsFloor(minimum, mode => {
      calls.push(mode);
      return JSON.stringify(mode === '--hybrid' ? hybrid : tls12);
    });
    assert.deepEqual(calls, ['--hybrid', '--tls12', '--hybrid']);
    assert.deepEqual(result, { minVersion: minimum, hybrid, tls12 });
  });
}

test('incorrect group, version, verification or unbounded output cannot qualify', () => {
  for (const invalid of [{ ...hybrid, group: 'X25519' }, { ...hybrid, version: 'TLS 1.2' },
    { ...hybrid, verification: 'unknown' }, { ...hybrid, extra: true }, null]) {
    assert.throws(() => qualifyTlsFloor('TLSv1.2', () => JSON.stringify(invalid)));
  }
  assert.throws(() => qualifyTlsFloor('TLSv1.3', () => ' '.repeat(257) + JSON.stringify(hybrid)));
  assert.throws(() => qualifyTlsFloor('TLSv1.3', () => 'malformed'));
});

test('negative control accepts only a protocol alert with a healthy endpoint', () => {
  for (const error of ['missing fixture CA', 'unsupported group', 'timeout', 'DNS failure', 'startup failure']) {
    const failure = new Error(error);
    assert.throws(() => qualifyTlsFloor('TLSv1.3', mode => {
      if (mode === '--tls12') {
        throw failure;
      }
      return JSON.stringify(hybrid);
    }), failure);
  }
  const sequence = [hybrid, refusal, { ...hybrid, group: 'X25519' }];
  assert.throws(() => qualifyTlsFloor('TLSv1.3', () => JSON.stringify(sequence.shift())));
  assert.equal(sequence.length, 0);
  assert.throws(() => qualifyTlsFloor('TLSv1.3', mode => JSON.stringify(mode === '--hybrid' ? hybrid : compatibility)));
  assert.throws(() => qualifyTlsFloor('TLSv1.2', mode => JSON.stringify(mode === '--hybrid' ? hybrid : refusal)));
});

test('native renderer uses explicit profiles even with inherited overrides', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'caddy-tls-'));
  const file = path.join(work, 'Caddyfile');
  const original = process.env.TLS_MIN_VERSION;
  try {
    process.env.TLS_MIN_VERSION = 'TLSv1.3';
    writeNativeCaddyfile(work, file, 'caddy-tls', '');
    const normal = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(normal, /tls \{/);
    process.env.TLS_MIN_VERSION = 'TLSv1.2';
    writeNativeCaddyfile(work, file, 'caddy-tls', '', 'TLSv1.3');
    const strict = fs.readFileSync(file, 'utf8');
    assert.equal(strict, normal.replace('fixture.local {', 'fixture.local {\n\ttls {\n\t\tprotocols tls1.3\n\t}'));
    assert.throws(() => writeNativeCaddyfile(work, file, 'caddy-http', '', 'TLSv1.3'));
    assert.throws(() => writeNativeCaddyfile(work, file, 'caddy-tls', '', 'TLSv1.2\n'));
  } finally {
    if (original === undefined) {
      delete process.env.TLS_MIN_VERSION;
    } else {
      process.env.TLS_MIN_VERSION = original;
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
});
