/**
 * GitHubRateLimiter - Specialized rate limiter for GitHub API calls
 * 
 * Features:
 * - Respects GitHub's authenticated (5000/hour) and unauthenticated (60/hour) limits
 * - Client-side queuing when approaching limits
 * - Request prioritization for critical operations
 * - Comprehensive logging for quota management
 * - Early termination when exact matches are found
 */

import { RateLimiter, RateLimiterConfig, RateLimitStatus } from './RateLimiter.js';
import { GITHUB_API_RATE_LIMITS } from '../config/portfolio-constants.js';
import { processTokenServesUserOperations, type UserGitHubCredentialSource } from '../security/tokenManager.js';
import { logger } from './logger.js';
import { SecurityMonitor } from '../security/securityMonitor.js';
import { UnicodeValidator } from '../security/validators/unicodeValidator.js';
import { createHash, randomBytes } from 'node:crypto';

export interface GitHubRateLimitInfo {
  limit: number;
  remaining: number;
  reset: Date;
  used: number;
}

type RequestPriority = 'high' | 'normal' | 'low';

export interface GitHubApiRequest {
  id: string;
  operation: string;
  priority: RequestPriority;
  timestamp: number;
  resolve: (value: any) => void;
  reject: (error: any) => void;
}

export interface GitHubRateStatus extends RateLimitStatus {
  queueLength: number;
  currentLimit: number;
  rateLimitInfo?: GitHubRateLimitInfo;
}

/**
 * Interface for rate limiting GitHub API requests
 * Used for dependency injection
 */
export interface IRateLimiter {
  queueRequest<T>(
    operation: string,
    apiCall: () => Promise<T>,
    priority?: RequestPriority
  ): Promise<T>;
  getStatus(): GitHubRateStatus;
  clearQueue(): void;
  reset(): void;
  cleanup(): void;
  dispose(): void;
}

export class GitHubRateLimiter implements IRateLimiter {
  private rateLimiter!: RateLimiter;
  private readonly rateLimitersByToken = new Map<string, RateLimiter>();
  private requestQueue: GitHubApiRequest[] = [];
  private processing = false;
  private lastRateLimitInfo?: GitHubRateLimitInfo;
  private isAuthenticated = false;
  private initialized = false;
  private initializationPromise?: Promise<void>;
  private readonly tokenManager: Pick<UserGitHubCredentialSource, 'getUserGitHubToken'>;

  constructor(tokenManager: Pick<UserGitHubCredentialSource, 'getUserGitHubToken'>) {
    // FIX (SonarCloud S7059): Removed async operations from constructor
    // Previously: Called async updateLimitsForAuthStatus() directly
    // Now: Using lazy initialization pattern - async work deferred to first use

    this.tokenManager = tokenManager;

    // Initialize with conservative defaults synchronously
    this.rateLimiter = this.getOrCreateRateLimiter('anonymous', {
      maxRequests: Math.floor(GITHUB_API_RATE_LIMITS.UNAUTHENTICATED_LIMIT * GITHUB_API_RATE_LIMITS.BUFFER_PERCENTAGE),
      windowMs: GITHUB_API_RATE_LIMITS.WINDOW_MS,
      minDelayMs: GITHUB_API_RATE_LIMITS.MIN_DELAY_MS
    });

    // Setup periodic check immediately (synchronous)
    this.setupPeriodicStatusCheck();
  }

  /**
   * Ensure rate limiter is initialized with proper auth status
   */
  private async ensureInitialized(): Promise<void> {
    // FIX: Check promise first to address potential race condition
    if (this.initializationPromise) {
      return this.initializationPromise;
    }

    if (this.initialized) return;

    // Prevent multiple concurrent initializations
    this.initializationPromise = this.updateLimitsForAuthStatus()
      .then(() => {
        // FIX: Only set initialized to true on success
        this.initialized = true;
      })
      .catch((error) => {
        // FIX: Better error recovery - don't mark as initialized on failure
        logger.warn('Failed to initialize with auth status, using defaults', { error });
        // Don't set initialized to true, allow retry on next call
        // Re-throw to maintain promise chain behavior
        throw error;
      })
      .finally(() => {
        this.initializationPromise = undefined;
      });

    return this.initializationPromise;
  }

