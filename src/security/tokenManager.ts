/**
 * Secure GitHub token management and validation
 */

import { isGitHubRateLimited } from '../auth/github/githubRateLimit.js';
import { isMultiUserHttpProcess } from '../auth/MultiUserSignIn.js';
import { logger } from '../utils/logger.js';
import { RateLimiter } from '../utils/RateLimiter.js';
import { SecurityError } from './errors.js';
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { homedir } from 'node:os';
import { SecurityMonitor } from './securityMonitor.js';
import { UnicodeValidator } from './validators/unicodeValidator.js';
import { IFileOperationsService } from '../services/FileOperationsService.js';
import type { ITokenStore } from './tokenStores/ITokenStore.js';
import { FileTokenStore } from './tokenStores/FileTokenStore.js';

export interface TokenScopes {
  required: string[];
  optional?: string[];
}

type ValidationFailure = 'refused' | 'rate_limited' | 'unavailable';

async function validationFailure(response: Response, signal: AbortSignal): Promise<ValidationFailure> {
  if (isGitHubRateLimited(response)) return 'rate_limited';
  if (response.status !== 403) return response.status === 401 ? 'refused' : 'unavailable';

  const data = await response.json().catch(() => null);
  // An interrupted body is inconclusive, unlike a completed non-JSON refusal.
  signal.throwIfAborted();
  const message = typeof data?.message === 'string' ? data.message : undefined;
  return isGitHubRateLimited(response, message) ? 'rate_limited' : 'refused';
}

export interface TokenValidationResult {
  failure?: ValidationFailure;
  isValid: boolean;
  scopes?: string[];
  rateLimit?: {
    remaining: number;
    resetTime: Date;
  };
  rateLimitExceeded?: boolean;
  retryAfterMs?: number;
  error?: string;
}

const GITHUB_TOKEN_PATTERNS = {
  // More flexible patterns - accept any content after the prefix
  PERSONAL_ACCESS_TOKEN: /^ghp_.+$/,      // Personal access tokens
  FINE_GRAINED_PAT: /^github_pat_.+$/,    // Fine-grained personal access tokens
  INSTALLATION_TOKEN: /^ghs_.+$/,         // GitHub App installation tokens
  USER_ACCESS_TOKEN: /^ghu_.+$/,          // GitHub App user-to-server tokens
  REFRESH_TOKEN: /^ghr_.+$/,              // Refresh tokens
  OAUTH_ACCESS_TOKEN: /^gho_.+$/,         // OAuth device flow tokens
  // Generic pattern to catch ALL GitHub tokens (gh + any letter + underscore + anything)
  GENERIC_GITHUB_TOKEN: /^gh[a-z]_.+$/i   // Catch-all for any gh*_ pattern
};

const PROCESS_GITHUB_TOKEN_ENV_VARS = ['GITHUB_TOKEN', 'TEST_GITHUB_TOKEN', 'GITHUB_TEST_TOKEN'] as const;
export type ProcessGitHubTokenEnvVar = typeof PROCESS_GITHUB_TOKEN_ENV_VARS[number];

function hasGitHubTokenFormat(token: string): boolean {
  return typeof token === 'string' && Object.values(GITHUB_TOKEN_PATTERNS).some(pattern => pattern.test(token));
}

function readProcessGitHubToken() {
  for (const envVar of PROCESS_GITHUB_TOKEN_ENV_VARS) {
    const raw = process.env[envVar];
    if (raw) return { envVar, raw, valid: hasGitHubTokenFormat(raw) };
  }
  return null;
}

export function getActiveProcessGitHubTokenVar(): ProcessGitHubTokenEnvVar | null {
  const entry = readProcessGitHubToken();
  return entry?.valid ? entry.envVar : null;
}

// Multi-user HTTP reserves the process token for public reads.
export function processTokenServesUserOperations(): boolean {
  return !isMultiUserHttpProcess();
}

export function userOperationsProcessTokenVar(): ProcessGitHubTokenEnvVar | null {
  return processTokenServesUserOperations() ? getActiveProcessGitHubTokenVar() : null;
}

