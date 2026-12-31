import { describe, expect, it } from '@jest/globals';
import { contextEnvelope, projectContext } from '../../../src/security/contextEnvelope.js';

describe('approval and alert context', () => {
  it.each(Object.entries({
    session_label: 96, host_client: 64, workspace: 128, current_task: 320,
    reason: 256, impact: 256, recent_step: 256,
  }))('bounds %s before trimming or redaction', (key, max) => {
    const exact = { [key]: 'w'.repeat(max) };
    expect(contextEnvelope.parse(exact)).toEqual(exact);
    for (const value of ['w'.repeat(max) + ' ', 'Bearer ' + 'x'.repeat(max), '', ' ', false, {}, 4, null, undefined]) {
      expect(contextEnvelope.safeParse({ [key]: value }).success).toBe(false);
    }
  });

  it('accepts optional fields, normalizes text and projects only validated data', () => {
    expect(projectContext(undefined)).toEqual({});
    expect(contextEnvelope.parse({})).toEqual({});
    expect(contextEnvelope.parse({ session_label: ' cafe\u0301 ', host_client: 'custom-ide' }))
      .toEqual({ session_label: 'café', host_client: 'custom-ide' });
    expect(projectContext({ workspace: 'private', unexpected: 1 })).toEqual({});
  });

  it('rejects non-JSON objects, inherited values, unknown and pollution keys', () => {
    const getter = Object.defineProperty({}, 'reason', { get: () => { throw new Error('Getter executed'); } });
    const invalid = [null, 'text', [], false, 1, new Date(), getter, Object.create({ reason: 'x' }),
      JSON.parse('{"__proto__":{"polluted":true}}'), { prototype: 'x' }, { constructor: 'x' }, { session_id: 'x' }];
    for (const input of invalid) expect(contextEnvelope.safeParse(input).success).toBe(false);
  });

  it('rejects control, bidi, invisible and malformed characters', () => {
    for (const char of ['\n', '\t', '\u0000', '\u202e', '\u2028', '\u200b', '\ud800']) {
      expect(contextEnvelope.safeParse({ current_task: 'run' + char + 'tests' }).success).toBe(false);
    }
  });

  it('redacts the entire affected field and leaves unrelated fields intact', () => {
    const samples = [
      'Bearer small', 'Authorization: Basic aWV4OnBhc3M=', 'api_key=abc', '--api-key "sensitive value"',
      'API key: xyz', '-----BEGIN OPENSSH PRIVATE KEY-----', 'https://alice:pw@example.com/',
      'postgresql://user:pw@host/db', 'https://example.com/?access_token=abc',
      'https://example.com/?api%5Fkey=abc', 'https://example.com/?api%5Fkey=%ff',
      'AKIA' + 'X'.repeat(16), 'ASIA' + '9'.repeat(16), 'AWS_SECRET_ACCESS_KEY=hidden',
      'ghp_short', 'github_pat_example', 'ghs_example', 'sk-proj-example', 'sk-' + 'k'.repeat(32),
      'xoxb-example', 'xapp-example', 'https://hooks.slack.com/services/example',
      'dhc_ing_' + 'z'.repeat(43), 'eyJhbGciOiJIUzI1NiJ9.payload.signature',
    ];
    for (const value of samples) {
      const raw = { host_client: 'codex-cli', reason: 'retry ' + value + ' now' };
      const result = contextEnvelope.parse(raw);
      expect(result).toEqual({ host_client: 'codex-cli', reason: '[REDACTED]' });
      expect(contextEnvelope.parse(result)).toEqual(result);
      expect(raw.reason).toContain(value);
    }
  });
});