  /**
   * Update rate limits based on current authentication status
   */
  private async updateLimitsForAuthStatus(): Promise<void> {
    try {
      const token = await this.tokenManager.getUserGitHubToken();
      const newIsAuthenticated = !!token;
      const tokenKey = token
        ? createHash('sha256').update(token).digest('hex').slice(0, 16)
        : 'anonymous';
      const limit = newIsAuthenticated
        ? GITHUB_API_RATE_LIMITS.AUTHENTICATED_LIMIT
        : GITHUB_API_RATE_LIMITS.UNAUTHENTICATED_LIMIT;
      const bufferedLimit = Math.floor(limit * GITHUB_API_RATE_LIMITS.BUFFER_PERCENTAGE);
      const config: RateLimiterConfig = {
        maxRequests: bufferedLimit,
        windowMs: GITHUB_API_RATE_LIMITS.WINDOW_MS,
        minDelayMs: GITHUB_API_RATE_LIMITS.MIN_DELAY_MS
      };

      this.rateLimiter = this.getOrCreateRateLimiter(tokenKey, config);
      
      // Only recreate rate limiter if auth status changed
      if (newIsAuthenticated !== this.isAuthenticated) {
        this.isAuthenticated = newIsAuthenticated;
        
        logger.info('GitHub rate limiter updated', {
          authenticated: this.isAuthenticated,
          limit: bufferedLimit,
          originalLimit: limit,
          bufferPercentage: GITHUB_API_RATE_LIMITS.BUFFER_PERCENTAGE
        });
      }
    } catch (error) {
      logger.warn('Failed to check authentication status for rate limiting', { error });
      // Fall back to unauthenticated limits
      this.isAuthenticated = false;
      this.rateLimiter = this.getOrCreateRateLimiter('anonymous', {
        maxRequests: Math.floor(GITHUB_API_RATE_LIMITS.UNAUTHENTICATED_LIMIT * GITHUB_API_RATE_LIMITS.BUFFER_PERCENTAGE),
        windowMs: GITHUB_API_RATE_LIMITS.WINDOW_MS,
        minDelayMs: GITHUB_API_RATE_LIMITS.MIN_DELAY_MS
      });
      // Re-throw to allow retry mechanism in ensureInitialized()
      throw error;
    }
  }

  private getOrCreateRateLimiter(tokenKey: string, config: RateLimiterConfig): RateLimiter {
    let limiter = this.rateLimitersByToken.get(tokenKey);
    if (!limiter) {
      limiter = new RateLimiter(config);
      this.rateLimitersByToken.set(tokenKey, limiter);
    }
    return limiter;
  }

  private statusCheckInterval?: NodeJS.Timeout;

  /**
   * Setup periodic check for rate limit status
   * FIX: Store interval reference to allow cleanup in tests
   */
  private setupPeriodicStatusCheck(): void {
    // Clear any existing interval
    if (this.statusCheckInterval) {
      clearInterval(this.statusCheckInterval);
    }

    // Check auth status every 5 minutes
    this.statusCheckInterval = setInterval(() => {
      // The shared limiter has no user context, and idle sessions need no store polling.
      if (!processTokenServesUserOperations()) return;
      this.updateLimitsForAuthStatus().catch(error => {
        logger.warn('Periodic auth status check failed', { error });
      });
    }, 5 * 60 * 1000);

    // Prevent the interval from keeping the event loop alive
    if (typeof this.statusCheckInterval.unref === 'function') {
      this.statusCheckInterval.unref();
    }
  }

  /**
   * Cleanup method for tests
   */
  public cleanup(): void {
    if (this.statusCheckInterval) {
      clearInterval(this.statusCheckInterval);
      this.statusCheckInterval = undefined;
    }
  }

