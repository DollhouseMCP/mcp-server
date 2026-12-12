import { normalizeConnectReturnPath } from './ConnectIntent.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { logger } from '../../utils/logger.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';

import type { IConsoleIdentityResolver } from '../identity/IConsoleIdentityResolver.js';
import {
  CONSOLE_CSRF_COOKIE,
  CONSOLE_LOGIN_STATE_COOKIE,
  CONSOLE_SESSION_COOKIE,
  CONSOLE_SIGNUP_INTENT_COOKIE,
  readCookie,
  type ConsoleCookieDirective,
} from '../middleware/ConsoleCookies.js';
import type {
  ISelfSignupCompletionHandler,
  SelfSignupCompletionOutcome,
} from '../signup/SelfSignupAccountProvisioner.js';
import type { IConsoleOpaqueValueService } from '../security/ConsoleOpaqueValues.js';
import type { ISecretEncryptionService } from '../security/SecretEncryption.js';
import type { IConsoleAccountAdminStore } from '../stores/IConsoleAccountAdminStore.js';
import type { IConsoleSessionStore } from '../stores/IConsoleSessionStore.js';
import type { IConsoleFactorStore } from '../stores/IConsoleFactorStore.js';
import type { ConsoleLoginTransaction, ILoginTransactionStore } from '../stores/ILoginTransactionStore.js';
import type {
  ConsoleAuthenticatedContext,
  ConsoleCapability,
  ConsoleHandlerResult,
  ConsoleModuleDescriptor,
  ConsoleRequest,
} from '../platform/ConsolePlatformTypes.js';
import { CONSOLE_CAPABILITIES } from '../platform/ConsolePlatformTypes.js';
import { capabilitiesForRoles } from '../modules/account-admin/AccountAdminRoleAuthority.js';
import { normalizeConsoleReturnPath } from '../platform/ConsoleReturnPaths.js';
import type { IConsoleOAuthClient } from './IConsoleOAuthClient.js';

const LOGIN_TRANSACTION_TTL_MS = 10 * 60 * 1000;
const SESSION_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_ABSOLUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PKCE_VERIFIER_BYTES = 32;
const PKCE_SECRET_CLASS = 'pkce_verifier';
const AUTH_PATH = '/api/v1/auth';
const SELF_CAPABILITY = 'console:self';
const ADMIN_ACR = 'urn:dollhouse:acr:admin-stepup';
// The BFF attaches a maximum elevation lifetime; route-specific 30m/5m freshness remains enforced by authorization middleware.
const ELEVATION_TTL_MAX_MS = 30 * 60 * 1000;
// The callback accepts only recent AS administrative proof before any route-specific freshness check runs later.
const AUTH_TIME_FRESHNESS_MAX_MS = 30 * 60 * 1000;
// A proof-only re-authentication is forced with `prompt=login` + `max_age=0`, so its `auth_time` must be effectively "now".
const REAUTH_AUTH_TIME_MAX_MS = 5 * 60 * 1000;

export interface ConsoleBffAuthModuleOptions {
  readonly oauthClient: IConsoleOAuthClient;
  readonly loginTransactions: ILoginTransactionStore;
  readonly sessionStore: IConsoleSessionStore;
  readonly identityResolver: IConsoleIdentityResolver;
  /** Profile-field source for /auth/me — the same store /me/profile reads. */
  readonly accountAdminStore: IConsoleAccountAdminStore;
  readonly opaqueValues: IConsoleOpaqueValueService;
  readonly secretEncryption: ISecretEncryptionService;
  readonly publicBaseUrl: string;
  /** Decides whether a self re-authentication must also carry an OTP proof (TOTP enrolled). */
  readonly factorStore?: Pick<IConsoleFactorStore, 'getTotpStatus'> | null;
  readonly now?: () => Date;
  readonly sessionIdleTtlMs?: number;
  readonly sessionAbsoluteTtlMs?: number;
  /** Optional post-auth handler that completes self-serve public signup provisioning. */
  readonly selfSignupCompletion?: ISelfSignupCompletionHandler;
}

