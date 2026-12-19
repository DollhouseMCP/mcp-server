/**
 * PortfolioRepoManager Test Suite
 * 
 * Following TDD approach - RED phase
 * These tests should fail initially until implementation is complete
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { PortfolioRepoManager } from '../../../src/portfolio/PortfolioRepoManager.js';
import { IElement } from '../../../src/types/elements/IElement.js';
import { logger } from '../../../src/utils/logger.js';

// Create mock TokenManager instance
const mockTokenManagerInstance = {
  getUserGitHubToken: jest.fn(() => Promise.resolve('test-token')),
  invalidateTokenValidation: jest.fn(),
  validateTokenForPortfolioWrite: jest.fn(() => Promise.resolve({
    isValid: true,
    scopes: ['public_repo']
  })),
  validateTokenFormat: jest.fn().mockReturnValue(true),
  getTokenType: jest.fn().mockReturnValue('Personal Access Token'),
  getTokenPrefix: jest.fn().mockReturnValue('ghp_...'),
  redactToken: jest.fn().mockReturnValue('[REDACTED]'),
  createSafeErrorMessage: jest.fn((msg: string) => msg),
  getRequiredScopes: jest.fn().mockReturnValue({ required: ['public_repo'] }),

};

// Mock modules
jest.mock('../../../src/security/tokenManager.js', () => ({
  TokenManager: jest.fn().mockImplementation(() => mockTokenManagerInstance),
}));
jest.mock('../../../src/security/validators/unicodeValidator.js');
jest.mock('../../../src/security/securityMonitor.js');

// Mock fetch globally
global.fetch = jest.fn() as jest.MockedFunction<typeof fetch>;

describe('PortfolioRepoManager', () => {
  let manager: PortfolioRepoManager;
  let mockFetch: jest.MockedFunction<typeof fetch>;
  const originalGithubRepo = process.env.GITHUB_REPOSITORY;

  beforeEach(async () => {
    jest.clearAllMocks();
    // Clear GitHub repo env var for clean test state
    delete process.env.GITHUB_REPOSITORY;

    // Reset TokenManager mock
    mockTokenManagerInstance.getUserGitHubToken.mockResolvedValue('test-token');
    mockTokenManagerInstance.validateTokenForPortfolioWrite.mockResolvedValue({
      isValid: true,
      scopes: ['public_repo']
    });

    // Mock UnicodeValidator
    const { UnicodeValidator } = await import('../../../src/security/validators/unicodeValidator.js');
    (UnicodeValidator as any).normalize = jest.fn((input: string) => ({
      normalizedContent: input,
      warnings: []
    }));

    // Mock SecurityMonitor
    const { SecurityMonitor } = await import('../../../src/security/securityMonitor.js');
    (SecurityMonitor.logSecurityEvent as jest.Mock) = jest.fn();

    // Setup fetch mock
    mockFetch = global.fetch as jest.MockedFunction<typeof fetch>;

    // Create manager with TokenManager instance (TokenManager is now required first param)
    manager = new PortfolioRepoManager(mockTokenManagerInstance as any);
  });

  afterEach(() => {
    // Restore original env var after each test
    if (originalGithubRepo !== undefined) {
      process.env.GITHUB_REPOSITORY = originalGithubRepo;
    } else {
      delete process.env.GITHUB_REPOSITORY;
    }
  });

  describe('repository name configuration', () => {
    it('should use provided repository name parameter', () => {
      const customManager = new PortfolioRepoManager(mockTokenManagerInstance as any, 'custom-portfolio');
      expect(customManager.getRepositoryName()).toBe('custom-portfolio');
    });

    it('should fall back to GITHUB_REPOSITORY when no parameter provided', () => {
      process.env.GITHUB_REPOSITORY = 'env-portfolio';
      const envManager = new PortfolioRepoManager(mockTokenManagerInstance as any);
      expect(envManager.getRepositoryName()).toBe('env-portfolio');
    });

    it('should fall back to default when no parameter and no env var', () => {
      delete process.env.GITHUB_REPOSITORY;
      const defaultManager = new PortfolioRepoManager(mockTokenManagerInstance as any);
      expect(defaultManager.getRepositoryName()).toBe('dollhouse-portfolio');
    });

    it('should prioritize constructor parameter over env var', () => {
      process.env.GITHUB_REPOSITORY = 'env-portfolio';
      const paramManager = new PortfolioRepoManager(mockTokenManagerInstance as any, 'param-portfolio');
      expect(paramManager.getRepositoryName()).toBe('param-portfolio');
    });

    it('should use configured repository name in API calls', async () => {
      const customManager = new PortfolioRepoManager(mockTokenManagerInstance as any, 'my-custom-repo');
      const username = 'testuser';
      
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          name: 'my-custom-repo',
          owner: { login: username }
        })
      } as Response);

      await customManager.checkPortfolioExists(username);

      expect(mockFetch).toHaveBeenCalledWith(
        `https://api.github.com/repos/${username}/my-custom-repo`,
        expect.any(Object)
      );
    });
  });

  describe('generateFileName', () => {
    it.each([
      ['My Skill 42', 'my-skill-42'],
      ['--Leading', 'leading'],
      ['Trailing___', 'trailing'],
      ['--Many...___   Words!!', 'many-words'],
      ['---', 'unnamed'],
      ['', 'unnamed'],
      ['A'.repeat(254) + '---B'.repeat(1000), 'a'.repeat(254)],
    ])('normalizes filename case %#', (input, expected) => {
      expect(PortfolioRepoManager.generateFileName(input)).toBe(expected);
    });
  });

  describe('checkPortfolioExists', () => {
    it('should check if portfolio repository exists for a user', async () => {
      // Arrange
      const username = 'testuser';
      const repoName = 'dollhouse-portfolio';
      
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          name: repoName,
          owner: { login: username }
        })
      } as Response);

      // Act
      const exists = await manager.checkPortfolioExists(username);

      // Assert
      expect(exists).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        `https://api.github.com/repos/${username}/${repoName}`,
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            'Authorization': 'Bearer test-token'
          })
        })
      );
    });

    it('should return false when portfolio does not exist', async () => {
      // Arrange
      const username = 'testuser';
      
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ message: 'Not Found' })
      } as Response);

      // Act
      const exists = await manager.checkPortfolioExists(username);

      // Assert
      expect(exists).toBe(false);
    });
  });

  describe('createPortfolio', () => {
    it('should create portfolio repository only with user consent', async () => {
      // Arrange
      const username = 'testuser';
      const consent = true;
      const repoUrl = 'https://github.com/testuser/dollhouse-portfolio';
      
      // First call: check if repo exists (404)
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ message: 'Not Found' })
      } as Response);
      
      // Second call: create repository
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          html_url: repoUrl,
          name: 'dollhouse-portfolio'
        })
      } as Response);
      
      // Mock calls for generatePortfolioStructure (README + 6 directories)
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404 } as Response);
      for (let i = 0; i < 7; i++) {
        mockFetch.mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({ commit: { sha: 'abc123' } })
        } as Response);
      }

      // Act
      const url = await manager.createPortfolio(username, consent);

      // Assert
      expect(url).toBe(repoUrl);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.github.com/user/repos',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            name: 'dollhouse-portfolio', description: 'My DollhouseMCP element portfolio', private: false, auto_init: true,
          })
        })
      );
    });

    it('creates and seeds the requested private repository with its description', async () => {
      const repoPath = 'https://api.github.com/repos/testuser/private-notes';
      const url = 'https://github.com/testuser/private-notes';
      mockFetch
        .mockResolvedValue({ ok: true, status: 201, json: async () => ({}) } as Response)
        .mockResolvedValueOnce({ ok: false, status: 404 } as Response)
        .mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ html_url: url, private: true }) } as Response)
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ sha: 'initial-readme' }) } as Response);

      await expect(manager.ensurePortfolio('testuser', true, {
        repositoryName: 'private-notes', private: true, description: 'My private portfolio',
      })).resolves.toEqual({ url, created: true });

      const calls = mockFetch.mock.calls;
      expect(calls[0]?.[0]).toBe(repoPath);
      expect(calls[1]).toEqual(['https://api.github.com/user/repos', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          name: 'private-notes', description: 'My private portfolio', private: true, auto_init: true,
        }),
      })]);
      expect(calls[2]).toEqual([`${repoPath}/contents/README.md`, expect.objectContaining({ method: 'GET' })]);
      expect(calls[3]).toEqual([`${repoPath}/contents/README.md`, expect.objectContaining({
        method: 'PUT', body: expect.stringContaining('"sha":"initial-readme"'),
      })]);
      expect(calls.slice(4).map(([target]) => target)).toEqual(
        ['personas', 'skills', 'templates', 'agents', 'memories', 'ensembles'].map(dir => `${repoPath}/contents/${dir}/.gitkeep`),
      );
      expect(manager.getRepositoryName()).toBe('dollhouse-portfolio');
    });

    it('refuses an existing public repository when private was requested', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true, status: 200, json: async () => ({
          html_url: 'https://github.com/testuser/custom-portfolio', private: false,
        }),
      } as Response);
      await expect(manager.ensurePortfolio('testuser', true, { repositoryName: 'custom-portfolio', private: true }))
        .rejects.toThrow('did not confirm that the portfolio repository is private');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.github.com/repos/testuser/custom-portfolio',
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('reports a permission failure for private creation after one private request', async () => {
      mockFetch
        .mockResolvedValueOnce({ ok: false, status: 404 } as Response)
        .mockResolvedValueOnce({
          ok: false, status: 403, headers: { get: () => 'application/json' },
          json: async () => ({ message: 'insufficient permissions' }),
        } as unknown as Response);

      await expect(manager.ensurePortfolio('testuser', true, { private: true }))
        .rejects.toThrow('insufficient permissions');
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch).toHaveBeenLastCalledWith('https://api.github.com/user/repos', expect.objectContaining({
        method: 'POST', body: expect.stringContaining('"private":true'),
      }));
    });

    it('rechecks the requested name and visibility if repository creation races', async () => {
      const url = 'https://github.com/testuser/custom-private';
      mockFetch
        .mockResolvedValueOnce({ ok: false, status: 404 } as Response)
        .mockResolvedValueOnce({
          ok: false, status: 422, headers: { get: () => 'application/json' },
          json: async () => ({ message: 'Repository creation failed.' }),
        } as unknown as Response)
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ html_url: url, private: true }) } as Response);

      await expect(manager.ensurePortfolio('testuser', true, { repositoryName: 'custom-private', private: true }))
        .resolves.toEqual({ url, created: false });
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(mockFetch).toHaveBeenLastCalledWith(
        'https://api.github.com/repos/testuser/custom-private',
        expect.objectContaining({ method: 'GET' }),
      );
    });

    it('should throw error when user declines consent', async () => {
      // Arrange
      const username = 'testuser';
      const consent = false;

      // Act & Assert
      await expect(manager.createPortfolio(username, consent))
        .rejects.toThrow('User declined portfolio creation');
      
      // Should not make any API calls when consent is declined
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should not create portfolio if it already exists', async () => {
      // Arrange
      const username = 'testuser';
      const consent = true;
      
      // Repository already exists
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          name: 'dollhouse-portfolio',
          html_url: 'https://github.com/testuser/dollhouse-portfolio'
        })
      } as Response);

      // Act
      const url = await manager.createPortfolio(username, consent);

      // Assert
      expect(url).toBe('https://github.com/testuser/dollhouse-portfolio');
      // Should only have made one call to check existence
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe('saveElement', () => {
    const mockElement = {
      id: 'test-element-123',
      type: 'personas' as any,
      version: '1.0.0',
      metadata: {
        name: 'Test Element',
        description: 'A test element',
        author: 'testuser'
      },
      validate: () => ({ valid: true, errors: [], warnings: [] }),
      serialize: () => '# Test Element\n\nThis is test content',
      deserialize: (_data: string) => {},
      getStatus: () => ({ status: 'active' } as any)
    } as IElement;

    it('should save element to portfolio with user consent', async () => {
      // Arrange
      const consent = true;
      // FIX: ElementType.PERSONA is already 'personas', don't add extra 's'
      const expectedPath = 'personas/test-element.md';
      const commitUrl = 'https://github.com/testuser/dollhouse-portfolio/commit/abc123';
      
      // First call: get authenticated user (needed after Issue #913 fix)
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ login: 'testuser' })
      } as Response);
      
      // Second call: check if file exists (404 - doesn't exist)
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ message: 'Not Found' })
      } as Response);
      
      // Third call: create file
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          commit: {
            html_url: commitUrl
          }
        })
      } as Response);

      // Act
      const url = await manager.saveElement(mockElement, consent, 'test-token');

      // Assert
      expect(url).toBe(commitUrl);
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining(expectedPath),
        expect.objectContaining({
          method: 'PUT',
          body: expect.stringContaining('Test Element')
        })
      );
    });

    it('should throw error when user declines consent for saving', async () => {
      // Arrange
      const consent = false;

      // Act & Assert
      await expect(manager.saveElement(mockElement, consent, 'test-token'))
        .rejects.toThrow('User declined to save element to portfolio');
      
      // Should not make any API calls
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should save element to correct location based on type', async () => {
      // Arrange
      const skillElement: IElement = {
        ...mockElement,
        type: 'skills' as any,
        metadata: {
          ...mockElement.metadata,
          name: 'Code Review Skill'
        }
      };
      const consent = true;

      // Mock get authenticated user (needed after Issue #913 fix)
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ login: 'testuser' })
      } as Response);

      // Mock file doesn't exist
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ message: 'Not Found' })
      } as Response);
      
      // Mock file creation
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          commit: { html_url: 'https://github.com/testuser/dollhouse-portfolio/commit/def456' }
        })
      } as Response);

      // Act
      await manager.saveElement(skillElement, consent, 'test-token');

      // Assert
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('skills/code-review-skill.md'),
        expect.objectContaining({
          method: 'PUT'
        })
      );
    });
  });

  describe('generatePortfolioStructure', () => {
    it('should generate correct portfolio structure with README', async () => {
      // Arrange
      const username = 'testuser';
      
      // Mock successful file creations (README + 6 directories)
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404 } as Response);
      for (let i = 0; i < 7; i++) {
        mockFetch.mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({ commit: { sha: 'abc123' } })
        } as Response);
      }

      // Act
      await manager.generatePortfolioStructure(username, manager.getRepositoryName(), 'test-token');

      // Assert
      // Should create README.md
      const readmeCall = mockFetch.mock.calls.find(call => {
        const url = typeof call[0] === 'string' ? call[0] : call[0].toString();
        return url.includes('README.md') && call[1]?.method === 'PUT';
      });
      expect(readmeCall).toBeDefined();
      expect(readmeCall![1]?.method).toBe('PUT');
      
      // Check that the body contains the base64 encoded README content
      const bodyData = JSON.parse(readmeCall![1]?.body as string);
      const decodedContent = Buffer.from(bodyData.content, 'base64').toString('utf-8');
      expect(decodedContent).toContain('DollhouseMCP Portfolio');

      // Should create directory placeholders
      const expectedDirs = ['personas', 'skills', 'templates', 'agents', 'memories', 'ensembles'];
      expectedDirs.forEach(dir => {
        expect(mockFetch).toHaveBeenCalledWith(
          expect.stringContaining(`${dir}/.gitkeep`),
          expect.objectContaining({
            method: 'PUT'
          })
        );
      });
    });
  });

  describe('error handling', () => {
    it('should handle API failures gracefully', async () => {
      // Arrange
      const username = 'testuser';
      
      mockFetch.mockRejectedValueOnce(new Error('GitHub API rate limit exceeded'));

      // Act
      const exists = await manager.checkPortfolioExists(username);

      // Assert
      expect(exists).toBe(false); // Should handle error gracefully
    });

    it('should provide helpful error messages for common failures', async () => {
      // Arrange
      const username = 'testuser';
      const consent = true;

      // Mock fetch to simulate permission error when creating repo
      // FIX: Use plain object instead of Headers constructor to ensure CI compatibility
      // Headers constructor is undefined in GitHub Actions but available locally
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        redirected: false,
        type: 'basic',
        url: 'https://api.github.com/user/repos',
        headers: {
          get: (name: string) => name === 'content-type' ? 'application/json' : null,
          has: (name: string) => name === 'content-type',
          forEach: () => {},
          keys: () => [][Symbol.iterator](),
          values: () => [][Symbol.iterator](),
          entries: () => [][Symbol.iterator]()
        },
        clone: () => Promise.resolve({} as Response),
        body: null,
        bodyUsed: false,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        blob: () => Promise.resolve(new Blob()),
        bytes: () => Promise.resolve(new Uint8Array(0)),
        formData: () => Promise.resolve(new FormData()),
        text: () => Promise.resolve('{"message":"Repository creation failed: insufficient permissions"}'),
        json: async () => ({
          message: 'Repository creation failed: insufficient permissions'
        })
      } as unknown as Response);

      // Act & Assert
      await expect(manager.createPortfolio(username, consent))
        .rejects.toThrow('insufficient permissions');
    });

    it('should validate element before saving', async () => {
      // Arrange
      const invalidElement: IElement = {
        id: '',
        type: 'personas' as any,
        version: '1.0.0',
        metadata: {
          name: '', // Invalid: empty name
          description: 'Test'
        },
        validate: () => ({ valid: true, errors: [], warnings: [] }),
        serialize: () => 'test',
        deserialize: (_data: string) => {},
        getStatus: () => ({ status: 'active' } as any)
      };
      const consent = true;

      // Act & Assert
      await expect(manager.saveElement(invalidElement, consent, 'test-token'))
        .rejects.toThrow('Invalid element: name is required');
      
      // Should not make any API calls
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('consent validation', () => {
    it('should never perform operations without explicit consent', async () => {
      // Test that all methods requiring consent validate it properly
      const username = 'testuser';
      const element: IElement = {
        id: 'test-element',
        type: 'personas' as any,
        version: '1.0.0',
        metadata: {
          name: 'Test',
          description: 'Test element'
        },
        validate: () => ({ valid: true, errors: [], warnings: [] }),
        serialize: () => 'test',
        deserialize: (_data: string) => {},
        getStatus: () => ({ status: 'active' } as any)
      };
      
      // Test createPortfolio
      await expect(manager.createPortfolio(username, undefined as any))
        .rejects.toThrow('Consent is required');
      
      // Test saveElement
      await expect(manager.saveElement(element, undefined as any, 'test-token'))
        .rejects.toThrow('Consent is required');
      
      // Verify no API calls were made
      // Should not make any API calls when consent is declined
      expect(mockFetch).not.toHaveBeenCalled();
      // Should not make any API calls
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should log consent decisions for audit trail', async () => {
      // Arrange
      const loggerSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});
      const username = 'testuser';
      const consent = true;
      
      // Mock repo doesn't exist
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 404,
        json: async () => ({ message: 'Not Found' })
      } as Response);
      
      // Mock repo creation
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 201,
        json: async () => ({
          html_url: 'https://github.com/testuser/dollhouse-portfolio'
        })
      } as Response);
      
      // Mock structure creation (7 files)
      mockFetch.mockResolvedValueOnce({ ok: false, status: 404 } as Response);
      for (let i = 0; i < 7; i++) {
        mockFetch.mockResolvedValueOnce({
          ok: true,
          status: 201,
          json: async () => ({ commit: { sha: 'abc123' } })
        } as Response);
      }

      // Act
      await manager.createPortfolio(username, consent);

      // Assert
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining('User consented to portfolio creation')
      );
      
      loggerSpy.mockRestore();
    });
  });
});
