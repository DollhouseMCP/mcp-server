import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { TokenManager } from '../../src/security/tokenManager.js';
import { TEST_CREDENTIALS } from '../fixtures/testCredentials.js';
import { createMockFileOperationsService } from '../helpers/di-mocks.js';

describe('TokenManager - GitHub Token Security', () => {
  const originalEnv = { ...process.env };
  let tokenManager: TokenManager;
  let mockFileOps: ReturnType<typeof createMockFileOperationsService>;

  beforeEach(() => {
    // Clear all possible token environment variables
    delete process.env.GITHUB_TOKEN;
    delete process.env.TEST_GITHUB_TOKEN;
    delete process.env.GITHUB_TEST_TOKEN;
    // Create mock file operations and token manager instance
    mockFileOps = createMockFileOperationsService();
    tokenManager = new TokenManager(mockFileOps as any);
    // Reset rate limiter before each test to prevent interference
    tokenManager.resetTokenValidationLimiter();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('validateTokenFormat', () => {
    test('should validate GitHub Personal Access Tokens', () => {
      expect(tokenManager.validateTokenFormat(TEST_CREDENTIALS.MOCK_GITHUB_PAT)).toBe(true);
    });

    test('should validate GitHub Installation Tokens', () => {
      expect(tokenManager.validateTokenFormat('ghs_1234567890123456789012345678901234567890')).toBe(true);
    });

    test('should validate GitHub User Access Tokens', () => {
      expect(tokenManager.validateTokenFormat('ghu_1234567890123456789012345678901234567890')).toBe(true);
    });

    test('should validate GitHub Refresh Tokens', () => {
      expect(tokenManager.validateTokenFormat('ghr_1234567890123456789012345678901234567890')).toBe(true);
    });

    test('should reject invalid token formats', () => {
      // These should be rejected as they don't match GitHub patterns
      expect(tokenManager.validateTokenFormat('invalid_token')).toBe(false);
      expect(tokenManager.validateTokenFormat('')).toBe(false);
      expect(tokenManager.validateTokenFormat('abc_1234567890123456789012345678901234567890')).toBe(false);
      expect(tokenManager.validateTokenFormat('gh_missing_letter')).toBe(false);
      expect(tokenManager.validateTokenFormat('ghp')).toBe(false);  // Missing underscore and content
      expect(tokenManager.validateTokenFormat('ghp_')).toBe(false); // Missing content after underscore

      // These should now pass with our flexible validation
      expect(tokenManager.validateTokenFormat('ghp_test')).toBe(true);  // Any content after ghp_ is valid
      expect(tokenManager.validateTokenFormat('gho_test123')).toBe(true); // Short OAuth token
      expect(tokenManager.validateTokenFormat('ghx_test_token')).toBe(true); // Future token types
      expect(tokenManager.validateTokenFormat('github_pat_test')).toBe(true); // Fine-grained PAT
    });

    test('should reject null or undefined tokens', () => {
      expect(tokenManager.validateTokenFormat(null as any)).toBe(false);
      expect(tokenManager.validateTokenFormat(undefined as any)).toBe(false);
    });
  });

  describe('redactToken', () => {
    test('should safely redact tokens for logging', () => {
      const token = TEST_CREDENTIALS.MOCK_GITHUB_PAT;
      const redacted = tokenManager.redactToken(token);
      expect(redacted).toBe('ghp_...TEST');
      expect(redacted).not.toContain('FAKE1234567890TESTTOKEN');
    });

    test('should handle short tokens', () => {
      expect(tokenManager.redactToken('short')).toBe('[REDACTED]');
      expect(tokenManager.redactToken('')).toBe('[REDACTED]');
    });

    test('should handle null/undefined tokens', () => {
      expect(tokenManager.redactToken(null as any)).toBe('[REDACTED]');
      expect(tokenManager.redactToken(undefined as any)).toBe('[REDACTED]');
    });
  });

  describe('getGitHubToken', () => {
    test('should return null when no token is set', () => {
      expect(tokenManager['getGitHubToken']()).toBeNull();
    });

    test('should return valid token when format is correct', () => {
      process.env.GITHUB_TOKEN = TEST_CREDENTIALS.MOCK_GITHUB_PAT;
      expect(tokenManager['getGitHubToken']()).toBe(TEST_CREDENTIALS.MOCK_GITHUB_PAT);
    });

    test('should return null for invalid token format', () => {
      process.env.GITHUB_TOKEN = 'invalid_token';
      expect(tokenManager['getGitHubToken']()).toBeNull();
    });

    test('should handle empty token', () => {
      process.env.GITHUB_TOKEN = '';
      expect(tokenManager['getGitHubToken']()).toBeNull();
    });
  });

  describe('getTokenType', () => {
    test('should identify Personal Access Token', () => {
      expect(tokenManager.getTokenType(TEST_CREDENTIALS.MOCK_GITHUB_PAT)).toBe('Personal Access Token');
    });

    test('should identify Installation Token', () => {
      expect(tokenManager.getTokenType('ghs_1234567890123456789012345678901234567890')).toBe('Installation Token');
    });

    test('should identify User Access Token', () => {
      expect(tokenManager.getTokenType('ghu_1234567890123456789012345678901234567890')).toBe('User Access Token');
    });

    test('should identify Refresh Token', () => {
      expect(tokenManager.getTokenType('ghr_1234567890123456789012345678901234567890')).toBe('Refresh Token');
    });

    test('should return Unknown for invalid tokens', () => {
      expect(tokenManager.getTokenType('invalid_token')).toBe('Unknown');
    });
  });

  describe('getTokenPrefix', () => {
    test('should return safe prefix for valid tokens', () => {
      expect(tokenManager.getTokenPrefix(TEST_CREDENTIALS.MOCK_GITHUB_PAT)).toBe('ghp_...');
    });

    test('should handle short tokens', () => {
      expect(tokenManager.getTokenPrefix('abc')).toBe('[INVALID]');
      expect(tokenManager.getTokenPrefix('')).toBe('[INVALID]');
    });
  });

  describe('createSafeErrorMessage', () => {
    test('should remove tokens from error messages', () => {
      const errorWithToken = 'API failed with token ghp_1234567890123456789012345678901234567890';
      const safeMessage = tokenManager.createSafeErrorMessage(errorWithToken);
      expect(safeMessage).toContain('[REDACTED_PAT]');
      expect(safeMessage).not.toContain(TEST_CREDENTIALS.MOCK_GITHUB_PAT);
    });

    test('should remove Installation tokens', () => {
      const errorWithToken = 'Error: ghs_1234567890123456789012345678901234567890 is invalid';
      const safeMessage = tokenManager.createSafeErrorMessage(errorWithToken);
      expect(safeMessage).toContain('[REDACTED_INSTALL]');
      expect(safeMessage).not.toContain('ghs_1234567890123456789012345678901234567890');
    });

    test('should remove User tokens', () => {
      const errorWithToken = 'Failed with ghu_1234567890123456789012345678901234567890';
      const safeMessage = tokenManager.createSafeErrorMessage(errorWithToken);
      expect(safeMessage).toContain('[REDACTED_USER]');
    });

    test('should remove Refresh tokens', () => {
      const errorWithToken = 'Token ghr_1234567890123456789012345678901234567890 expired';
      const safeMessage = tokenManager.createSafeErrorMessage(errorWithToken);
      expect(safeMessage).toContain('[REDACTED_REFRESH]');
    });

    test('should append token prefix when provided', () => {
      const error = 'Some error occurred';
      const token = TEST_CREDENTIALS.MOCK_GITHUB_PAT;
      const safeMessage = tokenManager.createSafeErrorMessage(error, token);
      expect(safeMessage).toContain('(Token: ghp_...)');
    });
  });

  describe('getRequiredScopes', () => {
    test('should return read scopes', () => {
      const scopes = tokenManager.getRequiredScopes('read');
      expect(scopes.required).toContain('public_repo');
      expect(scopes.optional).toContain('user:email');
    });

    test('should return write scopes', () => {
      const scopes = tokenManager.getRequiredScopes('write');
      expect(scopes.required).toContain('public_repo');
    });

    test('should return collection scopes', () => {
      const scopes = tokenManager.getRequiredScopes('collection');
      expect(scopes.required).toContain('public_repo');
    });

    test('should return gist scopes', () => {
      const scopes = tokenManager.getRequiredScopes('gist');
      expect(scopes.required).toContain('gist');
    });

    test('should return default scopes for unknown operation', () => {
      const scopes = tokenManager.getRequiredScopes('unknown' as any);
      expect(scopes.required).toContain('public_repo');
    });
  });

  describe('scope validation', () => {
    test('returns null with no credential', async () => {
      delete process.env.GITHUB_TOKEN;
      delete process.env.TEST_GITHUB_TOKEN;
      delete process.env.GITHUB_TEST_TOKEN;
      expect(await tokenManager.getUserGitHubToken()).toBeNull();
    });

    test('should validate token with GitHub API when token is available', async () => {
      // Set a valid token format
      process.env.GITHUB_TOKEN = TEST_CREDENTIALS.MOCK_GITHUB_PAT;

      // Mock fetch to simulate GitHub API response
      const mockGet = jest.fn((header: string) => {
        switch (header) {
          case 'x-oauth-scopes': return 'public_repo,user:email';
          case 'x-ratelimit-remaining': return '100';
          case 'x-ratelimit-reset': return '1640995200';
          default: return null;
        }
      });

      const mockFetch = jest.fn((_url: string, _options?: any) => Promise.resolve({
        ok: true,
        headers: {
          get: mockGet
        }
      } as unknown as Response));

      global.fetch = mockFetch as any;

      const result = await tokenManager.validateTokenScopes(process.env.GITHUB_TOKEN!, tokenManager.getRequiredScopes('read'));
      expect(result.isValid).toBe(true);
      expect(result.scopes).toContain('public_repo');
      expect(mockFetch).toHaveBeenCalledWith('https://api.github.com/user', expect.any(Object));
    });

    test('should handle GitHub API errors gracefully', async () => {
      process.env.GITHUB_TOKEN = TEST_CREDENTIALS.MOCK_GITHUB_PAT;

      // Mock fetch to simulate GitHub API error
      const mockFetch = jest.fn(() => Promise.resolve({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: {
          get: jest.fn().mockReturnValue(null)
        }
      } as unknown as Response));

      global.fetch = mockFetch as any;

      const result = await tokenManager.validateTokenScopes(process.env.GITHUB_TOKEN!, tokenManager.getRequiredScopes('read'));
      expect(result.isValid).toBe(false);
      expect(result.error).toContain('GitHub API error: 401 Unauthorized');
    });

    test('should detect missing required scopes', async () => {
      process.env.GITHUB_TOKEN = TEST_CREDENTIALS.MOCK_GITHUB_PAT;

      // Mock fetch to return token with insufficient scopes
      const mockGet = jest.fn((header: string) => {
          switch (header) {
            case 'x-oauth-scopes': return 'user:email'; // missing 'gist'
            case 'x-ratelimit-remaining': return '100';
            case 'x-ratelimit-reset': return '1640995200';
            default: return null;
          }
        });

      const mockFetch = jest.fn(() => Promise.resolve({
        ok: true,
        headers: {
          get: mockGet
        }
      } as unknown as Response));

      global.fetch = mockFetch as any;

      const result = await tokenManager.validateTokenScopes(process.env.GITHUB_TOKEN!, tokenManager.getRequiredScopes('gist'));
      expect(result.isValid).toBe(false);
      expect(result.error).toContain('Missing required scopes: gist');
      expect(result.scopes).toEqual(['user:email']);
    });

    test('should handle network errors', async () => {
      process.env.GITHUB_TOKEN = TEST_CREDENTIALS.MOCK_GITHUB_PAT;

      // Mock fetch to simulate network error
      const mockFetch = jest.fn(() => Promise.reject(new Error('Network error')));
      global.fetch = mockFetch as any;

      const result = await tokenManager.validateTokenScopes(process.env.GITHUB_TOKEN!, tokenManager.getRequiredScopes('read'));
      expect(result.isValid).toBe(false);
      expect(result.error).toContain('Validation error: Network error');
    });
  });

  describe('validateTokenScopes', () => {
    test('should validate token with sufficient scopes', async () => {
      const token = TEST_CREDENTIALS.MOCK_GITHUB_PAT;
      const requiredScopes = { required: ['public_repo'], optional: ['user:email'] };

      const mockGet = jest.fn((header: string) => {
          switch (header) {
            case 'x-oauth-scopes': return 'public_repo,user:email,gist';
            case 'x-ratelimit-remaining': return '95';
            case 'x-ratelimit-reset': return '1640995200';
            default: return null;
          }
        });

      const mockFetch = jest.fn(() => Promise.resolve({
        ok: true,
        headers: {
          get: mockGet
        }
      } as unknown as Response));

      global.fetch = mockFetch as any;

      const result = await tokenManager.validateTokenScopes(token, requiredScopes);
      expect(result.isValid).toBe(true);
      expect(result.scopes).toEqual(['public_repo', 'user:email', 'gist']);
      expect(result.rateLimit?.remaining).toBe(95);
    });

    test('should handle empty scopes header', async () => {
      const token = TEST_CREDENTIALS.MOCK_GITHUB_PAT;
      const requiredScopes = { required: ['public_repo'] };

      const mockGet = jest.fn((header: string) => {
          switch (header) {
            case 'x-oauth-scopes': return '';
            case 'x-ratelimit-remaining': return '100';
            case 'x-ratelimit-reset': return '1640995200';
            default: return null;
          }
        });

      const mockFetch = jest.fn(() => Promise.resolve({
        ok: true,
        headers: {
          get: mockGet
        }
      } as unknown as Response));

      global.fetch = mockFetch as any;

      const result = await tokenManager.validateTokenScopes(token, requiredScopes);
      expect(result.isValid).toBe(false);
      expect(result.error).toContain('Missing required scopes: public_repo');
    });
  });

  describe('Security Integration Tests', () => {
    test('should prevent token exposure in logs across all methods', () => {
      const sensitiveToken = TEST_CREDENTIALS.MOCK_GITHUB_PAT;

      // Test redaction
      const redacted = tokenManager.redactToken(sensitiveToken);
      expect(redacted).not.toContain('FAKE1234567890TESTTOKEN');

      // Test safe error messages
      const errorWithToken = `Authentication failed for token ${sensitiveToken}`;
      const safeError = tokenManager.createSafeErrorMessage(errorWithToken);
      expect(safeError).not.toContain(sensitiveToken);
      expect(safeError).toContain('[REDACTED_PAT]');

      // Test prefix logging
      const prefix = tokenManager.getTokenPrefix(sensitiveToken);
      expect(prefix).toBe('ghp_...');
      expect(prefix).not.toContain('FAKE1234567890TESTTOKEN');
    });

    test('should handle multiple tokens in error messages', () => {
      const error = 'Failed with ghp_1111111111111111111111111111111111111111 and ghs_2222222222222222222222222222222222222222';
      const safeMessage = tokenManager.createSafeErrorMessage(error);

      expect(safeMessage).toContain('[REDACTED_PAT]');
      expect(safeMessage).toContain('[REDACTED_INSTALL]');
      expect(safeMessage).not.toContain('1111111111111111111111111111111111111111');
      expect(safeMessage).not.toContain('2222222222222222222222222222222222222222');
    });

    test('should validate all supported token formats', () => {
      const validTokens = [
        TEST_CREDENTIALS.MOCK_GITHUB_PAT, // PAT
        'ghs_1234567890123456789012345678901234567890', // Installation
        'ghu_1234567890123456789012345678901234567890', // User Access
        'ghr_1234567890123456789012345678901234567890'  // Refresh
      ];

      validTokens.forEach(token => {
        expect(tokenManager.validateTokenFormat(token)).toBe(true);
        expect(tokenManager.getTokenType(token)).not.toBe('Unknown');
        expect(tokenManager.redactToken(token)).toContain('...');
      });
    });
  });
});
