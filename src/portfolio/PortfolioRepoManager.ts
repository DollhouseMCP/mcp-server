/**
 * PortfolioRepoManager - Manages GitHub portfolio repositories for element storage
 * 
 * Key Features:
 * - EXPLICIT CONSENT required for all operations
 * - Creates portfolio repositories in user's GitHub account
 * - Saves elements to appropriate directories
 * - Handles API failures gracefully
 * - Provides audit logging for consent decisions
 */

import { IElement } from '../types/elements/IElement.js';
import { SecurityError } from '../security/errors.js';
import { isGitHubRateLimited } from '../auth/github/githubRateLimit.js';
import type { UserGitHubCredentialSource } from '../security/tokenManager.js';
import { visitSequentially } from '../utils/visitSequentially.js';
import { logger } from '../utils/logger.js';
import { UnicodeValidator } from '../security/validators/unicodeValidator.js';
import { SecurityMonitor } from '../security/securityMonitor.js';
import { ErrorHandler, ErrorCategory } from '../utils/ErrorHandler.js';
import { env } from '../config/env.js';
import { getElementFileExtension } from './PortfolioManager.js';
import { validateRepositoryName } from '../config/portfolioConfig.js';

export interface PortfolioRepoOptions {
  repositoryName?: string;
  description?: string;
  private?: boolean;
  auto_init?: boolean;
}

export class PortfolioCredentialError extends Error {
  readonly code: 'UNAUTHORIZED' | 'RATE_LIMITED' | 'GITHUB_UNAVAILABLE';

  constructor(message: string, readonly reason: 'missing' | 'invalid' | 'rate_limited' | 'unavailable', options?: ErrorOptions) {
    super(message, options);
    if (reason === 'unavailable') this.code = 'GITHUB_UNAVAILABLE';
    else this.code = reason === 'rate_limited' ? 'RATE_LIMITED' : 'UNAUTHORIZED';
  }
}

const credentialRejected = Symbol('credentialRejected');

function isCredentialRejectedError(error: unknown): error is Error {
  return error instanceof Error && credentialRejected in error;
}

export class PortfolioRepoManager {
  private static readonly DEFAULT_PORTFOLIO_REPO_NAME = 'dollhouse-portfolio';
  private static readonly DEFAULT_DESCRIPTION = 'My DollhouseMCP element portfolio';
  public static readonly GITHUB_API_BASE = 'https://api.github.com';

  private readonly repositoryName: string;
  private readonly tokenManager: UserGitHubCredentialSource;

  constructor(tokenManager: UserGitHubCredentialSource, repositoryName?: string) {
    if (!tokenManager) {
      throw new Error('PortfolioRepoManager requires a TokenManager instance');
    }
    this.tokenManager = tokenManager;
    // Support custom repository names or use default
    // NOTE: Using process.env directly here (not cached env.GITHUB_REPOSITORY)
    // to allow tests to dynamically override the repository name
    this.repositoryName = repositoryName ||
                         process.env.GITHUB_REPOSITORY ||
                         PortfolioRepoManager.DEFAULT_PORTFOLIO_REPO_NAME;
  }

  /**
   * Get the configured repository name
   */
  public getRepositoryName(): string {
    return this.repositoryName;
  }

  async acquireReadCredential(): Promise<string> {
    const token = await this.tokenManager.getUserGitHubToken();
    if (!token) throw new PortfolioCredentialError('GitHub authentication required. Please use setup_github_auth first.', 'missing');
    return token;
  }

  async validateWriteCredential(token: string): Promise<void> {
    try {
      const result = await this.tokenManager.validateTokenForPortfolioWrite(token);
      if (!result.isValid) {
        if (result.failure === 'rate_limited') {
          throw new PortfolioCredentialError('GitHub API rate limit exceeded. Please try again later.', 'rate_limited');
        }
        if (result.failure === 'unavailable') {
          throw new PortfolioCredentialError('GitHub could not be reached. Please try again later.', 'unavailable');
        }
        throw new PortfolioCredentialError(`Invalid or expired GitHub token: ${result.error || 'Please re-authenticate.'}`, 'invalid');
      }
    } catch (error) {
      if (error instanceof SecurityError && error.code === 'RATE_LIMIT_EXCEEDED') {
        throw new PortfolioCredentialError(error.message, 'rate_limited', { cause: error });
      }
      throw error;
    }
    SecurityMonitor.logSecurityEvent({
      type: 'TOKEN_VALIDATION_SUCCESS',
      severity: 'LOW',
      source: 'PortfolioRepoManager.validateWriteCredential',
      details: 'GitHub token validated successfully for portfolio operations'
    });
  }