export function createConsoleBffAuthModule(options: ConsoleBffAuthModuleOptions): ConsoleModuleDescriptor {
  const service = new ConsoleBffAuthService(options);
  return {
    id: 'auth',
    apiVersion: 'v1',
    capabilities: [SELF_CAPABILITY],
    routes: [{
      method: 'GET',
      path: `${AUTH_PATH}/login`,
      audience: 'public',
      requiredCapability: 'none',
      ownership: 'flow_transaction',
      elevation: 'none',
      privacyClass: 'self_security',
      idempotency: 'not_applicable',
      handler: req => service.startLogin(req),
    }, {
      method: 'GET',
      path: `${AUTH_PATH}/callback`,
      audience: 'public',
      requiredCapability: 'none',
      ownership: 'flow_transaction',
      elevation: 'none',
      privacyClass: 'self_security',
      idempotency: 'not_applicable',
      handler: req => service.completeLogin(req),
    }, {
      method: 'GET',
      path: `${AUTH_PATH}/step-up`,
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_security',
      idempotency: 'not_applicable',
      handler: req => service.startStepUp(req),
    }, {
      method: 'GET',
      path: `${AUTH_PATH}/step-up/callback`,
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_security',
      idempotency: 'not_applicable',
      handler: req => service.completeStepUp(req),
    }, {
      method: 'GET',
      path: `${AUTH_PATH}/reauth`,
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_security',
      idempotency: 'not_applicable',
      handler: req => service.startReauth(req),
    }, {
      method: 'POST',
      path: `${AUTH_PATH}/step-down`,
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_security',
      idempotency: 'not_applicable',
      handler: req => service.stepDown(req),
    }, {
      method: 'POST',
      path: `${AUTH_PATH}/logout`,
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_security',
      idempotency: 'not_applicable',
      handler: req => service.logout(req),
    }, {
      method: 'GET',
      path: `${AUTH_PATH}/me`,
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_security',
      idempotency: 'not_applicable',
      handler: req => service.me(req),
    }],
  };
}

class ConsoleBffAuthService {
  private readonly redirectUri: string;

  constructor(private readonly options: ConsoleBffAuthModuleOptions) {
    this.redirectUri = new URL(`${AUTH_PATH}/callback`, normalizeBaseUrl(options.publicBaseUrl)).toString();
  }

  async startLogin(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const now = this.now();
    const transactionId = this.options.opaqueValues.createOpaqueValue();
    const state = this.options.opaqueValues.createOpaqueValue();
    const pkceVerifier = createPkceVerifier();
    const pkceVerifierEnc = this.options.secretEncryption.encrypt(
      Buffer.from(pkceVerifier, 'utf8'),
      pkceContext(transactionId),
    );
    await this.options.loginTransactions.create({
      idHash: this.options.opaqueValues.hashOpaqueValue(transactionId),
      flowKind: 'login',
      stateHash: this.options.opaqueValues.hashOpaqueValue(state),
      pkceVerifierEnc,
      userId: null,
      consoleSessionIdHash: null,
      requestedCapability: null,
      returnTo: readReturnTo(req),
      createdAt: now,
      expiresAt: new Date(now.getTime() + LOGIN_TRANSACTION_TTL_MS),
      consumedAt: null,
    });

    const signupLogin = this.options.selfSignupCompletion
      && readCookie(req.headers.cookie, CONSOLE_SIGNUP_INTENT_COOKIE);
    return {
      status: 302,
      redirectTo: this.options.oauthClient.createAuthorizationUrl({
        state,
        codeChallenge: createPkceChallenge(pkceVerifier),
        codeChallengeMethod: 'S256',
        redirectUri: this.redirectUri,
        ...(signupLogin ? { prompt: 'login', maxAgeSeconds: 0 } : {}),
      }),
      cookies: [{ operation: 'set', name: CONSOLE_LOGIN_STATE_COOKIE, value: transactionId }],
    };
  }

