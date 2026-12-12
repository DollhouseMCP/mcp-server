/**
 * TrivialConsentMethod
 *
 * Solo-localhost auth method: zero-config consent for the operator's own
 * machine. On first use, the embedded AS auto-creates a single account
 * derived from the OS user (or DOLLHOUSE_USER), and the consent page is
 * a single-button "Approve Connector" form.
 *
 * Selected when no other auth method is configured AND the bind is
 * loopback (per docs/PRODUCTION-AUTH-ARCHITECTURE.md §8.1 mode-inference
 * rules). Replaces the EmbeddedOAuthProvider's hand-rolled consent page
 * carried over from the dev's first stab.
 *
 * @module auth/embedded-as/methods/TrivialConsentMethod
 */

import { renderAuthPage } from '../authPage.js';
import os from 'node:os';
import type {
  AuthenticatedIdentity,
  IAuthMethod,
  InteractionContext,
  InteractionInput,
  InteractionResult,
  InteractionStep,
} from '../IAuthMethod.js';
import type { IAuthStorageLayer } from '../storage/IAuthStorageLayer.js';

const LOCAL_PROVIDER = 'local';

export interface TrivialConsentMethodOptions {
  /** OS-derived identity. Defaults to DOLLHOUSE_USER || os.userInfo().username. */
  defaultSubject?: string;
  /** Display name shown on the consent page. */
  defaultDisplayName?: string;
  /**
   * Storage layer used to stamp `lastAuthAt` on every approval, so the
   * AS's `extraTokenClaims` hook can emit the `auth_time` claim required
   * by spec line 927 ("every issued access token carries auth_time").
   * Optional only because some unit tests construct the method standalone;
   * production wiring through AuthProviderFactory always supplies it.
   */
  storage?: IAuthStorageLayer;
}

export class TrivialConsentMethod implements IAuthMethod {
  readonly id = 'trivial-consent' as const;
  readonly displayName = 'Local Operator';

  private readonly externalSub: string;
  private readonly displayNameForUser: string;
  private readonly storage: IAuthStorageLayer | undefined;

  constructor(options: TrivialConsentMethodOptions = {}) {
    this.externalSub = options.defaultSubject ?? defaultLocalSubject();
    this.displayNameForUser = options.defaultDisplayName ?? this.externalSub;
    this.storage = options.storage;
  }

  /**
   * Stable sub returned in JWTs and used as the IAuthStorageLayer account key.
   * Format `${provider}_${externalSub}` — underscore separator chosen to satisfy
   * the project-wide userId regex `/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/` so the
   * sub flows through HttpSession/UserIdentity validation unchanged.
   */
  get sub(): string {
    return `${LOCAL_PROVIDER}_${this.externalSub}`;
  }

  async beginInteraction(ctx: InteractionContext): Promise<InteractionStep> {
    const csrfToken = ''; // CSRF added at the InteractionRouter level (must-fix #6)
    const html = this.renderConsentPage(ctx, csrfToken);
    return { kind: 'render-html', html, csrfToken };
  }

  async completeInteraction(
    _ctx: InteractionContext,
    _input: InteractionInput,
  ): Promise<InteractionResult> {
    // Trivial consent has no real form fields to validate; clicking
    // "Approve Connector" is the consent. CSRF is verified by the
    // InteractionRouter before calling completeInteraction.
    //
    // Ensure the account row exists so `finishInteractionWithIdentity`
    // can stamp `lastAuthAt` and `extraTokenClaims` can emit `auth_time`
    // (spec line 927). Without this row trivial-consent tokens silently
    // omit the claim, leaving the contract unconditionally violated.
    if (this.storage) {
      const existing = await this.storage.getAccount(this.sub);
      const now = Date.now();
      await this.storage.upsertAccount({
        sub: this.sub,
        provider: LOCAL_PROVIDER,
        externalSub: this.externalSub,
        displayName: this.displayNameForUser,
        emailVerified: false,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        // lastAuthAt left for the router to stamp atomically post-consent.
      });
    }
    return {
      kind: 'authenticated',
      identity: this.makeIdentity(),
    };
  }

  async findAccount(sub: string): Promise<AuthenticatedIdentity | null> {
    if (sub !== this.sub) return null;
    return this.makeIdentity();
  }

  private makeIdentity(): AuthenticatedIdentity {
    return {
      sub: this.sub,
      displayName: this.displayNameForUser,
      // Trivial consent doesn't verify email — that's social/magic-link.
      emailVerified: false,
    };
  }

  private renderConsentPage(ctx: InteractionContext, csrfToken: string): string {
    const clientLabel = escapeHtml(ctx.clientId);
    const subjectLabel = escapeHtml(this.displayNameForUser);
    const csrfInput = csrfToken
      ? `<input type="hidden" name="csrf_token" value="${escapeHtml(csrfToken)}">`
      : '';

    const body = `<h1>Connect to DollhouseMCP</h1>
<p>Approve this connector to use DollhouseMCP tools over MCP Streamable HTTP.</p>
<p class="muted">Operator: ${subjectLabel}</p>
<p class="muted">Client: ${clientLabel}</p>
<form method="post">
  ${csrfInput}
  <button type="submit" name="action" value="approve">Approve Connector</button>
</form>`;
    return renderAuthPage('DollhouseMCP Connector', body);
  }
}

function defaultLocalSubject(): string {
  // eslint-disable-next-line no-restricted-syntax -- DMCP-ENV-001 documented exception: DOLLHOUSE_USER is intentionally not in env.ts schema (identity label, not a secret; integration tests legitimately mutate at runtime)
  const envUser = process.env.DOLLHOUSE_USER?.trim();
  if (envUser) return envUser;
  try {
    return os.userInfo().username || 'local-operator';
  } catch {
    return 'local-operator';
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;');
}