  private async acquireWriteCredential(): Promise<string> {
    const token = await this.acquireReadCredential();
    await this.validateWriteCredential(token);
    return token;
  }

  public githubRequest(path: string, method: string, body: unknown, token: string): Promise<any> {
    return this.requestWithToken(path, method, body, token);
  }

  private async requestWithToken(path: string, method: string, body: unknown, token: string): Promise<any> {
    const url = `${PortfolioRepoManager.GITHUB_API_BASE}${path}`;
    
    const options: RequestInit = {
      method,
      headers: {
        'Authorization': `Bearer ${token}`,
        'Accept': 'application/vnd.github.v3+json',
        'Content-Type': 'application/json',
        'User-Agent': 'DollhouseMCP/1.0'
      }
    };

    if (body) {
      options.body = JSON.stringify(body);
    }

    const response = await fetch(url, options);
    
    // Check if response exists before accessing properties
    if (!response) {
      const error: any = new Error('No response received from GitHub API');
      error.status = 0;
      error.code = 'PORTFOLIO_SYNC_005';
      throw error;
    }
    
    if (response.status === 404) {
      return null; // Not found is often expected
    }

    if (response.status === 401) {
      this.tokenManager.invalidateTokenValidation(token);
      throw Object.assign(new Error('GitHub authentication failed. Please check your token.'), {
        status: 401, code: 'PORTFOLIO_SYNC_001', [credentialRejected]: true,
      });
    }

    if (response.ok) return response.json();
    const message = await this.readErrorMessage(response);
    const limited = isGitHubRateLimited(response, message);
    if (response.status === 403 && !limited) this.tokenManager.invalidateTokenValidation(token);
    throw this.repositoryError(response.status, message, limited);
  }

  private async readErrorMessage(response: Response): Promise<string | undefined> {
    const contentType = response.headers.get('content-type') || response.headers.get('Content-Type');
    if (!contentType?.toLowerCase().includes('application/json')) return undefined;
    const data = await response.json().catch(error => {
      if (env.ENABLE_DEBUG) console.debug('Failed to parse JSON error response:', error);
      return null;
    });
    return typeof data?.message === 'string' ? data.message : undefined;
  }

  private repositoryError(status: number, message: string | undefined, limited: boolean): Error {
    let errorMessage: string;
    let errorCode = 'PORTFOLIO_SYNC_005'; // Default

    if (limited) {
      const detail = message ? ': ' + message : '. Please try again later.';
      return Object.assign(new Error('GitHub API rate limit exceeded' + detail), { status, code: 'PORTFOLIO_SYNC_006' });
    }
    switch (status) {
      case 403:
        errorMessage = `GitHub API access forbidden: ${message || 'insufficient permissions'}`;
        errorCode = 'PORTFOLIO_SYNC_001';
        break;
      case 422:
        // Validation failed - often means repository already exists
        errorMessage = `Repository validation failed: ${message || 'name already exists on this account'}`;
        errorCode = 'PORTFOLIO_SYNC_003';
        break;
      case 500:
        errorMessage = 'GitHub API server error. Please try again later.';
        break;
      default:
        errorMessage = `GitHub API error (${status}): ${message || 'Unknown error'}`;
    }

    return Object.assign(new Error(errorMessage), { status, code: errorCode });
  }

  /**
   * Check if portfolio repository exists for a user
   * No consent required - this is a read-only operation
   * SECURITY FIX: Added Unicode normalization for user input (DMCP-SEC-004)
   */
  async checkPortfolioExists(username: string, token?: string): Promise<boolean> {
    // MEDIUM FIX: Normalize username to prevent Unicode attacks
    const normalizedUsername = UnicodeValidator.normalize(username).normalizedContent;

    // Construct repository path (repositoryName is always just the repo name)
    const repoPath = `${normalizedUsername}/${this.repositoryName}`;

    const resolvedToken = token ?? await this.acquireReadCredential();
    try {
      const repo = await this.requestWithToken(`/repos/${repoPath}`, 'GET', undefined, resolvedToken);
      return repo !== null;
    } catch (error) {
      if (isCredentialRejectedError(error)) {
        throw new PortfolioCredentialError(error.message, 'invalid', { cause: error });
      }
      ErrorHandler.logError('PortfolioRepoManager.checkIfRepoExists', error, { username });
      return false;
    }
  }