  /**
   * Queue a GitHub API request with rate limiting
   * @param operation Description of the operation
   * @param apiCall Function that makes the actual API call
   * @param priority Request priority (high, normal, low)
   * @returns Promise that resolves with the API response
   */
  async queueRequest<T>(
    operation: string,
    apiCall: () => Promise<T>,
    priority: RequestPriority = 'normal'
  ): Promise<T> {
    // SECURITY FIX (DMCP-SEC-004): Normalize Unicode in operation name to prevent injection attacks
    const normalizedOperation = UnicodeValidator.normalize(operation);
    if (!normalizedOperation.isValid) {
      SecurityMonitor.logSecurityEvent({
        type: 'UNICODE_VALIDATION_ERROR',
        severity: 'MEDIUM',
        source: 'GitHubRateLimiter.queueRequest',
        details: `Invalid Unicode in operation name: ${normalizedOperation.detectedIssues?.[0] || 'unknown error'}`
      });
      // Use a safe fallback for the operation name
      operation = 'github-api-request';
    } else {
      operation = normalizedOperation.normalizedContent;
    }
    
    // FIX: Use crypto.randomBytes instead of Math.random() for secure ID generation
    // SonarCloud: Math.random() is not cryptographically secure
    const randomPart = randomBytes(6).toString('hex');
    const requestId = `${operation}-${Date.now()}-${randomPart}`;
    
    return new Promise<T>((resolve, reject) => {
      const request: GitHubApiRequest = {
        id: requestId,
        operation,
        priority,
        timestamp: Date.now(),
        resolve: () => {
          // Wrap in async IIFE to handle async operations without returning a Promise
          (async () => {
            try {
              logger.debug('Executing GitHub API request', {
                operation,
                requestId,
                queueWaitTime: Date.now() - request.timestamp
              });

              const result = await apiCall();
              resolve(result);

              // Log successful API usage for quota tracking
              this.logApiUsage(operation, 'success');

            } catch (error) {
              // Check if this is a rate limit error from GitHub
              if (this.isGitHubRateLimitError(error)) {
                this.handleGitHubRateLimit(error);
              }
              // Ensure rejection reason is an Error object
              reject(error instanceof Error ? error : new Error(String(error)));
              this.logApiUsage(operation, 'error', error);
            }
          })().catch((err) => {
            // Catch any synchronous errors from the IIFE itself
            // Ensure the rejection reason is an Error object
            reject(err instanceof Error ? err : new Error(String(err)));
          });
        },
        reject
      };

      // Add to queue with priority ordering
      this.addToQueue(request);
      this.processQueue().catch((error: unknown) => {
        // Keep the dispatcher locked until all undelivered requests are accounted for.
        const failure = error instanceof Error ? error : new Error(String(error));
        for (const pending of this.requestQueue.splice(0)) {
          pending.reject(failure);
        }
        this.processing = false;
      });
    });
  }

  /**
   * Add request to queue with priority ordering
   */
  private addToQueue(request: GitHubApiRequest): void {
    // Insert based on priority: high > normal > low
    // Within same priority, maintain FIFO order
    const priorityOrder = { high: 0, normal: 1, low: 2 };
    
    let insertIndex = this.requestQueue.length;
    for (let i = 0; i < this.requestQueue.length; i++) {
      if (priorityOrder[request.priority] < priorityOrder[this.requestQueue[i].priority]) {
        insertIndex = i;
        break;
      }
    }
    
    this.requestQueue.splice(insertIndex, 0, request);
    
    logger.debug('GitHub API request queued', {
      operation: request.operation,
      priority: request.priority,
      queuePosition: insertIndex,
      totalQueued: this.requestQueue.length
    });
  }

  /**
   * Process the request queue
   */
  private async processQueue(): Promise<void> {
    if (this.processing || this.requestQueue.length === 0) {
      return;
    }

    this.processing = true;

    // Ensure initialization before processing
    // If initialization fails, we continue with default rate limiter
    try {
      await this.ensureInitialized();
    } catch (initError) {
      // Initialization failed but we have fallback defaults, continue processing
      logger.debug('Continuing with default rate limits after init failure', { error: initError });
    }

    while (this.requestQueue.length > 0) {
      // Update auth status periodically
      // Use crypto for consistency, though this is not security-sensitive
      const shouldUpdate = randomBytes(1)[0] < 26; // ~10% chance (26/256)
      if (shouldUpdate) {
        await this.updateLimitsForAuthStatus();
      }

      const rateLimitStatus = this.rateLimiter.checkLimit();

      if (!rateLimitStatus.allowed) {
        // Log rate limit wait
        logger.info('GitHub API rate limit reached, waiting', {
          retryAfterMs: rateLimitStatus.retryAfterMs,
          remainingTokens: rateLimitStatus.remainingTokens,
          queueLength: this.requestQueue.length,
          resetTime: rateLimitStatus.resetTime
        });

        // Wait for the specified time
        await new Promise(resolve => setTimeout(resolve, rateLimitStatus.retryAfterMs || 1000));
        continue;
      }

      // The queue can be cleared while awaiting the auth refresh.
      if (this.requestQueue.length === 0) break;

      // Keep the request queued until token consumption succeeds.
      this.rateLimiter.consumeToken();
      this.requestQueue.shift()!.resolve(null);
    }
    this.processing = false;
  }

