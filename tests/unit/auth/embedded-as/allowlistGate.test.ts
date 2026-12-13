/**
 * Unit tests for the shared allowlist gate decision function.
 *
 * The full decision matrix (5 rules from `allowlistGate.ts`):
 *
 *   1. Bootstrap admin → PASS (always, regardless of REQUIRED or list state)
 *   2. Identity matches allowlist → PASS
 *   3. REQUIRED=true + no match → DENY
 *   4. REQUIRED=false + empty list → PASS (back-compat)
 *   5. REQUIRED=false + populated list + no match → DENY
 *
 * Plus: denial emits an `auth.allowlist_denied` audit event with the
 * identity values for operator diagnostics.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  checkAllowlistGate,
  provisionAccountThroughAllowlistGate,
  renderAllowlistDeniedPage,
  withSignInAllowlistAuthority,
  type SignInAllowlistAuthority,
} from '../../../../src/auth/embedded-as/allowlistGate.js';
import { FilesystemAuthStorageLayer } from '../../../../src/auth/embedded-as/storage/FilesystemAuthStorageLayer.js';
import { InMemoryAuthStorageLayer } from '../../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import { logger } from '../../../../src/utils/logger.js';

const ALICE_EMAIL = 'alice@example.com';

describe('checkAllowlistGate — decision matrix', () => {
  let storage: InMemoryAuthStorageLayer;

  beforeEach(() => {
    storage = new InMemoryAuthStorageLayer();
  });

  // ── Rule 1: bootstrap admin always passes ────────────────────────────

  describe('bootstrap admin always passes', () => {
    it('passes with REQUIRED=true + empty list', async () => {
      await storage.markBootstrapComplete('github_42', 'github');
      const result = await checkAllowlistGate(
        { sub: 'github_42', method: 'github', email: 'todd@example.com', githubUsername: 'insomnolence', githubId: '42' },
        { storage, required: true },
      );
      expect(result.allowed).toBe(true);
    });

    it('passes with REQUIRED=false + populated list that does NOT include them', async () => {
      await storage.markBootstrapComplete('github_42', 'github');
      await storage.allowlistAdd({ kind: 'email', value: 'someone-else@example.com' });
      const result = await checkAllowlistGate(
        { sub: 'github_42', method: 'github', email: 'todd@example.com', githubId: '42' },
        { storage, required: false },
      );
      expect(result.allowed).toBe(true);
    });

    it('only matches when method also matches — bootstrap admin pre-claimed under github is NOT auto-passed under magic-link', async () => {
      await storage.markBootstrapComplete('github_42', 'github');
      const result = await checkAllowlistGate(
        // Same sub but method=magic-link this time; bootstrap pre-claim
        // was for github, so this is NOT the bootstrap admin for this path.
        { sub: 'github_42', method: 'magic-link', email: 'todd@example.com' },
        { storage, required: true },
      );
      expect(result.allowed).toBe(false);
    });
  });

  // ── Rule 2: allowlist match wins ─────────────────────────────────────

  describe('allowlist match wins', () => {
    it('passes when email is on the list (REQUIRED=true)', async () => {
      await storage.allowlistAdd({ kind: 'email', value: ALICE_EMAIL });
      const result = await checkAllowlistGate(
        { sub: 'github_99', method: 'github', email: ALICE_EMAIL, githubId: '99' },
        { storage, required: true },
      );
      expect(result.allowed).toBe(true);
    });

    it('passes when github_username is on the list', async () => {
      await storage.allowlistAdd({ kind: 'github_username', value: 'mick' });
      const result = await checkAllowlistGate(
        { sub: 'github_77', method: 'github', email: 'mick@example.com', githubUsername: 'mick', githubId: '77' },
        { storage, required: true },
      );
      expect(result.allowed).toBe(true);
    });

    it('passes when github_id matches even if username + email do not', async () => {
      await storage.allowlistAdd({ kind: 'github_id', value: '1125822' });
      const result = await checkAllowlistGate(
        // Username was renamed at GitHub, email private — only the numeric ID is stable.
        { sub: 'github_1125822', method: 'github', email: 'renamed@example.com', githubUsername: 'new-handle', githubId: '1125822' },
        { storage, required: true },
      );
      expect(result.allowed).toBe(true);
    });

    it('email match is case-insensitive on the caller side', async () => {
      await storage.allowlistAdd({ kind: 'email', value: ALICE_EMAIL });
      const result = await checkAllowlistGate(
        { sub: 'github_99', method: 'github', email: 'ALICE@example.com' },
        { storage, required: true },
      );
      expect(result.allowed).toBe(true);
    });

    it('keeps look-alike Unicode email principals distinct', async () => {
      const cyrillicAlice = '\u0430lice@example.com';
      await storage.allowlistAdd({ kind: 'email', value: cyrillicAlice });

      await expect(storage.allowlistMatchesIdentity({ email: cyrillicAlice })).resolves.toBe(true);
      await expect(storage.allowlistMatchesIdentity({ email: ALICE_EMAIL })).resolves.toBe(false);
    });

    it('matches canonically equivalent Unicode email encodings', async () => {
      await storage.allowlistAdd({ kind: 'email', value: 'jose\u0301@example.com' });

      await expect(storage.allowlistMatchesIdentity({ email: 'jos\u00e9@example.com' })).resolves.toBe(true);
    });

    it('uses an injected sign-in authority instead of the legacy storage allowlist', async () => {
      const authority = fixedAuthority({
        entries: 1,
        matches: true,
      });
      const result = await checkAllowlistGate(
        { sub: 'github_99', method: 'github', email: ALICE_EMAIL, githubId: '99' },
        { storage, authority, required: true },
      );
      expect(result.allowed).toBe(true);
      expect(await storage.allowlistList()).toHaveLength(0);
    });
  });

  // ── Rule 3: REQUIRED=true + no match → DENY ──────────────────────────

  describe('REQUIRED=true rejects unmatched identities', () => {
    it('denies when empty list and not bootstrap admin', async () => {
      const result = await checkAllowlistGate(
        { sub: 'github_99', method: 'github', email: ALICE_EMAIL, githubId: '99' },
        { storage, required: true },
      );
      expect(result.allowed).toBe(false);
      if (!result.allowed) {
        expect(result.reason).toMatch(/required/i);
      }
    });

    it('denies when list populated but identity not on it', async () => {
      await storage.allowlistAdd({ kind: 'email', value: 'someone-else@example.com' });
      const result = await checkAllowlistGate(
        { sub: 'github_99', method: 'github', email: ALICE_EMAIL, githubId: '99' },
        { storage, required: true },
      );
      expect(result.allowed).toBe(false);
    });
  });

  // ── Rule 4: REQUIRED=false + empty list → PASS (back-compat) ─────────

  describe('REQUIRED=false back-compat: empty list = no gate', () => {
    it('passes when allowlist is empty (no entries configured)', async () => {
      const result = await checkAllowlistGate(
        { sub: 'github_99', method: 'github', email: 'anyone@example.com', githubId: '99' },
        { storage, required: false },
      );
      expect(result.allowed).toBe(true);
    });

    it('uses the injected authority entry state for back-compat empty-list behavior', async () => {
      await storage.allowlistAdd({ kind: 'email', value: 'someone-else@example.com' });
      const authority = fixedAuthority({
        entries: 0,
        matches: false,
      });
      const result = await checkAllowlistGate(
        { sub: 'github_99', method: 'github', email: ALICE_EMAIL, githubId: '99' },
        { storage, authority, required: false },
      );
      expect(result.allowed).toBe(true);
    });

    it('can adapt legacy storage to a replacement sign-in authority', async () => {
      const wrapped = withSignInAllowlistAuthority(storage, fixedAuthority({
        entries: 1,
        matches: true,
      }));
      const result = await checkAllowlistGate(
        { sub: 'github_99', method: 'github', email: ALICE_EMAIL, githubId: '99' },
        { storage: wrapped, required: true },
      );
      expect(result.allowed).toBe(true);
      expect(await storage.allowlistList()).toHaveLength(0);
    });
  });

  // ── Rule 5: REQUIRED=false + populated + no match → DENY ─────────────

  describe('REQUIRED=false + populated list rejects unmatched', () => {
    it('denies when list has entries and identity is not on it', async () => {
      await storage.allowlistAdd({ kind: 'email', value: 'someone-else@example.com' });
      const result = await checkAllowlistGate(
        { sub: 'github_99', method: 'github', email: ALICE_EMAIL, githubId: '99' },
        { storage, required: false },
      );
      expect(result.allowed).toBe(false);
      if (!result.allowed) {
        expect(result.reason).toMatch(/allowlist/i);
      }
    });
  });

  // ── Audit emission ───────────────────────────────────────────────────

  describe('audit log on denial', () => {
    it('writes auth.allowlist_denied with identity values on denial', async () => {
      const result = await checkAllowlistGate(
        {
          sub: 'github_99',
          method: 'github',
          email: ALICE_EMAIL,
          githubUsername: 'alice',
          githubId: '99',
          provider: 'github',
          externalSub: '99',
        },
        { storage, required: true },
      );
      expect(result.allowed).toBe(false);

      const events = await storage.listIdentityEvents({ type: 'auth.allowlist_denied' });
      expect(events).toHaveLength(1);
      expect(events[0]?.sub).toBe('github_99');
      expect(events[0]?.provider).toBe('github');
      expect(events[0]?.externalSub).toBe('99');
      const details = events[0]?.details as Record<string, unknown>;
      expect(details.method).toBe('github');
      expect(details.email).toBe(ALICE_EMAIL);
      expect(details.githubUsername).toBe('alice');
    });

    it('does NOT write an audit event when the identity passes', async () => {
      await storage.allowlistAdd({ kind: 'email', value: ALICE_EMAIL });
      await checkAllowlistGate(
        { sub: 'github_99', method: 'github', email: ALICE_EMAIL },
        { storage, required: true },
      );

      const events = await storage.listIdentityEvents({ type: 'auth.allowlist_denied' });
      expect(events).toHaveLength(0);
    });
  });

  // ── Per-method coverage — all 3 methods can hit the gate ─────────────

  describe('all 3 sign-in methods exercise the gate uniformly', () => {
    it('github method denial', async () => {
      const result = await checkAllowlistGate(
        { sub: 'github_99', method: 'github', email: ALICE_EMAIL },
        { storage, required: true },
      );
      expect(result.allowed).toBe(false);
    });

    it('magic-link method denial', async () => {
      const result = await checkAllowlistGate(
        { sub: 'magic-link_abc', method: 'magic-link', email: ALICE_EMAIL },
        { storage, required: true },
      );
      expect(result.allowed).toBe(false);
    });

    it('local-password method denial', async () => {
      const result = await checkAllowlistGate(
        { sub: 'local_alice', method: 'local-password', email: ALICE_EMAIL },
        { storage, required: true },
      );
      expect(result.allowed).toBe(false);
    });
  });
});

describe('provisionAccountThroughAllowlistGate', () => {
  afterEach(() => { jest.restoreAllMocks(); });

  it('delegates gate evaluation and persistence to an atomic authority when available', async () => {
    const storage = new InMemoryAuthStorageLayer();
    const provisionAccountIfAllowed = jest.fn<SignInAllowlistAuthority['provisionAccountIfAllowed']>()
      .mockResolvedValue({ allowed: true });
    const authority: SignInAllowlistAuthority = {
      ...fixedAuthority({ entries: 1, matches: true }),
      provisionAccountIfAllowed,
    };
    const account = {
      sub: 'github_42',
      provider: 'github',
      externalSub: '42',
      emailVerified: true,
      createdAt: 1,
      updatedAt: 1,
    };
    const successAuditEvent = {
      type: 'auth.social.identity_changed',
      sub: account.sub,
      timestamp: 1,
    };

    await expect(provisionAccountThroughAllowlistGate(
      { sub: 'github_42', method: 'github', githubId: '42' },
      { storage, authority, required: true },
      account,
      successAuditEvent,
    )).resolves.toEqual({ allowed: true });

    expect(provisionAccountIfAllowed).toHaveBeenCalledTimes(1);
    expect(provisionAccountIfAllowed).toHaveBeenCalledWith(expect.objectContaining({
      account,
      successAuditEvent,
    }));
    await expect(storage.getAccount('github_42')).resolves.toBeNull();
  });

  const identity = { sub: 'github_42', method: 'github' as const, githubId: '42', email: ALICE_EMAIL };
  const account = {
    sub: identity.sub, provider: 'github', externalSub: '42', emailVerified: true, createdAt: 1, updatedAt: 2,
  };
  const event = {
    type: 'auth.social.identity_changed', sub: identity.sub, timestamp: 2, details: { grantsRevoked: 3 },
  };
  const pending = 'auth.social.identity_change_pending';
  const failed = 'auth.social.identity_change_failed';
  const warning = 'auth.identity_audit_write_failed';

  function fixture() {
    const storage = new InMemoryAuthStorageLayer();
    const authority = fixedAuthority({ entries: 1, matches: true });
    const matches = jest.spyOn(authority, 'matchesIdentity');
    const append = jest.spyOn(storage, 'recordIdentityEvent');
    const upsert = jest.spyOn(storage, 'upsertAccount');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const provision = () => provisionAccountThroughAllowlistGate(identity, { storage, authority, required: true }, account, event);
    return { storage, authority, matches, append, upsert, warn, provision };
  }

  it('writes pending, upserts once, then appends the change with the same opaque ID', async () => {
    const { storage, matches, append, upsert, provision } = fixture();
    await expect(provision()).resolves.toEqual({ allowed: true });
    expect(matches).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(append.mock.invocationCallOrder[0]).toBeLessThan(upsert.mock.invocationCallOrder[0]);
    expect(append.mock.invocationCallOrder[1]).toBeGreaterThan(upsert.mock.invocationCallOrder[0]);
    const events = await storage.listIdentityEvents();
    const attemptId = events[0].details?.attemptId;
    expect(attemptId).toMatch(/^[0-9a-f-]{36}$/);
    expect(events).toEqual([
      { type: pending, timestamp: event.timestamp, details: { attemptId } },
      { ...event, details: { ...event.details, attemptId } },
    ]);
    expect(await storage.getAccount(identity.sub)).toEqual(account);
  });

  it('retains pending evidence on disk if the final append fails after a durable update', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'identity-audit-'));
    try {
      const storage = new FilesystemAuthStorageLayer({ rootDir });
      const append = storage.recordIdentityEvent.bind(storage);
      const error = new Error('audit unavailable');
      jest.spyOn(storage, 'recordIdentityEvent').mockImplementationOnce(append).mockRejectedValueOnce(error);
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
      await expect(provisionAccountThroughAllowlistGate(identity, { storage, required: false }, account, event))
        .rejects.toBe(error);
      const reopened = new FilesystemAuthStorageLayer({ rootDir });
      expect(await reopened.getAccount(identity.sub)).toEqual(account);
      const events = await reopened.listIdentityEvents();
      expect(events).toEqual([{ type: pending, timestamp: event.timestamp, details: { attemptId: expect.any(String) } }]);
      expect(warn.mock.calls).toEqual([[warning, {
        stage: 'committed', method: 'github', attemptId: events[0].details?.attemptId,
      }]]);
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it('upserts without any audit writes when there is no change', async () => {
    const { storage, authority, matches, append, upsert } = fixture();
    await provisionAccountThroughAllowlistGate(identity, { storage, authority, required: true }, account);
    expect(matches).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(append).not.toHaveBeenCalled();
  });

  it('still denies when denial evidence fails and warns once without identifiers', async () => {
    const { matches, append, upsert, warn, provision } = fixture();
    matches.mockResolvedValue(false);
    append.mockRejectedValueOnce(new Error(ALICE_EMAIL));
    await expect(provision()).resolves.toMatchObject({ allowed: false });
    expect(matches).toHaveBeenCalledTimes(1);
    expect(upsert).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ type: 'auth.allowlist_denied' }));
    expect(warn.mock.calls).toEqual([[warning, { stage: 'denied', method: 'github' }]]);
  });

  it.each(['authority', 'storage'])('never retries an atomic %s rejection via weaker writes', async adapter => {
    const { storage, authority, upsert, append, matches, provision } = fixture();
    const error = new Error('atomic write rejected');
    const write = jest.fn(async () => { throw error; });
    if (adapter === 'authority') authority.provisionAccountIfAllowed = write;
    else Object.assign(storage, { upsertAccountWithIdentityEvent: write });
    await expect(provision()).rejects.toBe(error);
    expect(write).toHaveBeenCalledTimes(1);
    expect(matches).toHaveBeenCalledTimes(adapter === 'authority' ? 0 : 1);
    expect(upsert).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it('records only the upsert rejection and propagates the original failure', async () => {
    const { storage, upsert, warn, provision } = fixture();
    const error = new Error('upsert failed');
    upsert.mockRejectedValueOnce(error);
    await expect(provision()).rejects.toBe(error);
    const events = await storage.listIdentityEvents();
    const attemptId = events[0].details?.attemptId;
    expect(events).toEqual([
      { type: pending, timestamp: event.timestamp, details: { attemptId } },
      { type: failed, timestamp: expect.any(Number), details: { attemptId, stage: 'upsert' } },
    ]);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['pending', 'upsert_failed', 'committed'])('propagates failures at %s without a false terminal event', async stage => {
    const { storage, append, upsert, warn, provision } = fixture();
    const auditError = new Error(ALICE_EMAIL);
    const writeError = new Error('rejected');
    const types = [pending];
    if (stage !== 'pending') {
      append.mockImplementationOnce(InMemoryAuthStorageLayer.prototype.recordIdentityEvent.bind(storage));
      types.push(stage === 'committed' ? event.type : failed);
    }
    if (stage === 'upsert_failed') upsert.mockRejectedValueOnce(writeError);
    append.mockRejectedValueOnce(auditError);
    await expect(provision()).rejects.toBe(stage === 'upsert_failed' ? writeError : auditError);
    expect(append.mock.calls.map(([row]) => row.type)).toEqual(types);
    const attemptId = append.mock.calls[0][0].details?.attemptId;
    expect(attemptId).toEqual(expect.any(String));
    expect(warn.mock.calls).toEqual([[warning, { stage, method: 'github', attemptId }]]);
    expect(upsert).toHaveBeenCalledTimes(stage === 'pending' ? 0 : 1);
    expect(await storage.getAccount(identity.sub)).toEqual(stage === 'committed' ? account : null);
    expect((await storage.listIdentityEvents()).map(row => row.type)).toEqual(stage === 'pending' ? [] : [pending]);
  });
});

describe('revoked identity tombstones', () => {
  it('denies a matching revoked identity before permissive empty-list fallback', async () => {
    const storage = new InMemoryAuthStorageLayer();
    const authority: SignInAllowlistAuthority = {
      ...fixedAuthority({ entries: 0, matches: false }),
      deniesIdentity: () => Promise.resolve(true),
    };

    await expect(checkAllowlistGate(
      { sub: 'github_42', method: 'github', githubId: '42' },
      { storage, authority, required: false },
    )).resolves.toEqual({
      allowed: false,
      reason: 'This identity is not on the sign-in allowlist.',
    });
  });
});

function fixedAuthority(options: {
  readonly entries: number;
  readonly matches: boolean;
}): SignInAllowlistAuthority {
  return {
    hasAnyEntries: () => Promise.resolve(options.entries > 0),
    listEntries: () => Promise.resolve(Array.from({ length: options.entries }, (_, index) => ({
      id: `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`,
      kind: 'email',
      value: `placeholder-${index}@example.test`,
      note: null,
      createdBy: null,
      createdAt: new Date('2026-05-30T00:00:00.000Z'),
    }))),
    matchesIdentity: () => Promise.resolve(options.matches),
  };
}

describe('renderAllowlistDeniedPage', () => {
  it('returns valid HTML with the standard denial copy', () => {
    const html = renderAllowlistDeniedPage();
    expect(html).toMatch(/<!doctype html>/i);
    expect(html).toMatch(/Access denied/);
    expect(html).toMatch(/access policy/i);
  });

  it('does NOT echo back any identity values (PII leak resistance)', () => {
    const html = renderAllowlistDeniedPage();
    // The page is identity-agnostic by contract — never reflects email,
    // username, or sub. If a future change adds those, this test breaks
    // and the rationale is reconsidered explicitly.
    expect(html).not.toMatch(/@example\.com/);
    expect(html).not.toMatch(/github_/);
  });

  it.each([
    '<script>alert("xss")</script>',
    '<SCRIPT>alert("xss")</SCRIPT>',
    '<ScRiPt data-test="xss">alert("xss")</sCrIpT>',
  ])('escapes operator-supplied contact note: %s', contactNote => {
    const html = renderAllowlistDeniedPage(contactNote);
    expect(html).not.toMatch(/<script(?:\s|>)/i);
    expect(html).toMatch(/&lt;script(?:\s|&gt;)/i);
    expect(html).toMatch(/&quot;|alert\(/);
  });

  it('omits the contact-note block when no note is supplied', () => {
    const html = renderAllowlistDeniedPage();
    // The note paragraph is conditional — verify no empty <p></p> dangler.
    expect(html).not.toMatch(/<p>\s*<\/p>/);
  });
});