  /**
   * Create portfolio repository with EXPLICIT user consent
   * @throws Error if user declines consent or if consent is not provided
   */
  async createPortfolio(username: string, consent: boolean | undefined, credential?: string): Promise<string> {
    return (await this.ensurePortfolio(username, consent, {}, credential)).url;
  }

  async ensurePortfolio(
    username: string,
    consent: boolean | undefined,
    options: PortfolioRepoOptions = {},
    credential?: string,
  ): Promise<{ url: string; created: boolean }> {
    // MEDIUM FIX: Normalize username to prevent Unicode attacks (DMCP-SEC-004)
    const normalizedUsername = UnicodeValidator.normalize(username).normalizedContent;
    
    // CRITICAL: Validate consent is explicitly provided
    if (consent === undefined) {
      throw new Error('Consent is required for portfolio creation');
    }

    if (!consent) {
      logger.info(`User declined portfolio creation for ${username}`);
      throw new Error('User declined portfolio creation');
    }

    // Log consent for audit trail
    logger.info(`User consented to portfolio creation for ${normalizedUsername}`);
    
    // LOW FIX: Add security audit logging (DMCP-SEC-006)
    SecurityMonitor.logSecurityEvent({
      type: 'PORTFOLIO_INITIALIZATION',
      severity: 'LOW',
      source: 'PortfolioRepoManager.createPortfolio',
      details: `User ${normalizedUsername} consented to portfolio creation`,
      metadata: { username: normalizedUsername }
    });

    const repositoryName = options.repositoryName === undefined
      ? this.repositoryName
      : validateRepositoryName(options.repositoryName);
    if (repositoryName === '.' || repositoryName === '..') throw new Error('Invalid portfolio repository name.');
    if (options.private !== undefined && typeof options.private !== 'boolean') {
      throw new TypeError('Portfolio repository privacy must be a boolean.');
    }
    const repoPath = `${normalizedUsername}/${repositoryName}`;

    const token = credential ?? await this.acquireWriteCredential();
    const existingRepo = await this.requestWithToken(`/repos/${repoPath}`, 'GET', undefined, token);
    if (existingRepo?.html_url) {
      this.assertVisibility(existingRepo, options.private);
      logger.info(`Portfolio already exists for ${normalizedUsername}`);
      return { url: existingRepo.html_url, created: false };
    }

    let repo;
    try {
      repo = await this.requestWithToken(
        '/user/repos',
        'POST',
        {
          name: repositoryName,
          description: options.description ?? PortfolioRepoManager.DEFAULT_DESCRIPTION,
          private: options.private ?? false,
          auto_init: true
        }, token
      );

    } catch (error: any) {
      // A concurrent initialization can create the repository after the first lookup.
      if (error.status === 422) {
        const concurrentRepo = await this.requestWithToken(`/repos/${repoPath}`, 'GET', undefined, token);
        if (concurrentRepo?.html_url) {
          this.assertVisibility(concurrentRepo, options.private);
          return { url: concurrentRepo.html_url, created: false };
        }
      }
      
      ErrorHandler.logError('PortfolioRepoManager.createPortfolioRepo', error, { username: normalizedUsername });
      throw ErrorHandler.wrapError(error, `Failed to create portfolio repository for ${normalizedUsername}. ${error.message || 'Unknown error occurred.'}`, ErrorCategory.NETWORK_ERROR);
    }
    if (!repo?.html_url) throw new Error('GitHub did not return the created portfolio repository.');
    this.assertVisibility(repo, options.private);
    await this.generatePortfolioStructure(normalizedUsername, repositoryName, token);
    return { url: repo.html_url, created: true };
  }

  private assertVisibility(repo: { private?: boolean }, requested: boolean | undefined): void {
    if (requested !== undefined && repo.private !== requested) {
      const visibility = requested ? 'private' : 'public';
      throw new Error(`GitHub did not confirm that the portfolio repository is ${visibility}. Choose a different name or check its visibility on GitHub.`);
    }
  }

