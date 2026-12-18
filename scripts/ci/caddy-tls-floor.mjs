import assert from 'node:assert/strict';

function readResult(output) {
  assert.ok(typeof output === 'string' && output.length <= 256, 'invalid TLS inspector output');
  return JSON.parse(output);
}

function verifyHybrid(run) {
  const result = readResult(run('--hybrid'));
  assert.deepEqual(result, { version: 'TLS 1.3', group: 'X25519MLKEM768', verification: 'verified' });
  return result;
}

// A failed exec, missing CA, or arbitrary handshake error is never a refusal.
export function qualifyTlsFloor(minVersion, run) {
  assert.ok(minVersion === 'TLSv1.2' || minVersion === 'TLSv1.3');
  const hybrid = verifyHybrid(run);
  const tls12 = readResult(run('--tls12'));
  if (minVersion === 'TLSv1.3') {
    assert.deepEqual(tls12, { version: 'TLS 1.2', group: '', verification: 'protocol_version' });
  } else {
    assert.match(tls12.group, /^[A-Za-z0-9-]{1,32}$/);
    assert.deepEqual(tls12, { version: 'TLS 1.2', group: tls12.group, verification: 'verified' });
  }
  verifyHybrid(run);
  return { minVersion, hybrid, tls12 };
}