export type PublicReadGitHubCredentialSource = Pick<TokenManager, 'getPublicReadGitHubToken' | 'createSafeErrorMessage'>;
export type UserGitHubCredentialSource = Pick<TokenManager,
  'getUserGitHubToken' | 'validateTokenFormat' | 'validateTokenScopes' | 'validateTokenForPortfolioWrite' |
  'invalidateTokenValidation' | 'getTokenType' | 'getTokenPrefix' | 'getRequiredScopes' | 'createSafeErrorMessage'>;

/**
 * Secure GitHub token manager with validation and protection
 */
export class TokenManager {
  private static tokenLoggedOnce = false;

  /** Reset static flags for test isolation. */
  static resetStaticState(): void {
    TokenManager.tokenLoggedOnce = false;
  }

  private static getDefaultTokenDir(): string {
    return path.join(process.env.DOLLHOUSE_HOME_DIR || homedir(), '.dollhouse', '.auth');
  }

  // In-flight checks may publish only if no invalidation occurred while they waited.
  private validationGeneration = 0;
  private readonly pendingScopeChecks = new Map<string, Promise<TokenValidationResult>>();
  // SHA-256 digest of the last token validated for portfolio writes. Cleared on stored
  // token changes, limiter reset, or a definitive denial for the same token.
  private lastValidatedWriteDigest: string | null = null;
  // Rate limiter for token validation operations - prevents brute force attacks
  private tokenValidationLimiter: RateLimiter | null = null;

  private readonly tokenStoreResolver: () => ITokenStore;
  private readonly userIdResolver: () => string;

  constructor(tokenStore: ITokenStore, userIdResolver: () => string);
  constructor(tokenStoreResolver: () => ITokenStore, userIdResolver: () => string);
  constructor(fileOperations: IFileOperationsService, authDir?: string);
  constructor(
    tokenStoreOrFileOperationsOrResolver: ITokenStore | IFileOperationsService | (() => ITokenStore),
    userIdResolverOrAuthDir?: (() => string) | string,
  ) {
    if (typeof tokenStoreOrFileOperationsOrResolver === 'function') {
      this.tokenStoreResolver = tokenStoreOrFileOperationsOrResolver;
      this.userIdResolver = typeof userIdResolverOrAuthDir === 'function'
        ? userIdResolverOrAuthDir
        : () => {
          throw new Error('TokenManager requires a userId resolver when constructed with ITokenStore resolver');
        };
      return;
    }

    if (isTokenStore(tokenStoreOrFileOperationsOrResolver)) {
      this.tokenStoreResolver = () => tokenStoreOrFileOperationsOrResolver;
      this.userIdResolver = typeof userIdResolverOrAuthDir === 'function'
        ? userIdResolverOrAuthDir
        : () => {
          throw new Error('TokenManager requires a userId resolver when constructed with ITokenStore');
        };
      return;
    }

    const authDir = typeof userIdResolverOrAuthDir === 'string'
      ? userIdResolverOrAuthDir
      : TokenManager.getDefaultTokenDir();
    const tokenStore = new FileTokenStore(
      tokenStoreOrFileOperationsOrResolver,
      { getUserAuthDir: () => authDir },
    );
    this.tokenStoreResolver = () => tokenStore;
    this.userIdResolver = () => 'default-user';
  }

  /**
   * Get or create the token validation rate limiter
   * Prevents brute force token validation attacks
   */
  private getTokenValidationLimiter(): RateLimiter {
    this.tokenValidationLimiter ??= this.createTokenValidationLimiter();
    return this.tokenValidationLimiter;
  }

  /**
   * Create a rate limiter specifically for token validation
   * Conservative limits to prevent abuse while allowing legitimate usage
   */
  createTokenValidationLimiter(): RateLimiter {
    return new RateLimiter({
      maxRequests: 10,          // 10 validation attempts
      windowMs: 60 * 60 * 1000, // per hour
      minDelayMs: 5 * 1000      // 5 seconds minimum between attempts
    });
  }

  /**
   * Reset the token validation rate limiter
   * Useful for testing or manual intervention
   */
  resetTokenValidationLimiter(): void {
    this.invalidateTokenValidation();
    this.tokenValidationLimiter?.reset();
  }

