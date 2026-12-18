/**
 * Round 5 / H2 + H4: hosted-deployment startup-fail guards.
 *
 * Locks the contract that:
 *   - Multi-user methods + non-loopback bind + auth disabled = throw
 *     (would ship an unauthenticated MCP endpoint).
 *   - Multi-user methods + non-loopback bind + no DOLLHOUSE_TRUSTED_PROXIES
 *     = throw (per-IP rate limits would collapse to the proxy IP).
 *   - Solo localhost (loopback bind) is always allowed regardless of
 *     other settings.
 *   - trivial-consent on non-loopback is NOT caught here — must-fix #8
 *     in AuthProviderFactory handles that case.
 */

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { assertHostedDeploymentSafety } from '../../../src/server/StreamableHttpServer.js';
import { logger } from '../../../src/utils/logger.js';

const PRIVATE_TEN_CIDR = `${['10', '0', '0', '0'].join('.')}/8`;
const PRIVATE_172_CIDR = `${['172', '16', '0', '0'].join('.')}/12`;

describe('assertHostedDeploymentSafety', () => {
  // The token-secret guard hard-fails an exposed multi-user deployment when
  // DOLLHOUSE_TOKEN_SECRET is unset. That gate is orthogonal to the host/auth/
  // proxy guards the other cases exercise, so provide a secret by default; the
  // dedicated 'DOLLHOUSE_TOKEN_SECRET enforcement' block manages its own absence.
  const suiteTokenSecret = process.env.DOLLHOUSE_TOKEN_SECRET;
  beforeEach(() => { process.env.DOLLHOUSE_TOKEN_SECRET = 'suite-default-token-secret'; });
  afterEach(() => {
    if (suiteTokenSecret === undefined) delete process.env.DOLLHOUSE_TOKEN_SECRET;
    else process.env.DOLLHOUSE_TOKEN_SECRET = suiteTokenSecret;
  });

  it.each(['google', 'microsoft'])('enforces hosted authentication and trusted proxies for %s alone', async method => {
    const settings = { host: '0.0.0.0', methods: [method], trustedProxies: undefined };
    await expect(assertHostedDeploymentSafety({ ...settings, authEnabled: false })).rejects.toThrow(/DOLLHOUSE_AUTH_ENABLED/);
    await expect(assertHostedDeploymentSafety({ ...settings, authEnabled: true })).rejects.toThrow(/DOLLHOUSE_TRUSTED_PROXIES/);
  });

  it('passes for loopback bind regardless of other settings', async () => {
    await expect(assertHostedDeploymentSafety({
      host: '127.0.0.1',
      methods: ['github'],
      authEnabled: false,
      trustedProxies: undefined,
    })).resolves.toBeUndefined();

    await expect(assertHostedDeploymentSafety({
      host: 'localhost',
      methods: ['local-password', 'magic-link'],
      authEnabled: false,
      trustedProxies: undefined,
    })).resolves.toBeUndefined();
  });

  it('Round 6: passes for IPv6 loopback ([::1] and bracketed forms)', async () => {
    // node:net hands the bind host to listeners as either `::1` or
    // `[::1]` depending on the path. The isLoopbackHost helper handles
    // both — the previous test set only covered v4 forms, so a
    // regression in v6 bracket-stripping would not be caught.
    await expect(assertHostedDeploymentSafety({
      host: '::1',
      methods: ['github'],
      authEnabled: false,
      trustedProxies: undefined,
    })).resolves.toBeUndefined();

    await expect(assertHostedDeploymentSafety({
      host: '[::1]',
      methods: ['local-password'],
      authEnabled: false,
      trustedProxies: undefined,
    })).resolves.toBeUndefined();
  });

  it('Round 6: passes when methods mix trivial-consent with a multi-user method on loopback', async () => {
    // Mixed mode: operator runs trivial-consent for solo dev plus
    // github for invited collaborators on the same loopback bind.
    // The H2/H4 guard considers any multi-user method present;
    // loopback short-circuits before the multi-user check, so this
    // must pass.
    await expect(assertHostedDeploymentSafety({
      host: '127.0.0.1',
      methods: ['trivial-consent', 'github'],
      authEnabled: false,
      trustedProxies: undefined,
    })).resolves.toBeUndefined();
  });

  it('Round 6: throws when methods mix trivial-consent with a multi-user method on non-loopback', async () => {
    // Same mix, but on 0.0.0.0 — the multi-user method present must
    // still trip the H2/H4 guards. This pins that the OR-style
    // "any multi-user method" check is correctly implemented (rather
    // than e.g. "all methods are multi-user").
    await expect(assertHostedDeploymentSafety({
      host: '0.0.0.0',
      methods: ['trivial-consent', 'github'],
      authEnabled: false,
      trustedProxies: ['loopback'],
    })).rejects.toThrow(/DOLLHOUSE_AUTH_ENABLED is false/);
  });

  it('passes when no multi-user methods are configured (trivial-consent only)', async () => {
    await expect(assertHostedDeploymentSafety({
      host: '0.0.0.0',
      methods: ['trivial-consent'],
      authEnabled: false,
      trustedProxies: undefined,
    })).resolves.toBeUndefined();

    await expect(assertHostedDeploymentSafety({
      host: '0.0.0.0',
      methods: undefined,
      authEnabled: false,
      trustedProxies: undefined,
    })).resolves.toBeUndefined();
  });

  it('H2: throws when non-loopback bind + multi-user method + auth disabled', async () => {
    await expect(assertHostedDeploymentSafety({
      host: '0.0.0.0',
      methods: ['github'],
      authEnabled: false,
      trustedProxies: ['loopback'], // doesn't matter; H2 fires first
    })).rejects.toThrow(/DOLLHOUSE_AUTH_ENABLED is false/);
  });

  it('H2: error message names the configured method so operators see what to fix', async () => {
    await expect(assertHostedDeploymentSafety({
      host: 'mcp.example.com',
      methods: ['local-password', 'magic-link'],
      authEnabled: false,
      trustedProxies: undefined,
    })).rejects.toThrow(/local-password,magic-link/);
  });

  it('H4: throws when non-loopback bind + multi-user method + auth enabled + no trusted proxies', async () => {
    await expect(assertHostedDeploymentSafety({
      host: '0.0.0.0',
      methods: ['github'],
      authEnabled: true,
      trustedProxies: undefined,
    })).rejects.toThrow(/DOLLHOUSE_TRUSTED_PROXIES is unset/);
  });

  it('cycle-9: error message names the loopback escape valve for native HTTPS deployments', async () => {
    // Cycle-10 fix (TPW-2): the cycle-9 commit specifically rewrote
    // this error to be operator-actionable — naming
    // `DOLLHOUSE_TRUSTED_PROXIES=loopback` as the answer for native
    // HTTPS deployments and CIDR examples for upstream proxies. The
    // earlier test only matched the leading "is unset" phrase, which
    // existed before cycle 9 too — a regression that reverted the
    // operator-actionable text would have passed the prior test.
    let err: unknown;
    try {
      await assertHostedDeploymentSafety({
        host: '0.0.0.0',
        methods: ['github'],
        authEnabled: true,
        trustedProxies: undefined,
      });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    // Native HTTPS escape valve named.
    expect(msg).toMatch(/DOLLHOUSE_TRUSTED_PROXIES=loopback/);
    expect(msg).toMatch(/native HTTPS/i);
    // Upstream-proxy guidance with concrete CIDR example.
    expect(msg).toMatch(/CIDR/);
    expect(msg).toMatch(/Cloudflare Tunnel|nginx|ALB|Cloud Run/);
  });

  it('cycle-9: H2 error message names the bootstrap CLI step alongside the env var', async () => {
    let err: unknown;
    try {
      await assertHostedDeploymentSafety({
        host: '0.0.0.0',
        methods: ['github'],
        authEnabled: false,
        trustedProxies: [PRIVATE_TEN_CIDR],
      });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toMatch(/DOLLHOUSE_AUTH_ENABLED is false/);
    expect(msg).toMatch(/bootstrap-admin CLI/);
  });

  // Cycle-12 fix: refuse the silent misconfiguration where an operator
  // behind an upstream proxy sets `loopback` only. The previous H4
  // guard fired when trustedProxies was empty/unset; this new guard
  // catches the wrong-value case.
  it('Round 12: refuses loopback-only trusted-proxies without native TLS on non-loopback bind', async () => {
    let err: unknown;
    try {
      await assertHostedDeploymentSafety({
        host: '0.0.0.0',
        methods: ['github'],
        authEnabled: true,
        trustedProxies: ['loopback'],
        nativeTls: false, // operator behind a proxy but only trusts loopback
      });
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).toMatch(/loopback/);
    expect(msg).toMatch(/native TLS/);
    expect(msg).toMatch(/CIDR/);
  });

  it('Round 12: ALLOWS loopback-only trusted-proxies WITH native TLS (correct native-HTTPS shape)', async () => {
    // Native HTTPS: the AS serves TLS itself. There's no upstream
    // proxy, so loopback-only is correct — Express ignores client-
    // supplied X-Forwarded-* headers.
    await expect(assertHostedDeploymentSafety({
      host: '0.0.0.0',
      methods: ['github'],
      authEnabled: true,
      trustedProxies: ['loopback'],
      nativeTls: true,
    })).resolves.toBeUndefined();
  });

  it('Round 12: ALLOWS loopback-only when nativeTls flag is undefined (backward compat)', async () => {
    // The flag defaults to undefined when callers don't pass it.
    // The guard only fires on `nativeTls === false`. This preserves
    // existing test behavior.
    await expect(assertHostedDeploymentSafety({
      host: '0.0.0.0',
      methods: ['github'],
      authEnabled: true,
      trustedProxies: ['loopback'],
      // nativeTls intentionally omitted
    })).resolves.toBeUndefined();
  });

  it('Round 12: ALLOWS real CIDR without native TLS (upstream-proxy shape)', async () => {
    // Behind Cloudflare Tunnel / nginx / ALB. Real CIDR trusted; no
    // local TLS. This is the canonical proxy deployment.
    await expect(assertHostedDeploymentSafety({
      host: '0.0.0.0',
      methods: ['github'],
      authEnabled: true,
      trustedProxies: [PRIVATE_TEN_CIDR],
      nativeTls: false,
    })).resolves.toBeUndefined();
  });

  it('H4: passes when non-loopback bind + multi-user + auth enabled + trusted proxies set', async () => {
    await expect(assertHostedDeploymentSafety({
      host: '0.0.0.0',
      methods: ['github'],
      authEnabled: true,
      trustedProxies: ['loopback'],
    })).resolves.toBeUndefined();

    await expect(assertHostedDeploymentSafety({
      host: 'mcp.example.com',
      methods: ['local-password'],
      authEnabled: true,
      trustedProxies: [PRIVATE_TEN_CIDR, PRIVATE_172_CIDR],
    })).resolves.toBeUndefined();
  });

  it('empty trusted-proxies array is treated as unset', async () => {
    // Defensive: an explicitly-empty list shouldn't accidentally pass
    // the H4 guard since the operator clearly didn't configure
    // trusted upstream proxies. Only loopback or a real CIDR list passes.
    await expect(assertHostedDeploymentSafety({
      host: '0.0.0.0',
      methods: ['github'],
      authEnabled: true,
      trustedProxies: [],
    })).rejects.toThrow(/DOLLHOUSE_TRUSTED_PROXIES is unset/);
  });

  describe('DOLLHOUSE_TOKEN_SECRET enforcement', () => {
    const originalSecret = process.env.DOLLHOUSE_TOKEN_SECRET;
    const originalAllowInsecure = process.env.DOLLHOUSE_ALLOW_INSECURE_TOKEN_STORE;
    afterEach(() => {
      if (originalSecret === undefined) delete process.env.DOLLHOUSE_TOKEN_SECRET;
      else process.env.DOLLHOUSE_TOKEN_SECRET = originalSecret;
      if (originalAllowInsecure === undefined) delete process.env.DOLLHOUSE_ALLOW_INSECURE_TOKEN_STORE;
      else process.env.DOLLHOUSE_ALLOW_INSECURE_TOKEN_STORE = originalAllowInsecure;
      jest.restoreAllMocks();
    });

    // A properly-secured exposed multi-user config (auth on, native TLS with
    // loopback-only trusted proxies) so the earlier checks pass and we reach the
    // token-secret guard rather than an earlier throw.
    const securedConfig = { host: '0.0.0.0', methods: ['github'], authEnabled: true, trustedProxies: ['loopback'], nativeTls: true } as const;

    it('refuses to start when DOLLHOUSE_TOKEN_SECRET is unset on an exposed multi-user deployment', async () => {
      delete process.env.DOLLHOUSE_TOKEN_SECRET;
      delete process.env.DOLLHOUSE_ALLOW_INSECURE_TOKEN_STORE;

      await expect(assertHostedDeploymentSafety({ ...securedConfig }))
        .rejects.toThrow(/Refusing to start: DOLLHOUSE_TOKEN_SECRET is not set/);
    });

    it('warns but starts when the insecure token store is explicitly allowed', async () => {
      delete process.env.DOLLHOUSE_TOKEN_SECRET;
      process.env.DOLLHOUSE_ALLOW_INSECURE_TOKEN_STORE = 'true';
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

      await expect(assertHostedDeploymentSafety({ ...securedConfig })).resolves.toBeUndefined();

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('DOLLHOUSE_TOKEN_SECRET is not set'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('DOLLHOUSE_ALLOW_INSECURE_TOKEN_STORE=true'));
    });

    it('accepts the opt-out value case-insensitively (TRUE)', async () => {
      delete process.env.DOLLHOUSE_TOKEN_SECRET;
      process.env.DOLLHOUSE_ALLOW_INSECURE_TOKEN_STORE = 'TRUE';
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

      await expect(assertHostedDeploymentSafety({ ...securedConfig })).resolves.toBeUndefined();

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('DOLLHOUSE_TOKEN_SECRET is not set'));
    });

    it('does not warn or throw when DOLLHOUSE_TOKEN_SECRET is set', async () => {
      process.env.DOLLHOUSE_TOKEN_SECRET = 'a-strong-random-secret';
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

      await expect(assertHostedDeploymentSafety({ ...securedConfig })).resolves.toBeUndefined();

      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('DOLLHOUSE_TOKEN_SECRET is not set'));
    });
  });
});