  /**
   * Get current rate limit status
   */
  getStatus(): GitHubRateStatus {
    const baseStatus = this.rateLimiter.getStatus();
    
    return {
      ...baseStatus,
      queueLength: this.requestQueue.length,
      currentLimit: this.isAuthenticated 
        ? GITHUB_API_RATE_LIMITS.AUTHENTICATED_LIMIT 
        : GITHUB_API_RATE_LIMITS.UNAUTHENTICATED_LIMIT,
      rateLimitInfo: this.lastRateLimitInfo
    };
  }

  /**
   * Check if an error is a GitHub rate limit error
   */
  private isGitHubRateLimitError(error: any): boolean {
    return error?.status === 429 || 
           error?.response?.status === 429 ||
           (typeof error?.message === 'string' && error.message.toLowerCase().includes('rate limit'));
  }

  /**
   * Handle GitHub rate limit error response
   */
  private handleGitHubRateLimit(error: any): void {
    let resetTime: Date | undefined;
    let remainingRequests = 0;
    
    // Parse rate limit headers if available
    if (error?.response?.headers) {
      const headers = error.response.headers;
      const resetTimestamp = Number.parseInt(headers['x-ratelimit-reset'] || '0');
      const remaining = Number.parseInt(headers['x-ratelimit-remaining'] || '0');
      const limit = Number.parseInt(headers['x-ratelimit-limit'] || '0');
      
      if (resetTimestamp > 0) {
        resetTime = new Date(resetTimestamp * 1000);
      }
      
      this.lastRateLimitInfo = {
        limit,
        remaining,
        reset: resetTime || new Date(Date.now() + 60 * 60 * 1000), // Default to 1 hour
        used: limit - remaining
      };
      
      remainingRequests = remaining;
    }

    logger.warn('GitHub API rate limit hit from server', {
      remaining: remainingRequests,
      resetTime,
      queueLength: this.requestQueue.length,
      errorMessage: error?.message
    });

    // Log as a security event for monitoring
    SecurityMonitor.logSecurityEvent({
      type: 'RATE_LIMIT_EXCEEDED',
      severity: 'MEDIUM',
      source: 'GitHubRateLimiter.handleGitHubRateLimit',
      details: `GitHub API rate limit exceeded. Remaining: ${remainingRequests}, Queue: ${this.requestQueue.length}`,
      metadata: {
        rateLimitInfo: this.lastRateLimitInfo,
        authenticated: this.isAuthenticated
      }
    });
  }

  /**
   * Log API usage for monitoring and diagnostics
   */
  private logApiUsage(operation: string, result: 'success' | 'error', error?: any): void {
    const status = this.getStatus();
    
    logger.debug('GitHub API usage logged', {
      operation,
      result,
      remainingTokens: status.remainingTokens,
      queueLength: status.queueLength,
      authenticated: this.isAuthenticated,
      error: error?.message
    });

    // Log warning if getting close to rate limits
    if (status.remainingTokens < 100 && this.isAuthenticated) {
      logger.warn('Approaching GitHub API rate limit', {
        operation,
        remainingTokens: status.remainingTokens,
        currentLimit: status.currentLimit,
        recommendation: 'Consider reducing API usage frequency'
      });
    } else if (status.remainingTokens < 10 && !this.isAuthenticated) {
      logger.warn('Approaching GitHub API rate limit (unauthenticated)', {
        operation,
        remainingTokens: status.remainingTokens,
        currentLimit: status.currentLimit,
        recommendation: 'Consider authenticating for higher rate limits'
      });
    }
  }

  /**
   * Clear the request queue (for testing or emergency situations)
   */
  clearQueue(): void {
    const clearedCount = this.requestQueue.length;
    
    // Reject all pending requests
    this.requestQueue.forEach(request => {
      request.reject(new Error('Request queue cleared'));
    });
    
    this.requestQueue = [];
    
    logger.info('GitHub API request queue cleared', { clearedCount });
  }

  /**
   * Reset the rate limiter (for testing)
   */
  reset(): void {
    this.rateLimiter.reset();
    this.clearQueue();
    this.processing = false;
    logger.info('GitHub rate limiter reset');
  }

  /**
   * Dispose of background timers and queued requests.
   */
  dispose(): void {
    if (this.statusCheckInterval) {
      clearInterval(this.statusCheckInterval);
      this.statusCheckInterval = undefined;
    }
    this.clearQueue();
  }
}