  async completeLogin(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const transactionId = readCookie(req.headers.cookie, CONSOLE_LOGIN_STATE_COOKIE);
    const code = singleQueryValue(req.query.code);
    const state = singleQueryValue(req.query.state);
    if (!transactionId || !code || !state) {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console login callback rejected: missing parameters');
      return failedCallback();
    }

    const transaction = await this.options.loginTransactions.consume(
      this.options.opaqueValues.hashOpaqueValue(transactionId),
      this.options.opaqueValues.hashOpaqueValue(state),
      this.now(),
    );
    if (transaction?.flowKind !== 'login') {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console login callback rejected: invalid transaction');
      return failedCallback();
    }

    const pkceVerifier = this.options.secretEncryption.decrypt(
      transaction.pkceVerifierEnc,
      pkceContext(transactionId),
    ).toString('utf8');
    let claims;
    try {
      claims = await this.options.oauthClient.exchangeAuthorizationCode({
        code,
        codeVerifier: pkceVerifier,
        redirectUri: this.redirectUri,
      });
    } catch {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console login callback rejected: code exchange failed');
      return failedCallback();
    }
    // Link this identity to its users row before resolving (idempotent). Lets a
    // CLI-provisioned admin — whose users row + role exist before any login — be
    // recognized on first console sign-in, and keeps console + MCP on one user.
    await this.options.identityResolver.linkAccount(claims.sub, claims.displayName);
    const principal = await this.options.identityResolver.resolveEnabledPrincipal(claims.sub);
    if (!principal) {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console login callback rejected: principal unavailable');
      return failedCallback();
    }

    let redirectTo = normalizeConnectReturnPath(transaction.returnTo);
    const cookies: ConsoleCookieDirective[] = [
      { operation: 'clear', name: CONSOLE_LOGIN_STATE_COOKIE },
    ];
    if (this.options.selfSignupCompletion) {
      const hasSignupIntentCookie = Boolean(readCookie(req.headers.cookie, CONSOLE_SIGNUP_INTENT_COOKIE));
      const completion = await this.options.selfSignupCompletion.completeIfPresent({
        cookieHeader: req.headers.cookie,
        userId: principal.userId,
        sub: principal.sub,
        returnTo: redirectTo,
      });
      if (shouldClearSignupIntentCookie(completion, hasSignupIntentCookie)) {
        cookies.push({ operation: 'clear', name: CONSOLE_SIGNUP_INTENT_COOKIE });
      }
      if (completion.handled) {
        redirectTo = normalizeConsoleReturnPath(completion.returnTo, '/ui/?welcome=1');
      }
    }

    const now = this.now();
    const sessionValue = this.options.opaqueValues.createOpaqueValue();
    const csrfValue = this.options.opaqueValues.createOpaqueValue();
    await this.options.sessionStore.create({
      idHash: this.options.opaqueValues.hashOpaqueValue(sessionValue),
      userId: principal.userId,
      authSub: principal.sub,
      csrfTokenHash: this.options.opaqueValues.hashOpaqueValue(csrfValue),
      grantedCapabilities: [SELF_CAPABILITY],
      elevation: null,
      // The AS's primary-authentication time (NOT the console session's creation time): a silent SSO
      // redirect mints a new session instantly, so only `auth_time` proves when credentials were entered.
      authTime: claims.authTime && claims.authTime <= now ? claims.authTime : null,
      createdAt: now,
      lastUsedAt: now,
      idleExpiresAt: new Date(now.getTime() + (this.options.sessionIdleTtlMs ?? SESSION_IDLE_TTL_MS)),
      absoluteExpiresAt: new Date(now.getTime() + (this.options.sessionAbsoluteTtlMs ?? SESSION_ABSOLUTE_TTL_MS)),
      revokedAt: null,
      lastIp: typeof req.ip === 'string' ? req.ip : null,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    });
    logConsoleAuthEvent('OPERATION_COMPLETED', 'LOW', 'Console login completed', { userId: principal.userId });

    cookies.push(
      { operation: 'set', name: CONSOLE_SESSION_COOKIE, value: sessionValue },
      { operation: 'set', name: CONSOLE_CSRF_COOKIE, value: csrfValue },
    );

    return {
      status: 302,
      redirectTo,
      cookies,
    };
  }