  /**
   * Save element to portfolio with EXPLICIT user consent
   * @throws Error if user declines consent or element is invalid
   */
  async saveElement(element: IElement, consent: boolean | undefined, token: string): Promise<string> {
    // CRITICAL: Validate consent is explicitly provided
    if (consent === undefined) {
      throw new Error('Consent is required to save element');
    }

    if (!consent) {
      logger.info(`User declined to save element ${element.id} to portfolio`);
      throw new Error('User declined to save element to portfolio');
    }

    // Validate element before saving
    this.validateElement(element);

    // CRITICAL FIX: Use authenticated user's username, NOT element author (Issue #913)
    // The portfolio belongs to the authenticated user, not the element's author
    const username = await this.getUsername(token);
    logger.info(`User consented to save element ${element.id} to portfolio`);
    
    // LOW FIX: Add security audit logging for element save (DMCP-SEC-006)
    SecurityMonitor.logSecurityEvent({
      type: 'ELEMENT_CREATED',
      severity: 'LOW',
      source: 'PortfolioRepoManager.saveElement',
      details: `User consented to save element ${element.id} to portfolio`,
      metadata: { 
        elementId: element.id,
        elementType: element.type,
        username 
      }
    });

    // Generate file path based on element type
    // FIX: Don't add 's' - element.type is already plural (e.g., 'personas', 'skills')
    // Issue #815: Use correct file extension per element type (memories are .yaml, not .md)
    const fileName = PortfolioRepoManager.generateFileName(element.metadata.name);
    const filePath = `${element.type}/${fileName}${getElementFileExtension(element.type)}`;

    // Prepare content (could be markdown with frontmatter)
    const content = this.formatElementContent(element);
    
    // DIAGNOSTIC: Log content size before sending to GitHub
    logger.debug(`[CONTENT-TRACE] Saving element ${element.id} to GitHub - content size: ${content.length} chars`);
    logger.debug(`[CONTENT-TRACE] First 200 chars: ${content.substring(0, 200)}`);
    logger.debug(`[CONTENT-TRACE] Last 200 chars: ${content.substring(Math.max(0, content.length - 200))}`);

    // Save to GitHub
    try {
      // Construct repository path (repositoryName is always just the repo name)
      const repoPath = `${username}/${this.repositoryName}`;

      const existingFile = await this.existingFileForSave(repoPath, filePath, token);

      // DUPLICATE DETECTION (Issue #792): Check if content is identical
      if (existingFile?.content) {
        // Decode existing content from base64
        const existingContent = Buffer.from(existingFile.content, 'base64').toString('utf-8');
        
        // Compare with new content
        if (existingContent === content) {
          logger.info('Skipping duplicate portfolio upload - content identical', {
            elementId: element.id,
            elementName: element.metadata.name,
            filePath
          });

          // Return the existing file URL instead of creating duplicate commit
          const existingUrl = existingFile.html_url ||
            `https://github.com/${repoPath}/blob/main/${filePath}`;

          return existingUrl;
        }
      }

      // Create or update the file (only if content is different)
      // DEBUG: Log what we're about to send
      logger.debug(`[DEBUG] Creating/updating file. existingFile: ${!!existingFile}, sha: ${existingFile?.sha}`);
      
      const requestBody: any = {
        message: existingFile ? 
          `Update ${element.metadata.name} in portfolio` : 
          `Add ${element.metadata.name} to portfolio`,
        content: Buffer.from(content).toString('base64')
      };
      
      // Only include sha if we have an existing file with a sha
      if (existingFile?.sha) {
        requestBody.sha = existingFile.sha;
      }

      const result = await this.requestWithToken(
        `/repos/${repoPath}/contents/${filePath}`,
        'PUT',
        requestBody, token
      );

      return this.savedElementUrl(result, element, username, filePath);
    } catch (error: any) {
      const { errorCode, enhancedMessage } = this.describeSaveError(error);
      logger.error(`[${errorCode}] ${enhancedMessage}`, { 
        elementId: element.id,
        username,
        originalError: error.message,
        errorStatus: error.status,
        stack: error.stack
      });
      
      ErrorHandler.logError('PortfolioRepoManager.saveElementToRepo', error, { 
        elementId: element.id,
        username,
        errorCode,
        errorStatus: error.status
      });
      
      // Throw error with code for better handling upstream
      const wrappedError = ErrorHandler.wrapError(error, `[${errorCode}] ${enhancedMessage}`, ErrorCategory.NETWORK_ERROR);
      (wrappedError as any).code = errorCode;
      (wrappedError as any).status = error.status;
      throw wrappedError;
    }
  }