  /**
   * Validate GitHub token format
   */
  validateTokenFormat(token: string): boolean {
    return hasGitHubTokenFormat(token);
  }

  /**
   * Get GitHub token from environment with validation
   *
   * Supports backward compatibility with old variable names:
   * - GITHUB_TOKEN (canonical)
   * - TEST_GITHUB_TOKEN (deprecated)
   * - GITHUB_TEST_TOKEN (deprecated)
   */
  private getGitHubToken(): string | null {
    const entry = readProcessGitHubToken();
    if (!entry) {
      logger.debug('No GitHub token found in environment');
      return null;
    }
    const { raw: token, envVar, valid } = entry;
    if (envVar === 'TEST_GITHUB_TOKEN') {
      logger.warn('DEPRECATED: TEST_GITHUB_TOKEN is deprecated. Use GITHUB_TOKEN with .env file or GITHUB_TEST_TOKEN for tests.');
    } else if (envVar === 'GITHUB_TEST_TOKEN') {
      logger.warn('DEPRECATED: GITHUB_TEST_TOKEN found but should be used by test code only. Production code should use GITHUB_TOKEN.');
    }
    if (!valid) {
      // codeql[js/clear-text-logging] — Only the first 4 chars (tokenPrefix) and length are logged, never the full token
      logger.warn('Invalid GitHub token format detected', {
        tokenPrefix: this.getTokenPrefix(token),
        length: token.length
      });
      return null;
    }

    // codeql[js/clear-text-logging] — Only token type name and first 4 chars (tokenPrefix) are logged, never the full token
    if (!TokenManager.tokenLoggedOnce) {
      logger.debug('Valid GitHub token found', {
        tokenType: this.getTokenType(token),
        tokenPrefix: this.getTokenPrefix(token)
      });
      TokenManager.tokenLoggedOnce = true;
    }

    return token;
  }

  /**
   * Redact token for safe logging
   */
  redactToken(token: string): string {
    if (!token || token.length < 8) {
      return '[REDACTED]';
    }

    return token.substring(0, 4) + '...' + token.substring(token.length - 4);
  }

  /**
   * Get token type from format
   */
  getTokenType(token: string): string {
    // Check fine-grained PAT first since it's more specific
    if (GITHUB_TOKEN_PATTERNS.FINE_GRAINED_PAT.test(token)) {
      return 'Fine-grained Personal Access Token';
    }
    if (GITHUB_TOKEN_PATTERNS.PERSONAL_ACCESS_TOKEN.test(token)) {
      return 'Personal Access Token';
    }
    if (GITHUB_TOKEN_PATTERNS.INSTALLATION_TOKEN.test(token)) {
      return 'Installation Token';
    }
    if (GITHUB_TOKEN_PATTERNS.USER_ACCESS_TOKEN.test(token)) {
      return 'User Access Token';
    }
    if (GITHUB_TOKEN_PATTERNS.REFRESH_TOKEN.test(token)) {
      return 'Refresh Token';
    }
    if (GITHUB_TOKEN_PATTERNS.OAUTH_ACCESS_TOKEN.test(token)) {
      return 'OAuth Access Token';
    }
    // Check generic pattern last
    if (GITHUB_TOKEN_PATTERNS.GENERIC_GITHUB_TOKEN.test(token)) {
      return 'GitHub Token';
    }
    return 'Unknown';
  }

  /**
   * Get safe token prefix for logging
   */
  getTokenPrefix(token: string): string {
    if (!token || token.length < 4) {
      return '[INVALID]';
    }
    return token.substring(0, 4) + '...';
  }

