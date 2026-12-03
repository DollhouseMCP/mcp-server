import {
  appendPromoStatusToReturnPath,
  buildPostSignupReturnPath,
  parseSignupDeepLinkParams,
} from '../../../../src/web-console/signup/SignupQueryParams.js';

describe('SignupQueryParams', () => {
  it('accepts valid allowlisted plan, interval, code, and client values', () => {
    const result = parseSignupDeepLinkParams({
      plan: 'Pro',
      interval: 'annual',
      code: 'ABCD-1234-EFGH-5678',
      client: 'Claude-Code',
    });

    expect(result).toEqual({
      ok: true,
      params: {
        plan: 'pro',
        interval: 'year',
        code: 'ABCD-1234-EFGH-5678',
        client: 'claude-code',
      },
    });
  });

  it('normalizes monthly/month and yearly/year intervals', () => {
    expect(parseSignupDeepLinkParams({ interval: 'month' })).toEqual({ ok: true, params: { interval: 'month' } });
    expect(parseSignupDeepLinkParams({ interval: 'monthly' })).toEqual({ ok: true, params: { interval: 'month' } });
    expect(parseSignupDeepLinkParams({ interval: 'year' })).toEqual({ ok: true, params: { interval: 'year' } });
    expect(parseSignupDeepLinkParams({ interval: 'yearly' })).toEqual({ ok: true, params: { interval: 'year' } });
  });

  it('rejects invalid plan, interval, code, client, and parameter pollution arrays', () => {
    const bad = parseSignupDeepLinkParams({
      plan: 'platinum',
      interval: 'weekly',
      code: 'https://evil.example/x',
      client: '../admin',
    });
    expect(bad).toEqual({
      ok: false,
      invalidFields: ['plan', 'interval', 'code', 'client'],
    });

    const pollution = parseSignupDeepLinkParams({
      plan: ['pro', 'free'],
      client: ['claude-code', 'vscode'],
    });
    expect(pollution).toEqual({
      ok: false,
      invalidFields: ['plan', 'client'],
    });
  });

  it('rejects open-redirect payloads on redirect-like parameters', () => {
    for (const payload of ['https://evil.example', '//evil.example/path', '/\\evil.example', 'javascript:alert(1)', '/ok\r\nSet-Cookie: a=b']) {
      expect(parseSignupDeepLinkParams({ return_to: payload })).toEqual({
        ok: false,
        invalidFields: ['return_to'],
      });
      expect(parseSignupDeepLinkParams({ redirect: payload })).toEqual({
        ok: false,
        invalidFields: ['redirect'],
      });
      expect(parseSignupDeepLinkParams({ next: payload })).toEqual({
        ok: false,
        invalidFields: ['next'],
      });
    }
  });

  it('builds open-redirect-safe /ui/ return path without leaking raw promo code', () => {
    const path = buildPostSignupReturnPath({
      plan: 'pro',
      interval: 'year',
      code: 'SECRET-PROMO-CODE-12345678901234567890',
      client: 'cursor',
    });

    expect(path).toBe('/ui/?welcome=1&plan=pro&interval=year&client=cursor');
    expect(path).not.toContain('SECRET-PROMO');
    expect(appendPromoStatusToReturnPath(path, 'applied')).toBe(
      '/ui/?welcome=1&plan=pro&interval=year&client=cursor&promo_status=applied',
    );
    expect(appendPromoStatusToReturnPath('https://evil.example/steal', 'invalid')).toBe(
      '/ui/?welcome=1&promo_status=invalid',
    );
  });
});