  private async existingFileForSave(repoPath: string, filePath: string, token: string) {
    try {
      return await this.requestWithToken(`/repos/${repoPath}/contents/${filePath}`, 'GET', undefined, token);
    } catch (error: any) {
      // A refusal or throttle means the lookup failed. Treating it as a missing
      // file would start an upload without knowing the existing revision.
      if (error.status === 401 || error.code === 'PORTFOLIO_SYNC_001' ||
          error.status === 403 || error.code === 'PORTFOLIO_SYNC_006') throw error;
      logger.debug(`File check returned error (likely doesn't exist): ${filePath}`);
      return null;
    }
  }

  private savedElementUrl(result: any, element: IElement, username: string, filePath: string): string {
    // FIX: GitHub API response structure varies - handle all cases
    // The response may have commit data at different levels or not at all
    if (!result) {
      logger.error('[PORTFOLIO_SYNC_004] GitHub API returned null response', {
        element: element.id,
        username,
        filePath
      });
      throw new Error(`[PORTFOLIO_SYNC_004] GitHub API returned null response for ${element.metadata.name}`);
    }

    // Try multiple paths to get the commit URL
    let commitUrl: string;

    // Path 1: result.commit.html_url (standard for content API)
    if (result.commit?.html_url) {
      commitUrl = result.commit.html_url;
    }
    // Path 2: result.content.html_url (some API responses)
    else if (result.content?.html_url) {
      commitUrl = result.content.html_url;
    }
    // Path 3: Generate URL from response data
    else if (result.content?.path) {
      // Construct repository path (repositoryName is always just the repo name)
      const repoPath = `${username}/${this.repositoryName}`;
      commitUrl = `https://github.com/${repoPath}/blob/main/${result.content.path}`;
    }
    // Path 4: Fallback to repository URL (guaranteed to be set)
    else {
      logger.warn('[PORTFOLIO_SYNC_004] Could not extract commit URL from GitHub response, using fallback', {
        element: element.id,
        responseKeys: Object.keys(result),
        hasCommit: !!result.commit,
        hasContent: !!result.content
      });
      // Construct repository path (repositoryName is always just the repo name)
      const repoPath = `${username}/${this.repositoryName}`;
      commitUrl = `https://github.com/${repoPath}/tree/main/${element.type}`;
    }

    logger.debug('Successfully saved element to GitHub portfolio', {
      element: element.id,
      username,
      filePath,
      commitUrl
    });

    return commitUrl;
  }

  private describeSaveError(error: { status?: number; code?: string; message?: string }) {
    const authentication = { errorCode: 'PORTFOLIO_SYNC_001', enhancedMessage: 'GitHub authentication failed. Please re-authenticate.' };
    const missing = { errorCode: 'PORTFOLIO_SYNC_002', enhancedMessage: 'GitHub portfolio repository not found. Please run init_portfolio first.' };
    const limited = { errorCode: 'PORTFOLIO_SYNC_006', enhancedMessage: 'GitHub API rate limit exceeded. Please try again later.' };
    const message = error.message ?? '';
    switch (error.status) {
      case 429: return limited;
      case 401: return authentication;
      case 403: return message.includes('rate limit') ? limited
        : { errorCode: 'PORTFOLIO_SYNC_001', enhancedMessage: 'GitHub API access forbidden. Check token permissions.' };
      case 404: return missing;
      case 422: return { errorCode: 'PORTFOLIO_SYNC_003', enhancedMessage: 'Repository validation failed.' };
    }
    if (!error.status && !error.code) {
      if (message.includes('401') || message.includes('authentication')) return authentication;
      if (message.includes('404') || message.includes('not found')) return missing;
      if (message.includes('403') || message.includes('rate limit')) return limited;
      if (message.includes('Cannot read properties')) {
        return { errorCode: 'PORTFOLIO_SYNC_004', enhancedMessage: `GitHub API response parsing error: ${message}` };
      }
    }
    return { errorCode: error.code || 'PORTFOLIO_SYNC_005', enhancedMessage: 'Failed to save element to portfolio' };
  }