  /**
   * Validate token scopes via GitHub API
   */
  async validateTokenScopes(
    token: string,
    requiredScopes: TokenScopes
  ): Promise<TokenValidationResult> {
    // Validate token format before consuming rate limit
    if (!this.validateTokenFormat(token)) {
      return {
        isValid: false,
        failure: 'refused',
        error: 'Invalid token format'
      };
    }

    // Optional scopes do not affect validation. Only overlapping equivalent checks
    // share the limiter slot, and invalidation separates new callers from old work.
    const generation = this.validationGeneration;
    const required = [...requiredScopes.required];
    const scopes = [...new Set(required)].sort((a, b) => a.localeCompare(b));
    const key = JSON.stringify([this.writeDigest(token), scopes, generation]);
    const pending = this.pendingScopeChecks.get(key);
    if (pending) return pending;

    const check = this.checkTokenScopes(token, required, generation);
    this.pendingScopeChecks.set(key, check);
    try {
      return await check;
    } finally {
      this.pendingScopeChecks.delete(key);
    }
  }

  private async checkTokenScopes(
    token: string,
    required: string[],
    generation: number
  ): Promise<TokenValidationResult> {
    // Check rate limit before making API call
    const rateLimiter = this.getTokenValidationLimiter();
    const rateLimitStatus = rateLimiter.checkLimit();

    if (!rateLimitStatus.allowed) {
      logger.warn('Token validation rate limit exceeded', {
        tokenPrefix: this.getTokenPrefix(token),
        retryAfterMs: rateLimitStatus.retryAfterMs,
        remainingTokens: rateLimitStatus.remainingTokens
      });

      throw new SecurityError(
        `Token validation rate limit exceeded. Please retry in ${Math.ceil((rateLimitStatus.retryAfterMs || 0) / 1000)} seconds.`,
        'RATE_LIMIT_EXCEEDED'
      );
    }

    try {
      // Consume rate limit token for this validation attempt
      rateLimiter.consumeToken();
      // Make a test API call to check token validity and scopes
      const signal = AbortSignal.timeout(10_000);
      const response = await fetch('https://api.github.com/user', {
        signal,
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'DollhouseMCP/1.0'
        }
      });

      const rateLimitRemaining = Number.parseInt(response.headers.get('x-ratelimit-remaining') || '0');
      const rateLimitReset = Number.parseInt(response.headers.get('x-ratelimit-reset') || '0');

      if (!response.ok) {
        const failure = await validationFailure(response, signal);
        if (failure === 'refused') this.invalidateTokenValidation(token);
        const error = `GitHub API error: ${response.status} ${response.statusText}`;
        logger.warn('Token validation failed', {
          status: response.status,
          tokenPrefix: this.getTokenPrefix(token)
        });
        
        return {
          isValid: false,
          failure,
          error
        };
      }

      // Extract scopes from response headers
      const scopesHeader = response.headers.get('x-oauth-scopes') || '';
      const tokenScopes = scopesHeader.split(',').map(s => s.trim()).filter(Boolean);

      // Check if required scopes are present
      const canWrite = tokenScopes.includes('repo') || tokenScopes.includes('public_repo');
      if (!canWrite) this.invalidateTokenValidation(token);
      const missingScopes = required.filter(scope =>
        !tokenScopes.includes(scope) && !(scope === 'public_repo' && tokenScopes.includes('repo'))
      );

      if (missingScopes.length > 0) {
        logger.warn('Token missing required scopes', {
          tokenPrefix: this.getTokenPrefix(token),
          missingScopes: missingScopes,
          currentScopes: tokenScopes
        });

        return {
          isValid: false,
          failure: 'refused',
          scopes: tokenScopes,
          error: `Missing required scopes: ${missingScopes.join(', ')}`
        };
      }

      if (canWrite && generation === this.validationGeneration) {
        this.lastValidatedWriteDigest = this.writeDigest(token);
      }
      logger.info('Token validation successful', {
        tokenType: this.getTokenType(token),
        tokenPrefix: this.getTokenPrefix(token),
        scopes: tokenScopes,
        rateLimitRemaining: rateLimitRemaining
      });

      return {
        isValid: true,
        scopes: tokenScopes,
        rateLimit: {
          remaining: rateLimitRemaining,
          resetTime: new Date(rateLimitReset * 1000)
        }
      };

    } catch (error) {
      // Handle SecurityError (including rate limit errors) separately
      if (error instanceof SecurityError && error.code === 'RATE_LIMIT_EXCEEDED') {
        const currentStatus = rateLimiter.checkLimit();
        return {
          isValid: false,
          failure: 'rate_limited',
          rateLimitExceeded: true,
          retryAfterMs: currentStatus.retryAfterMs,
          error: error.message
        };
      }

      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Token validation error', {
        error: errorMessage,
        tokenPrefix: this.getTokenPrefix(token)
      });

      return {
        isValid: false,
        failure: 'unavailable',
        error: `Validation error: ${errorMessage}`
      };
    }
  }

  /**
   * Create safe error message without token exposure
   */
  createSafeErrorMessage(error: string, token?: string): string {
    // Remove any potential token data from error messages
    // Using word boundaries to avoid over-matching
    let safeMessage = error
      .replaceAll(/\bghp_\S+/g, '[REDACTED_PAT]')
      .replaceAll(/\bgithub_pat_\S+/g, '[REDACTED_FINE_PAT]')
      .replaceAll(/\bghs_\S+/g, '[REDACTED_INSTALL]')
      .replaceAll(/\bghu_\S+/g, '[REDACTED_USER]')
      .replaceAll(/\bghr_\S+/g, '[REDACTED_REFRESH]')
      .replaceAll(/\bgho_\S+/g, '[REDACTED_OAUTH]')
      .replaceAll(/\bgh[a-z]_\S+/gi, '[REDACTED_TOKEN]');  // Catch any other gh*_ pattern

    if (token) {
      const tokenPrefix = this.getTokenPrefix(token);
      safeMessage += ` (Token: ${tokenPrefix})`;
    }

    return safeMessage;
  }

  /**
   * Get minimum required scopes for different operations
   *
   * NOTE: The 'marketplace' scope identifier is kept for backward compatibility
   * with existing token validations. This is an internal scope name and does not
   * affect user-facing functionality. (PR #280)
   */
  getRequiredScopes(operation: 'read' | 'write' | 'marketplace' | 'collection' | 'gist'): TokenScopes {
    switch (operation) {
      case 'read':
      case 'write':
      case 'marketplace': // Internal scope name kept for compatibility (PR #280)
      case 'collection': // New preferred name
        return {
          required: ['public_repo'],  // OAuth tokens use 'public_repo' not 'repo'
          optional: ['user:email']
        };
      
      case 'gist':
        return {
          required: ['gist'],
          optional: ['user:email']
        };
      
      default:
        return {
          required: ['public_repo']  // OAuth tokens use 'public_repo' not 'repo'
        };
    }
  }

  private writeDigest(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  invalidateTokenValidation(token?: string): void {
    this.validationGeneration++;
    if (token === undefined || this.lastValidatedWriteDigest === this.writeDigest(token)) {
      this.lastValidatedWriteDigest = null;
    }
  }

  async validateTokenForPortfolioWrite(token: string): Promise<TokenValidationResult> {
    if (this.lastValidatedWriteDigest === this.writeDigest(token)) return { isValid: true };
    return this.validateTokenScopes(token, { required: ['public_repo'] });
  }

  async storeGitHubToken(token: string): Promise<void> {
    this.invalidateTokenValidation();
    try {
      // Validate token format first
      if (!this.validateTokenFormat(token)) {
        throw new SecurityError('Invalid token format');
      }

      // Normalize and validate token
      const validation = UnicodeValidator.normalize(token);
      if (!validation.isValid) {
        throw new SecurityError('Token contains invalid characters');
      }

      await this.resolveTokenStore().storeToken(this.resolveUserId(), validation.normalizedContent);

      // Log security event
      SecurityMonitor.logSecurityEvent({
        type: 'TOKEN_VALIDATION_SUCCESS',
        severity: 'LOW',
        source: 'TokenManager.storeGitHubToken',
        details: 'GitHub token stored securely',
        metadata: {
          tokenType: this.getTokenType(token),
          tokenPrefix: this.getTokenPrefix(token)
        }
      });

      logger.info('GitHub token stored securely');
    } catch (error) {
      SecurityMonitor.logSecurityEvent({
        type: 'TOKEN_VALIDATION_FAILURE',
        severity: 'MEDIUM',
        source: 'TokenManager.storeGitHubToken',
        details: `Failed to store GitHub token: ${error instanceof Error ? error.message : 'Unknown error'}`
      });
      
      throw new SecurityError(`Failed to store token: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * Retrieve GitHub token from secure storage
   */
  async retrieveGitHubToken(): Promise<string | null> {
    try {
      const decrypted = await this.resolveTokenStore().retrieveToken(this.resolveUserId());
      if (!decrypted) return null;

      // Validate decrypted token
      if (!this.validateTokenFormat(decrypted)) {
        SecurityMonitor.logSecurityEvent({
          type: 'TOKEN_VALIDATION_FAILURE',
          severity: 'HIGH',
          source: 'TokenManager.retrieveGitHubToken',
          details: 'Decrypted token has invalid format'
        });
        return null;
      }

      SecurityMonitor.logSecurityEvent({
        type: 'TOKEN_VALIDATION_SUCCESS',
        severity: 'LOW',
        source: 'TokenManager.retrieveGitHubToken',
        details: 'GitHub token retrieved from secure storage',
        metadata: {
          tokenType: this.getTokenType(decrypted),
          tokenPrefix: this.getTokenPrefix(decrypted)
        }
      });

      return decrypted;
    } catch (error) {
      SecurityMonitor.logSecurityEvent({
        type: 'TOKEN_VALIDATION_FAILURE',
        severity: 'MEDIUM',
        source: 'TokenManager.retrieveGitHubToken',
        details: `Failed to retrieve GitHub token: ${error instanceof Error ? error.message : 'Unknown error'}`
      });
      
      logger.debug('Failed to retrieve stored token', { error });
      return null;
    }
  }

  /**
   * Remove stored GitHub token
   */
  async removeStoredToken(): Promise<void> {
    this.invalidateTokenValidation();
    try {
      await this.resolveTokenStore().deleteToken(this.resolveUserId());

      SecurityMonitor.logSecurityEvent({
        type: 'TOKEN_CACHE_CLEARED',
        severity: 'LOW',
        source: 'TokenManager.removeStoredToken',
        details: 'GitHub token removed from secure storage'
      });

      logger.info('Stored GitHub token removed');
    } catch (error) {
      SecurityMonitor.logSecurityEvent({
        type: 'TOKEN_CACHE_CLEARED',
        severity: 'LOW',
        source: 'TokenManager.removeStoredToken',
        details: `Failed to remove stored token: ${error instanceof Error ? error.message : 'Unknown error'}`
      });

      logger.warn('Failed to remove stored token', { error });
    }
  }

  // Multi-user HTTP uses only the stored user token. Other modes try the environment first.
  // Queued requests rely on this returning null for unavailable credentials without throwing.
  async getUserGitHubToken(): Promise<string | null> {
    const processToken = processTokenServesUserOperations() ? this.getGitHubToken() : null;
    return processToken ?? this.retrieveGitHubToken();
  }

  // Try the environment first. Only modes outside multi-user HTTP fall back to stored credentials.
  async getPublicReadGitHubToken(): Promise<string | null> {
    const token = this.getGitHubToken();
    return token ?? (processTokenServesUserOperations() ? this.retrieveGitHubToken() : null);
  }

  private resolveUserId(): string {
    return this.userIdResolver();
  }

  private resolveTokenStore(): ITokenStore {
    return this.tokenStoreResolver();
  }

  /**
   * Kept on the facade for legacy tests and compatibility with older
   * TokenManager internals. FileTokenStore owns actual passphrase use.
   */
  private getMachinePassphrase(): string {
    const hostname = crypto.createHash('sha256').update(homedir()).digest('hex').substring(0, 16);
    const username = crypto.createHash('sha256').update(process.env.USER || 'default').digest('hex').substring(0, 16);
    const appId = 'DollhouseMCP-TokenStore-v1';

    return `${appId}-${hostname}-${username}`;
  }
}

function isTokenStore(value: ITokenStore | IFileOperationsService): value is ITokenStore {
  const candidate = value as Partial<ITokenStore>;
  return typeof candidate.storeToken === 'function'
    && typeof candidate.retrieveToken === 'function'
    && typeof candidate.deleteToken === 'function';
}