  async startStepUp(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const authentication = requireAuthentication(req);
    const capability = readRequestedAdminCapability(req);
    if (!capability) {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console step-up rejected: invalid capability', {
        userId: authentication.userId,
      });
      return invalidCapability();
    }
    // A step-up may only ever target a capability the principal's CURRENT roles entitle them to.
    const entitledPrincipal = await this.options.identityResolver.resolveEnabledPrincipal(authentication.authSub);
    if (entitledPrincipal?.userId !== authentication.userId ||
        !capabilitiesForRoles(entitledPrincipal.roles ?? []).includes(capability)) {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console step-up rejected: capability not entitled by roles', {
        userId: authentication.userId,
        requestedCapability: capability,
      });
      return stepUpForbidden();
    }
    const now = this.now();
    const transactionId = this.options.opaqueValues.createOpaqueValue();
    const state = this.options.opaqueValues.createOpaqueValue();
    const pkceVerifier = createPkceVerifier();
    const pkceVerifierEnc = this.options.secretEncryption.encrypt(
      Buffer.from(pkceVerifier, 'utf8'),
      pkceContext(transactionId),
    );
    await this.options.loginTransactions.create({
      idHash: this.options.opaqueValues.hashOpaqueValue(transactionId),
      flowKind: 'step_up',
      stateHash: this.options.opaqueValues.hashOpaqueValue(state),
      pkceVerifierEnc,
      userId: authentication.userId,
      consoleSessionIdHash: Buffer.from(authentication.sessionIdHash),
      requestedCapability: capability,
      returnTo: readReturnTo(req),
      createdAt: now,
      expiresAt: new Date(now.getTime() + LOGIN_TRANSACTION_TTL_MS),
      consumedAt: null,
    });

    return {
      status: 302,
      redirectTo: this.options.oauthClient.createAuthorizationUrl({
        state,
        codeChallenge: createPkceChallenge(pkceVerifier),
        codeChallengeMethod: 'S256',
        redirectUri: this.stepUpRedirectUri,
        prompt: 'login',
        maxAgeSeconds: 0,
        acrValues: ADMIN_ACR,
      }),
      cookies: [{ operation: 'set', name: CONSOLE_LOGIN_STATE_COOKIE, value: transactionId }],
    };
  }

  async completeStepUp(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const authentication = requireAuthentication(req);
    const transactionId = readCookie(req.headers.cookie, CONSOLE_LOGIN_STATE_COOKIE);
    const code = singleQueryValue(req.query.code);
    const state = singleQueryValue(req.query.state);
    if (!transactionId || !code || !state) {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console step-up rejected: missing parameters', {
        userId: authentication.userId,
      });
      logger.warn('[ConsoleBffAuthModule] step-up rejected: missing params', {
        hasTransactionId: !!transactionId, hasCode: !!code, hasState: !!state,
      });
      return failedCallback();
    }

    const transaction = await this.options.loginTransactions.consume(
      this.options.opaqueValues.hashOpaqueValue(transactionId),
      this.options.opaqueValues.hashOpaqueValue(state),
      this.now(),
    );
    if (transaction?.flowKind === 'reauth') {
      return this.completeReauth(authentication, transaction, transactionId, code);
    }
    if (transaction?.flowKind !== 'step_up' ||
        !transaction.userId ||
        !transaction.consoleSessionIdHash ||
        !transaction.requestedCapability ||
        transaction.userId !== authentication.userId ||
        !buffersEqual(transaction.consoleSessionIdHash, authentication.sessionIdHash)) {
      logger.warn('[ConsoleBffAuthModule] step-up rejected: transaction check', {
        found: !!transaction,
        flowKind: transaction?.flowKind,
        hasUserId: !!transaction?.userId,
        hasSessionHash: !!transaction?.consoleSessionIdHash,
        hasCapability: !!transaction?.requestedCapability,
        userIdMatch: transaction?.userId === authentication.userId,
        sessionMatch: !!transaction?.consoleSessionIdHash &&
          buffersEqual(transaction.consoleSessionIdHash, authentication.sessionIdHash),
      });
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console step-up rejected: invalid transaction', {
        userId: authentication.userId,
        flowKind: transaction?.flowKind ?? null,
      });
      return failedCallback();
    }

    const pkceVerifier = this.options.secretEncryption.decrypt(
      transaction.pkceVerifierEnc,
      pkceContext(transactionId),
    ).toString('utf8');
    let claims;
    try {
      claims = await this.options.oauthClient.exchangeAuthorizationCode({
        code,
        codeVerifier: pkceVerifier,
        redirectUri: this.stepUpRedirectUri,
      });
    } catch (error) {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console step-up rejected: code exchange failed', {
        userId: authentication.userId,
      });
      logger.warn('[ConsoleBffAuthModule] step-up rejected: code exchange failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return failedCallback();
    }
    const principal = await this.options.identityResolver.resolveEnabledPrincipal(claims.sub);
    const now = this.now();
    if (principal?.userId !== authentication.userId ||
        claims.acr !== ADMIN_ACR ||
        !claims.amr?.includes('otp') ||
        !claims.authTime ||
        claims.authTime > now ||
        claims.authTime.getTime() + AUTH_TIME_FRESHNESS_MAX_MS <= now.getTime()) {
      logger.warn(
        `[ConsoleBffAuthModule] step-up rejected: claims check — ` +
        `principalMatch=${principal?.userId === authentication.userId} ` +
        `acr=${String(claims.acr)} amr=${JSON.stringify(claims.amr ?? null)} ` +
        `hasOtp=${claims.amr?.includes('otp') ?? false} ` +
        `authTime=${claims.authTime?.toISOString() ?? 'none'} now=${now.toISOString()} ` +
        `inFuture=${claims.authTime ? claims.authTime > now : 'n/a'} ` +
        `stale=${claims.authTime ? claims.authTime.getTime() + AUTH_TIME_FRESHNESS_MAX_MS <= now.getTime() : 'n/a'}`,
      );
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console step-up rejected: claims check failed', {
        userId: authentication.userId,
        acr: claims.acr ?? null,
      });
      return failedCallback();
    }
    // One step-up elevates the session to the principal's FULL role-entitled admin capability set
    // (e.g. an `admin` gets operate + accounts + audit + security at once). There is deliberately NO
    // fallback to the requested capability: a principal whose roles entitle them to nothing (or not to
    // the requested capability) is refused and the session's granted capabilities are never touched.
    const elevationCapabilities = capabilitiesForRoles(principal.roles ?? []);
    if (!elevationCapabilities.includes(transaction.requestedCapability)) {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console step-up rejected: roles do not entitle capability', {
        userId: authentication.userId,
        requestedCapability: transaction.requestedCapability,
      });
      return { ...stepUpForbidden(), cookies: [{ operation: 'clear', name: CONSOLE_LOGIN_STATE_COOKIE }] };
    }
    const attached = await this.options.sessionStore.setElevation(authentication.sessionIdHash, {
      capabilities: elevationCapabilities,
      expiresAt: new Date(now.getTime() + ELEVATION_TTL_MAX_MS),
      acr: claims.acr,
      amr: claims.amr,
      authTime: claims.authTime,
    }, now);
    if (!attached) {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console step-up rejected: session elevation update failed', {
        userId: authentication.userId,
      });
      return failedCallback();
    }
    logConsoleAuthEvent('OPERATION_COMPLETED', 'LOW', 'Console step-up completed', {
      userId: authentication.userId,
      requestedCapability: transaction.requestedCapability,
    });
    return {
      status: 302,
      redirectTo: normalizeConnectReturnPath(transaction.returnTo),
      cookies: [{ operation: 'clear', name: CONSOLE_LOGIN_STATE_COOKIE }],
    };
  }

  /**
   * Proof-only re-authentication for irreversible self-serve actions (account deletion). Forces the AS to
   * actively re-authenticate (`prompt=login`, `max_age=0`) — never a silent SSO completion — and, when a
   * TOTP factor is enrolled, to require the OTP step. The result is recorded as a re-auth proof marker on
   * the console session; it never grants, elevates, or alters any capability.
   */
  async startReauth(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const authentication = requireAuthentication(req);
    const requireOtp = await this.requiresOtp(authentication.userId);
    const now = this.now();
    const transactionId = this.options.opaqueValues.createOpaqueValue();
    const state = this.options.opaqueValues.createOpaqueValue();
    const pkceVerifier = createPkceVerifier();
    const pkceVerifierEnc = this.options.secretEncryption.encrypt(
      Buffer.from(pkceVerifier, 'utf8'),
      pkceContext(transactionId),
    );
    await this.options.loginTransactions.create({
      idHash: this.options.opaqueValues.hashOpaqueValue(transactionId),
      flowKind: 'reauth',
      stateHash: this.options.opaqueValues.hashOpaqueValue(state),
      pkceVerifierEnc,
      userId: authentication.userId,
      consoleSessionIdHash: Buffer.from(authentication.sessionIdHash),
      requestedCapability: null,
      returnTo: readReturnTo(req),
      createdAt: now,
      expiresAt: new Date(now.getTime() + LOGIN_TRANSACTION_TTL_MS),
      consumedAt: null,
    });
    return {
      status: 302,
      redirectTo: this.options.oauthClient.createAuthorizationUrl({
        state,
        codeChallenge: createPkceChallenge(pkceVerifier),
        codeChallengeMethod: 'S256',
        redirectUri: this.stepUpRedirectUri,
        prompt: 'login',
        maxAgeSeconds: 0,
        ...(requireOtp ? { acrValues: ADMIN_ACR } : {}),
      }),
      cookies: [{ operation: 'set', name: CONSOLE_LOGIN_STATE_COOKIE, value: transactionId }],
    };
  }

  private async completeReauth(
    authentication: ConsoleAuthenticatedContext,
    transaction: ConsoleLoginTransaction,
    transactionId: string,
    code: string,
  ): Promise<ConsoleHandlerResult> {
    if (transaction.userId !== authentication.userId ||
        !transaction.consoleSessionIdHash ||
        !buffersEqual(transaction.consoleSessionIdHash, authentication.sessionIdHash)) {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console re-auth rejected: invalid transaction', {
        userId: authentication.userId,
      });
      return failedCallback();
    }
    const pkceVerifier = this.options.secretEncryption.decrypt(
      transaction.pkceVerifierEnc,
      pkceContext(transactionId),
    ).toString('utf8');
    let claims;
    try {
      claims = await this.options.oauthClient.exchangeAuthorizationCode({
        code,
        codeVerifier: pkceVerifier,
        redirectUri: this.stepUpRedirectUri,
      });
    } catch {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console re-auth rejected: code exchange failed', {
        userId: authentication.userId,
      });
      return failedCallback();
    }
    const principal = await this.options.identityResolver.resolveEnabledPrincipal(claims.sub);
    const now = this.now();
    const requireOtp = await this.requiresOtp(authentication.userId);
    if (principal?.userId !== authentication.userId ||
        !claims.authTime ||
        claims.authTime > now ||
        claims.authTime.getTime() + REAUTH_AUTH_TIME_MAX_MS <= now.getTime() ||
        (requireOtp && (claims.acr !== ADMIN_ACR || !claims.amr?.includes('otp')))) {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console re-auth rejected: claims check failed', {
        userId: authentication.userId,
        acr: claims.acr ?? null,
      });
      return failedCallback();
    }
    const recorded = await this.options.sessionStore.setReauthProof(authentication.sessionIdHash, {
      acr: claims.acr ?? 'urn:dollhouse:acr:reauth',
      amr: claims.amr ?? [],
      authTime: claims.authTime,
    }, now);
    if (!recorded) {
      logConsoleAuthEvent('OPERATION_FAILED', 'MEDIUM', 'Console re-auth rejected: session update failed', {
        userId: authentication.userId,
      });
      return failedCallback();
    }
    logConsoleAuthEvent('OPERATION_COMPLETED', 'LOW', 'Console re-auth completed', { userId: authentication.userId });
    return {
      status: 302,
      redirectTo: normalizeConnectReturnPath(transaction.returnTo),
      cookies: [{ operation: 'clear', name: CONSOLE_LOGIN_STATE_COOKIE }],
    };
  }

  /** True when the user has an active TOTP factor, i.e. the re-auth must carry an OTP proof. */
  private async requiresOtp(userId: string): Promise<boolean> {
    const status = await this.options.factorStore?.getTotpStatus(userId);
    return status?.enrolled === true;
  }

  async stepDown(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const authentication = requireAuthentication(req);
    await this.options.sessionStore.clearElevation(authentication.sessionIdHash, this.now());
    logConsoleAuthEvent('OPERATION_COMPLETED', 'LOW', 'Console step-down completed', {
      userId: authentication.userId,
    });
    return { status: 204 };
  }

  async logout(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const authentication = requireAuthentication(req);
    await this.options.sessionStore.revoke(authentication.sessionIdHash, this.now());
    logConsoleAuthEvent('OPERATION_COMPLETED', 'LOW', 'Console logout completed', {
      userId: authentication.userId,
    });
    return {
      status: 204,
      cookies: [
        { operation: 'clear', name: CONSOLE_SESSION_COOKIE },
        { operation: 'clear', name: CONSOLE_CSRF_COOKIE },
        { operation: 'clear', name: CONSOLE_LOGIN_STATE_COOKIE },
      ],
    };
  }

  async me(req: ConsoleRequest): Promise<ConsoleHandlerResult> {
    const authentication = requireAuthentication(req);
    // The admin capabilities this principal's role entitles them to step up
    // into — the honest signal for whether to offer elevation in the UI. A
    // (non-elevated) session only holds `console:self`, so this must come from
    // the role grant, not the session's current capabilities. Re-resolving keeps
    // it live: a revoked role stops offering elevation immediately. Resolution
    // failure (disabled/removed principal) falls back to none.
    const principal = await this.options.identityResolver.resolveEnabledPrincipal(authentication.authSub);
    const availableAdminCapabilities = principal ? capabilitiesForRoles(principal.roles ?? []) : [];
    // Profile fields for the SPA header, from the same store /me/profile
    // serves. Null-safe: a session can briefly outlive a deleted principal,
    // and /auth/me must keep answering (the SPA uses it to decide sign-out).
    const profile = await this.options.accountAdminStore.findPrincipal(authentication.userId);
    return {
      status: 200,
      body: {
        user_id: authentication.userId,
        auth_sub: authentication.authSub,
        display_name: profile?.displayName ?? null,
        email: profile?.email ?? null,
        auth_methods: profile ? [...profile.authMethods] : [],
        granted_capabilities: authentication.grantedCapabilities,
        available_admin_capabilities: availableAdminCapabilities,
        elevation: authentication.elevation
          ? {
            active: true,
            expires_at: authentication.elevation.expiresAt.toISOString(),
            acr: authentication.elevation.acr,
          }
          : { active: false, expires_at: null, acr: null },
      },
    };
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private get stepUpRedirectUri(): string {
    return new URL(`${AUTH_PATH}/step-up/callback`, normalizeBaseUrl(this.options.publicBaseUrl)).toString();
  }
}