  /**
   * Generate initial portfolio structure with README and directories
   * SECURITY: Username already normalized by calling methods
   */
  async generatePortfolioStructure(username: string, repositoryName: string, token: string): Promise<void> {
    // Create README.md
    const readmeContent = `# DollhouseMCP Portfolio

This is my personal collection of DollhouseMCP elements.

## Structure

- **personas/** - Behavioral profiles
- **skills/** - Discrete capabilities  
- **templates/** - Reusable content structures
- **agents/** - Autonomous actors
- **memories/** - Persistent context
- **ensembles/** - Element groups

## Usage

These elements can be imported into your DollhouseMCP installation.

---
*Generated by DollhouseMCP*
`;

    // Construct repository path (repositoryName is always just the repo name)
    const repoPath = `${username}/${repositoryName}`;

    const readmePath = `/repos/${repoPath}/contents/README.md`;
    // GitHub seeds a minimal README when auto_init is enabled. Updating it requires its SHA.
    const readme = await this.requestWithToken(readmePath, 'GET', undefined, token);
    await this.requestWithToken(
      readmePath,
      'PUT',
      {
        message: 'Initialize portfolio structure',
        content: Buffer.from(readmeContent).toString('base64'),
        ...(readme?.sha ? { sha: readme.sha } : {}),
      }, token
    );

    // Create directory placeholders
    const directories = ['personas', 'skills', 'templates', 'agents', 'memories', 'ensembles'];

    await visitSequentially(directories.values(), async dir => {
      await this.requestWithToken(
        `/repos/${repoPath}/contents/${dir}/.gitkeep`,
        'PUT',
        {
          message: `Create ${dir} directory`,
          content: Buffer.from('').toString('base64')
        }, token
      );
    });
  }

  /**
   * Validate element before saving
   * @throws Error if element is invalid
   */
  private validateElement(element: IElement): void {
    if (!element.metadata.name) {
      throw new Error('Invalid element: name is required');
    }

    if (!element.id) {
      throw new Error('Invalid element: id is required');
    }

    if (!element.type) {
      throw new Error('Invalid element: type is required');
    }
  }

  /**
   * Generate safe filename from element name
   * SECURITY: Additional Unicode normalization for filenames
   * SECURITY FIX: Fixed ReDoS vulnerability with input length limit and optimized regex
   */
  public static generateFileName(name: string): string {
    // SECURITY FIX: Limit input length to prevent ReDoS attacks
    // Even with optimized regex, very long inputs could cause performance issues
    const MAX_FILENAME_LENGTH = 255; // Common filesystem limit
    
    // Normalize to prevent Unicode attacks in filenames
    const normalizedName = UnicodeValidator.normalize(name).normalizedContent;
    
    // Truncate to safe length BEFORE regex operations
    const truncatedName = normalizedName.slice(0, MAX_FILENAME_LENGTH);
    
    // Collapsing each separator run leaves at most one dash at either end.
    const safeName = truncatedName
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, '-')
      .replace(/^-/, '')  // Remove leading dashes
      .replace(/-$/, ''); // Remove trailing dashes
    
    // Ensure we have a valid filename (not empty after cleaning)
    return safeName || 'unnamed';
  }

  /**
   * Format element content for storage
   */
  private formatElementContent(element: IElement): string {
    // Serialize the element or create basic markdown
    if (element.serialize) {
      return element.serialize();
    }
    // Fallback to basic markdown format
    return `# ${element.metadata.name}\n\n${element.metadata.description || ''}`;
  }

  /**
   * Get the authenticated user's username
   */
  private async getUsername(token: string): Promise<string> {
    const response = await this.requestWithToken('/user', 'GET', undefined, token);
    if (!response?.login) {
      throw new Error('Failed to get GitHub username');
    }
    return response.login;
  }

  /**
   * Get file content from GitHub repository
   * Used for pull operations to download elements
   */
  async getFileContent(path: string, username: string | undefined, repository: string | undefined, token: string): Promise<string> {
    try {
      // Use provided username/repository or defaults
      const repoUser = username || await this.getUsername(token);
      const repoName = repository || this.repositoryName;
      
      logger.info('Fetching file content from GitHub', { 
        path, 
        username: repoUser, 
        repository: repoName 
      });

      const response = await this.requestWithToken(
        `/repos/${repoUser}/${repoName}/contents/${path}`, 'GET', undefined, token
      );

      if (!response?.content) {
        throw new Error(`No content found at path: ${path}`);
      }

      // Decode base64 content
      const decodedContent = Buffer.from(response.content, 'base64').toString('utf-8');
      
      return decodedContent;
      
    } catch (error) {
      logger.error('Failed to get file content from GitHub', { 
        error, 
        path 
      });
      
      if (error instanceof Error) {
        if (error.message.includes('404')) {
          throw new Error(`File not found at path: ${path}`);
        }
        if (error.message.includes('401') || error.message.includes('403')) {
          throw new Error(`Authentication failed. Please check your GitHub token.`);
        }
      }
      
      throw error;
    }
  }
}
