import { describe, expect, it } from '@jest/globals';
import { containsSecretValue, REVIEW_SECRET_PATTERNS } from '../../../src/security/secretDetection.js';

describe('permission hook, GitHub and temporary AWS credentials', () => {
  it.each([
    ['dhh1_', 'z-_'.repeat(14) + 'Z'],
    ...['gho_', 'ghu_', 'ghs_', 'ghr_'].map(prefix => [prefix, 'Xy9'.repeat(12)]),
    ['ASIA', 'Z9'.repeat(8)],
  ])('detects and redacts %s tokens at their full length', (prefix, body) => {
    const token = prefix + body;
    const text = `before ${token} after`;
    expect(containsSecretValue(text)).toBe(true);
    expect(containsSecretValue(token.slice(0, -1))).toBe(false);
    expect(REVIEW_SECRET_PATTERNS.reduce((value, pattern) => value.replaceAll(pattern, '[REDACTED]'), text))
      .toBe('before [REDACTED] after');
  });
});