function createPkceVerifier(): string {
  return randomBytes(PKCE_VERIFIER_BYTES).toString('base64url');
}

function createPkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}

function pkceContext(transactionId: string): { secretClass: string; ownerId: string } {
  return { secretClass: PKCE_SECRET_CLASS, ownerId: `login:${transactionId}` };
}

function readReturnTo(req: ConsoleRequest): string {
  return normalizeConnectReturnPath(singleQueryValue(req.query.return_to), req.query.client);
}

function readRequestedAdminCapability(req: ConsoleRequest): ConsoleCapability | null {
  const capability = singleQueryValue(req.query.capability);
  return isAdminCapability(capability) ? capability : null;
}

function isAdminCapability(value: string | null): value is ConsoleCapability {
  return !!value &&
    value.startsWith('console:admin:') &&
    (CONSOLE_CAPABILITIES as readonly string[]).includes(value);
}

function singleQueryValue(value: unknown): string | null {
  if (typeof value === 'string' && value !== '') return value;
  return null;
}

function normalizeBaseUrl(value: string): string {
  const url = new URL(value);
  url.pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function failedCallback(): ConsoleHandlerResult {
  return {
    status: 302,
    redirectTo: '/api/v1/auth/login',
    cookies: [{ operation: 'clear', name: CONSOLE_LOGIN_STATE_COOKIE }],
  };
}

function stepUpForbidden(): ConsoleHandlerResult {
  return {
    status: 403,
    body: {
      type: 'about:blank',
      title: 'Forbidden',
      status: 403,
      code: 'forbidden',
      detail: 'Your roles do not entitle you to the requested administrative capability.',
    },
  };
}

function invalidCapability(): ConsoleHandlerResult {
  return {
    status: 400,
    body: {
      type: 'about:blank',
      title: 'Invalid request',
      status: 400,
      code: 'invalid_capability',
      detail: 'Step-up requires a valid administrative console capability.',
    },
  };
}

function logConsoleAuthEvent(
  type: 'OPERATION_COMPLETED' | 'OPERATION_FAILED',
  severity: 'LOW' | 'MEDIUM',
  details: string,
  additionalData?: Record<string, unknown>,
): void {
  SecurityMonitor.logSecurityEvent({
    type,
    severity,
    source: 'ConsoleBffAuthModule',
    details,
    additionalData,
  });
}

function requireAuthentication(req: ConsoleRequest): ConsoleAuthenticatedContext {
  if (!req.consoleAuthentication) {
    throw new Error('Console authentication context is required');
  }
  return req.consoleAuthentication;
}

function shouldClearSignupIntentCookie(
  completion: SelfSignupCompletionOutcome,
  hasSignupIntentCookie: boolean,
): boolean {
  if (completion.clearIntentCookie === false) return false;
  return completion.handled || completion.clearIntentCookie === true || hasSignupIntentCookie;
}

function buffersEqual(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}
