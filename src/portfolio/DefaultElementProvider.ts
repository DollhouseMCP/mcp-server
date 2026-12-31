/**
 * DefaultElementProvider - Populates portfolio with default elements from bundled data
 * 
 * This class handles copying default personas, skills, templates, and other elements
 * from the NPM package or Git repository to the user's portfolio on first run.
 * It ensures users have example content to work with immediately after installation.
 */

import { visitSequentially } from '../utils/visitSequentially.js';
import * as fsSync from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { logger } from '../utils/logger.js';
import { prepareStoredMemory } from '../elements/memories/storedMemoryValues.js';
import { ElementType } from './types.js';
import { UnicodeValidator } from '../security/validators/unicodeValidator.js';
import { SecurityMonitor } from '../security/securityMonitor.js';
import { readFrontmatter } from '../security/readFrontmatter.js';
import { SecureYamlParser } from '../security/secureYamlParser.js';
import { admitStoredCopy } from '../elements/base/definitionAdmission.js';
import type { DefinitionAdmission } from '../elements/base/ElementLoader.js';
import { createExclusiveBytes, IFileOperationsService, isAbsentKindError, directoryExists } from '../services/FileOperationsService.js';
import { ContentValidator } from '../security/contentValidator.js';
import { SECURITY_LIMITS } from '../security/constants.js';
import { acceptedExtensions, ELEMENT_FILE_EXTENSIONS, isBundledElementFilename } from '../storage/elementFileExtensions.js';

const MEMORY_EXTENSIONS = acceptedExtensions(ELEMENT_FILE_EXTENSIONS.memories);

// File operation constants
export const FILE_CONSTANTS = {
  ELEMENT_EXTENSION: '.md',
  YAML_EXTENSION: '.yaml',
  YML_EXTENSION: '.yml',
  JSON_EXTENSION: '.json',
  MAX_FILE_SIZE: 10 * 1024 * 1024, // 10MB max file size for safety
  CHECKSUM_ALGORITHM: 'sha256',
  FILE_PERMISSIONS: 0o644,
  CHUNK_SIZE: 64 * 1024 // 64KB chunks for reading large files
} as const;

// NOTE: fsSync is intentionally kept for synchronous development mode detection at module load time.
// The IS_DEVELOPMENT_MODE check runs during module initialization before async operations are available.
// Bundled hash verification also uses synchronous reads; runtime operations use FileOperationsService.
// Development mode detection
// When running from a git clone, we don't want to auto-load test data
const IS_DEVELOPMENT_MODE = (() => {
  try {
    // Check if we're in a git repository (development mode)
    const gitDir = path.join(process.cwd(), '.git');
    return fsSync.existsSync(gitDir);
  } catch {
    return false;
  }
})();

// Internal constants
const COPY_RETRY_ATTEMPTS = 3;
const COPY_RETRY_DELAY = 100; // ms

export interface DefaultElementProviderConfig {
  admitDefinition: DefinitionAdmission;
  /** Custom data directory paths to search (checked before default paths) */
  customDataPaths?: string[];
  /** Whether to use default search paths after custom paths */
  useDefaultPaths?: boolean;
  /** Whether to load test/example data from repository (default: false in dev mode) */
  loadTestData?: boolean;
  /** FileOperationsService for centralized file operations */
  fileOperations?: IFileOperationsService;
}

// PERFORMANCE: Metadata cache with mtime-based invalidation
interface MetadataCacheEntry {
  metadata: any;
  mtime: number;
  size: number;
}

export class DefaultElementProvider {
  private readonly __dirname: string;
  private static cachedDataDir: string | null = null;
  private static readonly populateInProgress: Map<string, Promise<void>> = new Map();
  private readonly config: DefaultElementProviderConfig;
  private readonly fileOperations?: IFileOperationsService;
  private static logListener?: (level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void;

  static addLogListener(fn: (level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void): () => void {
    this.logListener = fn;
    return () => { this.logListener = undefined; };
  }

  // PERFORMANCE OPTIMIZATION: Cache metadata with file mtime for invalidation
  private static readonly metadataCache: Map<string, MetadataCacheEntry> = new Map();
  private static readonly MAX_CACHE_SIZE = 20; // MEMORY LEAK FIX: Further reduced cache size to prevent accumulation during performance tests

  constructor(config: DefaultElementProviderConfig) {
    if (!config?.admitDefinition) throw new Error('Default definition reader unavailable');
    const __filename = fileURLToPath(import.meta.url);
    this.__dirname = path.dirname(__filename);

    // Store fileOperations service if provided
    this.fileOperations = config?.fileOperations;
    
    // Check environment variable for test data loading
    const envLoadTestData = process.env.DOLLHOUSE_LOAD_TEST_DATA;
    const loadTestDataFromEnv = envLoadTestData === 'true' || envLoadTestData === '1';
    const disableTestDataFromEnv = envLoadTestData === 'false' || envLoadTestData === '0';
    
    // Check if we're in development mode (with respect to FORCE_PRODUCTION_MODE override)
    const isDevMode = (() => {
      // Respect FORCE_PRODUCTION_MODE override first
      if (process.env.FORCE_PRODUCTION_MODE === 'true') {
        return false; // Force production mode
      }
      if (process.env.FORCE_PRODUCTION_MODE === 'false') {
        return true; // Force development mode
      }
      // Fall back to git detection
      return IS_DEVELOPMENT_MODE;
    })();
    
    // Determine loadTestData value
    let computedLoadTestData: boolean;
    if (loadTestDataFromEnv) {
      // Environment explicitly enables test data
      computedLoadTestData = true;
    } else if (disableTestDataFromEnv) {
      // Environment explicitly disables test data
      computedLoadTestData = false;
    } else {
      // Default logic: enable in production, disable in development unless config overrides
      computedLoadTestData = !isDevMode && (config?.loadTestData ?? true);
    }
    
    this.config = {
      useDefaultPaths: true,
      ...config,
      // Apply final loadTestData logic - environment variables and development mode take precedence
      loadTestData: computedLoadTestData
    };
    
    if (isDevMode && !this.config.loadTestData) {
      logger.info('[DefaultElementProvider] Development mode detected - test data loading disabled');
      logger.info('[DefaultElementProvider] To enable test data, set DOLLHOUSE_LOAD_TEST_DATA=true');
    }

    // Register bundled element hashes with ContentValidator so verified bundled
    // content does not trigger false-positive CRITICAL injection alerts at startup.
    this.registerBundledHashes();
  }

  /**
   * Read data/HASHES.json (shipped with the npm package) and register each
   * SHA-256 hash with ContentValidator as trusted bundled content.
   *
   * Only files whose on-disk hash matches the manifest entry are registered —
   * any post-install modification breaks the hash and revokes trust automatically.
   */
  private registerBundledHashes(): void {
    try {
      const dataDir = path.join(this.__dirname, '..', '..', 'data');
      const raw = fsSync.readFileSync(path.join(dataDir, 'HASHES.json'), 'utf-8');
      const manifest: { files: Record<string, string> } = JSON.parse(raw);
      let registered = 0;

      for (const [relPath, expectedHash] of Object.entries(manifest.files)) {
        const fullPath = path.join(dataDir, relPath);
        try {
          const content = fsSync.readFileSync(fullPath);
          const actualHash = createHash('sha256').update(content).digest('hex');
          if (actualHash === expectedHash) {
            ContentValidator.registerBundledHash(expectedHash);
            registered++;
          } else {
            logger.warn(`[DefaultElementProvider] Bundled file hash mismatch — treating as untrusted: ${relPath}`);
          }
        } catch {
          // File missing from this build's data/ — skip silently
        }
      }

      logger.debug(`[DefaultElementProvider] Registered ${registered} verified bundled element hashes`);
    } catch {
      // HASHES.json missing (older install, dev mode, or stripped package) — degrade gracefully
      logger.debug('[DefaultElementProvider] data/HASHES.json not found — bundled element trust skipped');
    }
  }
  
  /**
   * Get the current loadTestData configuration value
   * @returns Whether test data loading is enabled
   */
  public get isTestDataLoadingEnabled(): boolean {
    return this.config.loadTestData ?? false;
  }
  
  /**
   * Get whether the system is in development mode
   * @returns Whether running in development mode
   */
  public get isDevelopmentMode(): boolean {
    return IS_DEVELOPMENT_MODE;
  }

  // ===== HELPER METHODS FOR FILE OPERATIONS =====
  // These methods provide backward compatibility when fileOperations is not injected
  // and centralize all file system calls through FileOperationsService when available

  private async statFile(filePath: string): Promise<fsSync.Stats> {
    if (this.fileOperations) {
      return this.fileOperations.stat(filePath);
    }
    // Fallback: import fs/promises dynamically for backward compatibility
    const { promises: fs } = await import('node:fs');
    return fs.stat(filePath);
  }

  private async listDir(dirPath: string): Promise<string[]> {
    if (this.fileOperations) {
      return this.fileOperations.listDirectory(dirPath);
    }
    const { promises: fs } = await import('node:fs');
    return fs.readdir(dirPath);
  }

  private async fileExists(filePath: string): Promise<boolean> {
    if (this.fileOperations) {
      return this.fileOperations.exists(filePath);
    }
    const { promises: fs } = await import('node:fs');
    try {
      await fs.access(filePath);
      return true;
    } catch (error) {
      if (isAbsentKindError(error)) return false;
      throw error;
    }
  }

  private async makeDirectory(dirPath: string): Promise<void> {
    if (this.fileOperations) {
      return this.fileOperations.createDirectory(dirPath);
    }
    const { promises: fs } = await import('node:fs');
    await fs.mkdir(dirPath, { recursive: true });
  }

  private async copyFileOp(sourcePath: string, bytes: Buffer, destPath: string, created: () => void): Promise<void> {
    if (!this.fileOperations) return createExclusiveBytes(destPath, bytes, created);
    try {
      await this.fileOperations.createExclusiveBytes(destPath, bytes, created);
      SecurityMonitor.logSecurityEvent({
        type: 'FILE_WRITTEN', severity: 'LOW', source: 'DefaultElementProvider.copyFileOp',
        details: `File copied: ${path.basename(sourcePath)} -> ${path.basename(destPath)}`,
      });
    } catch (error) {
      logger.error(`Failed to copy file from ${sourcePath} to ${destPath}`, error);
      throw error;
    }
  }

  private async chmodFile(filePath: string, mode: number): Promise<void> {
    if (this.fileOperations) {
      return this.fileOperations.chmod(filePath, mode, {
        source: 'DefaultElementProvider.chmodFile'
      });
    }
    const { promises: fs } = await import('node:fs');
    await fs.chmod(filePath, mode);
  }

  private async deleteFileOp(filePath: string): Promise<void> {
    if (this.fileOperations) {
      return this.fileOperations.deleteFile(filePath, undefined, {
        source: 'DefaultElementProvider.deleteFileOp'
      });
    }
    const { promises: fs } = await import('node:fs');
    await fs.unlink(filePath);
  }

  private async readFileContent(filePath: string): Promise<string> {
    if (this.fileOperations) {
      return this.fileOperations.readFile(filePath, {
        source: 'DefaultElementProvider.readFileContent'
      });
    }
    const { promises: fs } = await import('node:fs');
    return fs.readFile(filePath, 'utf-8');
  }

  // ===== END HELPER METHODS =====

  /**
   * Search paths for bundled data directory
   * Ordered by priority - custom paths first, then development/git, then NPM locations
   */
  private get dataSearchPaths(): string[] {
    const paths: string[] = [];
    
    // Add custom paths first (highest priority)
    if (this.config.customDataPaths) {
      paths.push(...this.config.customDataPaths);
    }
    
    // Add default paths if enabled
    if (this.config.useDefaultPaths !== false) {
      // Skip development/repository data paths unless test data loading is enabled
      if (this.config.loadTestData) {
        // Development/Git installation (relative to this file)
        paths.push(
          path.join(this.__dirname, '../../data'),
          path.join(this.__dirname, '../../../data'),
          // Current working directory (last resort)
          path.join(process.cwd(), 'data')
        );
      }
      
      // Always include NPM installation paths (these would have production data)
      paths.push(
        // NPM installations - macOS Homebrew
        '/opt/homebrew/lib/node_modules/@dollhousemcp/mcp-server/data',
        
        // NPM installations - standard Unix/Linux
        '/usr/local/lib/node_modules/@dollhousemcp/mcp-server/data',
        '/usr/lib/node_modules/@dollhousemcp/mcp-server/data',
        
        // NPM installations - Windows
        String.raw`C:\Program Files\nodejs\node_modules\@dollhousemcp\mcp-server\data`,
        String.raw`C:\Program Files (x86)\nodejs\node_modules\@dollhousemcp\mcp-server\data`,
        
        // NPM installations - Windows with nvm
        path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@dollhousemcp', 'mcp-server', 'data')
      );
    }
    
    return paths;
  }
  
  /**
   * Find the bundled data directory by checking each search path
   * Uses concurrent probes for better performance and caches the result
   */
  private async findDataDirectory(): Promise<string | null> {
    // Return cached value if available
    if (DefaultElementProvider.cachedDataDir !== null) {
      return DefaultElementProvider.cachedDataDir;
    }
    
    const candidates = this.dataSearchPaths;
    const results = await Promise.all(candidates.map(searchPath => this.inspectDataDirectory(searchPath)));

    // Find the first successful result
    for (const result of results) {
      if (result !== null) {
        logger.info(`[DefaultElementProvider] Found data directory at: ${result}`);
        // Cache the result
        DefaultElementProvider.cachedDataDir = result;
        return result;
      }
    }
    
    logger.warn('[DefaultElementProvider] No bundled data directory found in any search path');
    return null;
  }
  
  private async inspectDataDirectory(candidate: string): Promise<string | null> {
    let directory = candidate;
    try {
      if (!(await this.statFile(candidate)).isDirectory()) return null;
      directory = path.join(candidate, 'personas');
      const hasPersonas = await this.holdsElementKind(directory);
      directory = path.join(candidate, 'skills');
      const hasSkills = await this.holdsElementKind(directory);
      return hasPersonas || hasSkills ? candidate : null;
    } catch (error) {
      this.reportDataDirectoryFailure(candidate, directory, error);
      return null;
    }
  }

  /**
   * Each kind is probed on its own: a stray file named after a kind (ENOTDIR) only means this
   * candidate does not hold that kind; any other failure still rejects the candidate.
   */
  private async holdsElementKind(directory: string): Promise<boolean> {
    try {
      return await this.directoryExists(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOTDIR') return false;
      throw error;
    }
  }

  private reportDataDirectoryFailure(candidate: string, directory: string, error: unknown): void {
    // A candidate probe: a missing or non-directory candidate is simply not a data directory.
    if (isAbsentKindError(error)) return;
    logger.warn('[DefaultElementProvider] Cannot inspect bundled data candidate', {
      candidate, directory, code: (error as NodeJS.ErrnoException)?.code,
      error: error instanceof Error ? error.name : typeof error,
    });
  }

  /**
   * Helper to check if a directory exists
   */
  private async directoryExists(dirPath: string): Promise<boolean> {
    if (this.fileOperations) return this.fileOperations.directoryExists(dirPath);
    return directoryExists(dirPath, filePath => this.statFile(filePath));
  }

  /**
   * Validate file path to prevent path traversal attacks
   * SECURITY FIX: Added file path validation to prevent directory traversal
   * Previously: File paths were used without validation, allowing potential ../../../ attacks
   * Now: Strict validation ensures paths stay within allowed directories
   * @param filePath The file path to validate
   * @param allowedBasePaths Array of allowed base paths (optional)
   * @returns true if path is safe, false otherwise
   */
  private validateFilePath(filePath: string, allowedBasePaths?: string[]): boolean {
    try {
      // SECURITY: Normalize path to prevent traversal attempts
      const normalizedPath = path.normalize(filePath);
      
      // SECURITY: Reject paths containing traversal patterns
      if (normalizedPath.includes('..')) {
        logger.warn(`[DefaultElementProvider] Path traversal attempt blocked: ${filePath}`);
        return false;
      }
      
      // SECURITY: Check for home directory expansion attempts, but allow Windows 8.3 short path names
      // Windows short path names use ~ followed by a digit (e.g., RUNNER~1), which should be allowed
      // Only block ~ followed by / or \ (home directory expansion patterns)
      if (normalizedPath.includes('~/') || normalizedPath.includes('~\\')) {
        logger.warn(`[DefaultElementProvider] Home directory expansion attempt blocked: ${filePath}`);
        return false;
      }
      
      // SECURITY: Reject absolute paths outside allowed directories
      if (path.isAbsolute(normalizedPath) && allowedBasePaths) {
        const isAllowed = allowedBasePaths.some(basePath => {
          const normalizedBase = path.normalize(basePath);
          return normalizedPath.startsWith(normalizedBase);
        });
        
        if (!isAllowed) {
          logger.warn(`[DefaultElementProvider] Absolute path outside allowed directories: ${filePath}`);
          return false;
        }
      }
      
      // SECURITY: Reject null bytes and other dangerous characters
      if (normalizedPath.includes('\0') || normalizedPath.includes('\x00')) { // NOSONAR - Null byte detection for security
        logger.warn(`[DefaultElementProvider] Null byte in path blocked: ${filePath}`);
        return false;
      }
      
      return true;
    } catch (error) {
      logger.warn(`[DefaultElementProvider] Path validation error: ${error}`);
      return false;
    }
  }

  /**
   * Read metadata from YAML frontmatter only (never reads content body)
   * Uses reusable chunks to extract frontmatter up to the parser limit
   * @param filePath Path to the file to read metadata from
   * @returns Parsed metadata, undefined if absent, or null if unavailable
   */
  // PERFORMANCE OPTIMIZATION: Reusable buffer pool to reduce allocations
  private static readonly bufferPool: Buffer[] = [];
  private static readonly MAX_POOL_SIZE = 20; // MEMORY LEAK FIX: Reduced buffer pool size to match cache size for consistent memory management
  private static bufferPoolStats = { hits: 0, misses: 0, created: 0 };
  
  private getBuffer(): Buffer {
    // PERFORMANCE: Track buffer pool usage for optimization monitoring
    let buffer = DefaultElementProvider.bufferPool.pop();
    if (buffer) {
      DefaultElementProvider.bufferPoolStats.hits++;
      return buffer;
    } else {
      DefaultElementProvider.bufferPoolStats.misses++;
      DefaultElementProvider.bufferPoolStats.created++;
      buffer = Buffer.alloc(4096);
      logger.debug(`[DefaultElementProvider] Created new buffer (pool empty), total created: ${DefaultElementProvider.bufferPoolStats.created}`);
      return buffer;
    }
  }
  
  private releaseBuffer(buffer: Buffer): void {
    // CRITICAL FIX: Always attempt to return buffer to pool for reuse
    if (DefaultElementProvider.bufferPool.length < DefaultElementProvider.MAX_POOL_SIZE) {
      buffer.fill(0); // SECURITY: Clear buffer before reuse to prevent data leakage
      DefaultElementProvider.bufferPool.push(buffer);
    } else {
      // PERFORMANCE: If pool is full, clear the buffer to help GC
      buffer.fill(0);
      logger.debug('[DefaultElementProvider] Buffer pool full, discarding buffer');
    }
  }

  /**
   * Clean up buffer pool and cache to free memory
   * PERFORMANCE FIX: Added cleanup method to prevent memory leaks
   * This should be called during application shutdown or periodic cleanup
   */
  public static cleanup(): void {
    // Clear buffer pool
    DefaultElementProvider.bufferPool.length = 0;
    
    // Clear metadata cache
    DefaultElementProvider.metadataCache.clear();
    
    // Clear cached data directory
    DefaultElementProvider.cachedDataDir = null;
    
    // Clear population promises
    DefaultElementProvider.populateInProgress.clear();
    
    logger.info('[DefaultElementProvider] Memory cleanup completed', {
      bufferStats: DefaultElementProvider.bufferPoolStats,
      cacheCleared: true
    });
    
    // Reset stats
    DefaultElementProvider.bufferPoolStats = { hits: 0, misses: 0, created: 0 };
  }

  /**
   * Get performance statistics for monitoring
   * PERFORMANCE MONITORING: Added statistics method for performance tracking
   * This provides insights into buffer pool efficiency and cache performance
   * @returns Object containing performance metrics
   */
  public static getPerformanceStats(): {
    bufferPool: {
      hits: number;
      misses: number; 
      created: number;
      hitRate: number;
      poolSize: number;
      maxPoolSize: number;
    };
    metadataCache: {
      size: number;
      maxSize: number;
    };
  } {
    const bufferHits = DefaultElementProvider.bufferPoolStats.hits;
    const bufferMisses = DefaultElementProvider.bufferPoolStats.misses;
    const totalRequests = bufferHits + bufferMisses;

    return {
      bufferPool: {
        hits: bufferHits,
        misses: bufferMisses,
        created: DefaultElementProvider.bufferPoolStats.created,
        hitRate: totalRequests > 0 ? bufferHits / totalRequests : 0,
        poolSize: DefaultElementProvider.bufferPool.length,
        maxPoolSize: DefaultElementProvider.MAX_POOL_SIZE
      },
      metadataCache: {
        size: DefaultElementProvider.metadataCache.size,
        maxSize: DefaultElementProvider.MAX_CACHE_SIZE
      }
    };
  }

  /**
   * Read YAML frontmatter metadata up to the parser limit
   *
   * SECURITY NOTE (Issue #1228): This method MUST use validateContent: true when calling
   * SecureYamlParser.parse() to ensure Unicode security validation runs. Setting validateContent
   * to false would disable ALL content validation including zero-width character detection,
   * creating a security bypass vulnerability.
   *
   * @param filePath - Absolute path to the file to read
   * @param retries - Number of retries for transient failures (default: 2)
   * @returns Parsed metadata, undefined if absent, or null if unavailable
   */
  private async readMetadataOnly(filePath: string, retries = 2): Promise<any> {
    // PERFORMANCE: Check cache first before reading file
    try {
      const stats = await this.statFile(filePath);
      const cacheKey = filePath;
      const cached = DefaultElementProvider.metadataCache.get(cacheKey);

      // Return cached metadata if file hasn't changed
      // CRITICAL FIX: Use integer mtime comparison to avoid floating-point precision issues
      if (cached && Math.floor(cached.mtime) === Math.floor(stats.mtimeMs) && cached.size === stats.size) {
        logger.debug(`[DefaultElementProvider] Cache hit for ${filePath}`);
        return cached.metadata;
      }
    } catch {
      // File doesn't exist, proceed with normal flow
    }
    
    try {
      // Read in pooled chunks without loading the full content body.
      const { promises: fs } = await import('node:fs');
      const fd = await fs.open(filePath, 'r');
      // PERFORMANCE: Use buffer pool instead of allocating new buffer each time
      const buffer = this.getBuffer();
      
      try {
        const frontmatter = await readFrontmatter(fd, buffer);
        if (frontmatter === null || (frontmatter === undefined && !MEMORY_EXTENSIONS.includes(path.extname(filePath)))) {
          return frontmatter;
        }

        try {
          // Keep content validation enabled for both raw YAML and framed metadata (#1228).
          const metadata = frontmatter === undefined
            ? await this.readRawYamlMetadata(fd)
            : SecureYamlParser.parse(`---\n${frontmatter}\n---`, {
              validateContent: true,
              validateFields: false,
            }).data;
          
          // PERFORMANCE: Cache the metadata with file stats for future reads
          if (typeof metadata === 'object' && metadata !== null) {
            await this.cacheMetadata(filePath, metadata);
            return metadata;
          }
          return null;
        } catch (yamlError) {
          // Invalid YAML, return null
          // ENHANCEMENT: Include error type for better debugging
          const yamlErrorType = (yamlError as any)?.constructor?.name || 'YAMLError';
          logger.debug(`[DefaultElementProvider] Invalid YAML in ${filePath}: ${yamlErrorType} - ${yamlError}`);
          return null;
        }
      } finally {
        // CRITICAL FIX: Ensure file descriptor is closed and buffer is released in ALL paths
        try {
          await fd.close();
        } catch (closeError) {
          logger.debug(`[DefaultElementProvider] Error closing file descriptor for ${filePath}: ${closeError}`);
        }
        // PERFORMANCE: Return buffer to pool for reuse
        this.releaseBuffer(buffer);
      }
    } catch (error: any) {
      // ENHANCEMENT: Include error type in debug logs for better debugging
      const errorType = error?.constructor?.name || 'UnknownError';
      const errorCode = error?.code || 'NO_CODE';
      
      // RELIABILITY: Add retry logic for transient failures
      if (retries > 0 && (errorCode === 'EBUSY' || errorCode === 'EAGAIN')) {
        logger.debug(`[DefaultElementProvider] Retrying read for ${filePath} after ${errorType}:${errorCode}`);
        await new Promise(resolve => setTimeout(resolve, 50)); // Brief delay before retry
        return this.readMetadataOnly(filePath, retries - 1);
      }
      
      logger.debug(`[DefaultElementProvider] Could not read metadata from ${filePath}: ${errorType}:${errorCode} - ${error?.message || error}`);
      return null;
    }
  }

  private async readRawYamlMetadata(file: FileHandle): Promise<Record<string, unknown> | null> {
    const bytes = Buffer.alloc(SECURITY_LIMITS.MAX_YAML_LENGTH + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) {
        return SecureYamlParser.parseRawYaml(bytes.toString('utf8', 0, length));
      }
      length += bytesRead;
    }
    return null;
  }

  private async cacheMetadata(filePath: string, metadata: object): Promise<void> {
    try {
      const stats = await this.statFile(filePath);
      const cacheEntry: MetadataCacheEntry = {
        metadata,
        mtime: stats.mtimeMs,
        size: stats.size
      };

      // CRITICAL MEMORY LEAK FIX: More aggressive cache management to prevent unbounded growth
      // Check if this entry already exists and just update it instead of adding new
      if (DefaultElementProvider.metadataCache.has(filePath)) {
        // Update existing entry - no eviction needed
        DefaultElementProvider.metadataCache.set(filePath, cacheEntry);
        logger.debug(`[DefaultElementProvider] Updated existing cache entry for ${filePath}`);
      } else {
        // New entry - check if we need to evict first
        // Use > instead of >= to ensure we never exceed MAX_CACHE_SIZE
        if (DefaultElementProvider.metadataCache.size >= DefaultElementProvider.MAX_CACHE_SIZE) {
          // More aggressive eviction: remove enough entries to stay well under limit
          const entriesToEvict = Math.max(1, Math.floor(DefaultElementProvider.MAX_CACHE_SIZE * 0.4));
          const keysToEvict = Array.from(DefaultElementProvider.metadataCache.keys()).slice(0, entriesToEvict);
          for (const key of keysToEvict) {
            DefaultElementProvider.metadataCache.delete(key);
          }
          logger.debug(`[DefaultElementProvider] Evicted ${keysToEvict.length} cache entries to manage memory (cache size was ${DefaultElementProvider.metadataCache.size + keysToEvict.length})`);
        }

        DefaultElementProvider.metadataCache.set(filePath, cacheEntry);
        logger.debug(`[DefaultElementProvider] Added new cache entry for ${filePath} (cache size now: ${DefaultElementProvider.metadataCache.size})`);
      }
    } catch {
      // Ignore cache errors, return metadata anyway
    }
  }

  /**
   * Check if a file is a DollhouseMCP test element based on metadata
   * This replaces filename pattern detection with accurate metadata-based detection
   * @param filePath Path to the file to check
   * @returns Whether the file is a test element, or null if metadata is unavailable
   */
  private async isDollhouseMCPTestElement(filePath: string): Promise<boolean | null> {
    try {
      const metadata = await this.readMetadataOnly(filePath);
      return metadata === null ? null : metadata?._dollhouseMCPTest === true || metadata?.metadata?._dollhouseMCPTest === true;
    } catch {
      // Error inspection or diagnostics in the reader can still reject; admission stays closed.
      return null;
    }
  }

  /**
   * Detect if we're in a production environment by checking for production indicators
   * Uses a confidence-based approach requiring multiple indicators for better accuracy
   * @returns true if this appears to be a production environment
   */
  private isProductionEnvironment(): boolean {
    // Allow tests to explicitly override production mode detection
    if (process.env.FORCE_PRODUCTION_MODE === 'true') {
      return true;
    }
    if (process.env.FORCE_PRODUCTION_MODE === 'false') {
      return false;
    }
    
    // Weighted indicators for production detection
    const indicators = {
      // Strong indicators (weight: 2)
      hasUserHomeDir: (process.env.HOME && (process.env.HOME.includes('/Users/') || process.env.HOME.includes('/home/'))) || 
                      !!process.env.USERPROFILE,
      isProductionNode: process.env.NODE_ENV === 'production',
      notInTestDir: (() => {
        const cwd = process.cwd().toLowerCase();
        // Normalize path separators for cross-platform checking (Windows uses \ but checks use /)
        const normalizedCwd = cwd.replaceAll('\\', '/');
        return !normalizedCwd.includes('/test') && 
               !normalizedCwd.includes('/__tests__') && 
               !normalizedCwd.includes('/temp') &&
               !normalizedCwd.includes('/dist/test');
      })(),
      
      // Moderate indicators (weight: 1)
      notInCI: !process.env.CI,
      noTestEnv: process.env.NODE_ENV !== 'test',
      noDevEnv: process.env.NODE_ENV !== 'development',
    };
    
    // Calculate weighted score
    let score = 0;
    if (indicators.hasUserHomeDir) score += 2;
    if (indicators.isProductionNode) score += 2;
    if (indicators.notInTestDir) score += 2;
    if (indicators.notInCI) score += 1;
    if (indicators.noTestEnv) score += 1;
    if (indicators.noDevEnv) score += 1;
    
    // Log detection details for debugging
    const activeIndicators = Object.entries(indicators)
      .filter(([_, value]) => value)
      .map(([key]) => key);
    
    // TYPESCRIPT FIX: Removed logger.isDebugEnabled() check as this method doesn't exist on MCPLogger
    // The logger already handles debug level internally, so we can call debug() directly
    if (score >= 3) {
      logger.debug(
        '[DefaultElementProvider] Production environment detected',
        { score, activeIndicators, forceMode: 'not set' }
      );
    }
    
    // Require a score of at least 3 for production detection (more confident)
    // This prevents false positives in edge cases while maintaining security
    return score >= 3;
  }
  
  private async shouldBlockTestElement(sourcePath: string, filename: string, elementType: string): Promise<boolean> {
    // Production safety check: Block DollhouseMCP test elements in production environments
    // Skip this check if loadTestData is explicitly enabled (for testing scenarios)
    if (!this.config.loadTestData && this.isProductionEnvironment()) {
      const isDollhouseTest = await this.isDollhouseMCPTestElement(sourcePath);

      if (isDollhouseTest === null) {
        logger.warn('[DefaultElementProvider] Skipping file because metadata is unavailable');
        return true;
      }

      if (isDollhouseTest) {
        logger.warn(
          `[DefaultElementProvider] SECURITY: Blocking DollhouseMCP test element in production: ${filename}`,
          {
            file: filename,
            reason: 'DollhouseMCP test element detected in production environment',
            elementType
          }
        );

        // Log security event for blocked test data
        SecurityMonitor.logSecurityEvent({
          type: 'TEST_DATA_BLOCKED',
          severity: 'MEDIUM',
          source: 'DefaultElementProvider.copyElementFiles',
          details: `Blocked DollhouseMCP test element in production: ${filename}`,
          metadata: {
            filename,
            elementType,
            reason: 'DollhouseMCP test element detected in production environment',
            detectionMethod: 'metadata-based'
          }
        });

        return true;
      }
    }

    return false;
  }

  /**
   * Copy all files from source directory to destination directory
   * Skips files that already exist to preserve user modifications
   */
  private async copyElementFiles(sourceDir: string, destDir: string, elementType: ElementType): Promise<number> {
    let copiedCount = 0;
    
    
    try {
      // Ensure destination directory exists
      await this.makeDirectory(destDir);

      // Read source directory
      const files = await this.listDir(sourceDir);
      
      
      await visitSequentially(files.values(), async file => {
        
        if (!isBundledElementFilename(file, elementType)) {
          return;
        }
        
        // Normalize filename for security
        const normalizedFile = UnicodeValidator.normalize(file);
        if (!normalizedFile.isValid) {
          logger.warn(`[DefaultElementProvider] Skipping file with invalid Unicode: ${file}`);
          return;
        }

        const sourcePath = path.join(sourceDir, normalizedFile.normalizedContent);
        const destPath = path.join(destDir, normalizedFile.normalizedContent);
        
        
        // SECURITY FIX: Validate file paths to prevent path traversal attacks
        // This prevents malicious files from escaping the intended directory structure
        const sourceValid = this.validateFilePath(sourcePath, [sourceDir]);
        const destValid = this.validateFilePath(destPath, [destDir]);
        
        if (!sourceValid || !destValid) {
          logger.warn(
            `[DefaultElementProvider] Skipping file with invalid path: ${normalizedFile.normalizedContent}`,
            { sourcePath, destPath, elementType }
          );
          return;
        }
        
        if (await this.shouldBlockTestElement(sourcePath, normalizedFile.normalizedContent, elementType)) return;

        // Check if destination file already exists
        // Destination probe failures must propagate so unreadable files cannot be overwritten.
        const destExists = await this.fileExists(destPath);
        if (destExists) {
          logger.debug(`[DefaultElementProvider] Skipping existing file: ${normalizedFile.normalizedContent}`);
          return;
        }
        
        try {
          // Validate source file before copying
          const sourceStats = await this.statFile(sourcePath);

          // Check file size limit
          if (sourceStats.size > FILE_CONSTANTS.MAX_FILE_SIZE) {
            logger.warn(
              `[DefaultElementProvider] Skipping oversized file ${normalizedFile.normalizedContent}: ` +
              `${sourceStats.size} bytes (max: ${FILE_CONSTANTS.MAX_FILE_SIZE} bytes)`,
              { 
                file: normalizedFile.normalizedContent, 
                size: sourceStats.size,
                maxSize: FILE_CONSTANTS.MAX_FILE_SIZE,
                elementType 
              }
            );
            return;
          }
          
          // Copy the file with verification
          
          await this.copyFileWithVerification(sourcePath, destPath, elementType, normalizedFile.normalizedContent);
          copiedCount++;
          
          logger.debug(`[DefaultElementProvider] Copied ${elementType}: ${normalizedFile.normalizedContent}`);
          
          // Log security event for each file copied
          SecurityMonitor.logSecurityEvent({
            type: 'FILE_COPIED',
            severity: 'LOW',
            source: 'DefaultElementProvider.copyElementFiles',
            details: `Copied default ${elementType} file: ${normalizedFile.normalizedContent}`,
            metadata: {
              sourcePath,
              destPath,
              elementType,
              fileSize: (await this.statFile(destPath)).size
            }
          });
        } catch (error) {
          const err = error as Error;
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
          logger.error(
            `[DefaultElementProvider] Failed to copy ${normalizedFile.normalizedContent}`,
            { 
              error: err.message,
              stack: err.stack,
              sourcePath,
              destPath,
              elementType
            }
          );
          // Continue with other files instead of failing completely
        }
      });
      
      if (copiedCount > 0) {
        logger.info(`[DefaultElementProvider] Copied ${copiedCount} ${elementType} file(s)`);
      }
      
    } catch (error) {
      logger.error(`[DefaultElementProvider] Error copying ${elementType} files:`, error);
    }
    
    return copiedCount;
  }
  
  /**
   * Calculate checksum of a file for integrity verification
   * @param filePath Path to the file
   * @returns Hex-encoded checksum
   */
  private async calculateChecksum(filePath: string): Promise<string> {
    const hash = createHash(FILE_CONSTANTS.CHECKSUM_ALGORITHM);
    // NOTE: Using direct fs.open for chunked/streaming file read.
    // FileOperationsService doesn't support file handles for chunked reading.
    // This is intentionally kept as a direct fs call for memory-efficient
    // checksum calculation on potentially large files.
    const { promises: fs } = await import('node:fs');
    const stream = await fs.open(filePath, 'r');

    try {
      const buffer = Buffer.alloc(FILE_CONSTANTS.CHUNK_SIZE);
      const chunks: AsyncIterable<Buffer> = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            const { bytesRead } = await stream.read(buffer, 0, FILE_CONSTANTS.CHUNK_SIZE);
            return { done: bytesRead === 0, value: buffer.subarray(0, bytesRead) };
          },
        }),
      };
      for await (const chunk of chunks) {
        hash.update(chunk);
      }

      return hash.digest('hex');
    } finally {
      await stream.close();
    }
  }

  /**
   * Copy file with integrity verification and retry logic
   * @param sourcePath Source file path
   * @param destPath Destination file path
   * @throws Error if copy fails after all retry attempts
   */
  private async readSnapshot(source: string): Promise<Buffer> {
    const { promises: fs } = await import('node:fs');
    const handle = await fs.open(source, 'r');
    try {
      const { size } = await handle.stat();
      if (size > FILE_CONSTANTS.MAX_FILE_SIZE) throw new Error('Default file exceeds size limit');
      const bytes = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== size) throw new Error('Default file size changed during read');
      return bytes.subarray(0, size);
    } finally {
      await handle.close();
    }
  }

  private async verifySnapshot(snapshot: { bytes: Buffer; checksum: string }, destPath: string): Promise<void> {
    const destStats = await this.statFile(destPath);
    if (snapshot.bytes.length !== destStats.size) {
      throw new Error(`Size mismatch after copy - source: ${snapshot.bytes.length} bytes, destination: ${destStats.size} bytes`);
    }
    const destChecksum = await this.calculateChecksum(destPath);
    if (snapshot.checksum !== destChecksum) {
      throw new Error(`Checksum mismatch after copy - source: ${snapshot.checksum}, destination: ${destChecksum}`);
    }
  }

  private async copyFileWithVerification(sourcePath: string, destPath: string, type: ElementType, reference: string): Promise<void> {
    const outcome: { copied: boolean; lastError: Error | null } = { copied: false, lastError: null };
    const admit = this.config.admitDefinition;
    let snapshot: { bytes: Buffer; checksum: string } | undefined;
    const attempts = Array.from({ length: COPY_RETRY_ATTEMPTS }, (_, index) => index + 1);
    await visitSequentially(attempts.values(), async attempt => {
      if (outcome.copied) return;
      let created = false;
      let checking = false;
      try {
        if (!snapshot) {
          const original = await this.readSnapshot(sourcePath);
          checking = true;
          const bytes = defaultSourceBytes(type, original);
          await admitStoredCopy(admit, type, bytes.toString(), reference);
          snapshot = { bytes, checksum: createHash(FILE_CONSTANTS.CHECKSUM_ALGORITHM).update(bytes).digest('hex') };
          checking = false;
        }
        await this.copyFileOp(sourcePath, snapshot.bytes, destPath, () => { created = true; });
        await this.verifySnapshot(snapshot, destPath);

        // Set proper permissions
        try {
          await this.chmodFile(destPath, FILE_CONSTANTS.FILE_PERMISSIONS);
        } catch (error) {
          logger.debug(
            `[DefaultElementProvider] Could not set permissions on ${destPath}: ${error}`,
            { sourcePath, destPath, attempt }
          );
        }

        // Success - file copied and verified
        logger.debug(
          `[DefaultElementProvider] Successfully copied and verified: ${path.basename(sourcePath)}`,
          { size: snapshot.bytes.length, checksum: snapshot.checksum.substring(0, 8) }
        );
        outcome.copied = true;
        return;

      } catch (error) {
        if (checking || (snapshot && !created && (error as NodeJS.ErrnoException).code === 'EEXIST')) throw error;
        outcome.lastError = error as Error;

        if (created) {
          try {
            await this.deleteFileOp(destPath);
          } catch {
            // Ignore cleanup errors
          }
        }

        if (attempt < COPY_RETRY_ATTEMPTS) {
          logger.debug(
            `[DefaultElementProvider] Copy attempt ${attempt} failed, retrying...`,
            { error: outcome.lastError.message, sourcePath, destPath }
          );
          await new Promise(resolve => setTimeout(resolve, COPY_RETRY_DELAY * attempt));
        }
      }
    });
    if (outcome.copied) return;
    
    // All attempts failed
    throw new Error(
      `Failed to copy ${path.basename(sourcePath)} after ${COPY_RETRY_ATTEMPTS} attempts: ` +
      `${outcome.lastError?.message || 'Unknown error'}`
    );
  }
  
  /**
   * Populate the portfolio with default elements from bundled data
   * This is called during portfolio initialization for new installations
   * Protected against concurrent calls to prevent race conditions
   */
  public async populateDefaults(portfolioBaseDir: string): Promise<void> {
    // Check if population is already in progress for this portfolio
    const existingPopulation = DefaultElementProvider.populateInProgress.get(portfolioBaseDir);
    if (existingPopulation) {
      logger.debug(
        '[DefaultElementProvider] Population already in progress for portfolio, waiting...',
        { portfolioBaseDir }
      );
      return existingPopulation;
    }
    
    // Create new population promise
    const populationPromise = this.performPopulation(portfolioBaseDir)
      .finally(() => {
        // Clean up when done
        DefaultElementProvider.populateInProgress.delete(portfolioBaseDir);
      });
    
    DefaultElementProvider.populateInProgress.set(portfolioBaseDir, populationPromise);
    return populationPromise;
  }
  
  /**
   * Perform the actual population of default elements
   * @param portfolioBaseDir Base directory of the portfolio
   */
  private async performPopulation(portfolioBaseDir: string): Promise<void> {
    // Check if test data loading is disabled
    // Note: This check is needed even though constructor sets config, because
    // config can be overridden after construction
    
    // Use production environment detection that respects FORCE_PRODUCTION_MODE
    const isDevelopmentMode = !this.isProductionEnvironment();
    
    if (isDevelopmentMode && !this.config.loadTestData) {
      logger.info(
        '[DefaultElementProvider] Skipping default element population in development mode',
        { 
          portfolioBaseDir,
          reason: 'Test data loading disabled',
          enableWith: 'Set DOLLHOUSE_LOAD_TEST_DATA=true to enable'
        }
      );
      return;
    }
    
    logger.info(
      '[DefaultElementProvider] Starting default element population',
      { portfolioBaseDir }
    );
    
    // Log security event for portfolio initialization
    SecurityMonitor.logSecurityEvent({
      type: 'PORTFOLIO_INITIALIZATION',
      severity: 'LOW',
      source: 'DefaultElementProvider.performPopulation',
      details: `Starting default element population for portfolio: ${portfolioBaseDir}`
    });
    
    // Find the bundled data directory
    const dataDir = await this.findDataDirectory();
    if (!dataDir) {
      logger.warn(
        '[DefaultElementProvider] No bundled data directory found - portfolio will start empty',
        { 
          searchPaths: this.dataSearchPaths.slice(0, 3), // Log first few paths for debugging
          cwd: process.cwd(),
          dirname: this.__dirname
        }
      );
      return;
    }
    
    // Track total files copied
    let totalCopied = 0;
    const copiedCounts: Record<string, number> = {};
    
    // Copy each element type - directories now match enum values (all plural)
    await visitSequentially(Object.values(ElementType).values(), async elementType => {
      const sourceDir = path.join(dataDir, elementType);
      const destDir = path.join(portfolioBaseDir, elementType);

      try {
        // Bundled sources are optional: report unreadable types and continue seeding others.
        if (!await this.fileExists(sourceDir)) {
          logger.debug(`[DefaultElementProvider] No ${elementType} directory in bundled data`);
          return;
        }
        const copiedCount = await this.copyElementFiles(sourceDir, destDir, elementType);
        copiedCounts[elementType] = copiedCount;
        totalCopied += copiedCount;
      } catch (error) {
        logger.error(`[DefaultElementProvider] Error copying ${elementType} elements:`, error);
      }
    });
    
    if (totalCopied > 0) {
      logger.info(
        `[DefaultElementProvider] Successfully populated portfolio with ${totalCopied} default element(s)`,
        {
          portfolioBaseDir,
          dataDir,
          breakdown: copiedCounts
        }
      );
      
      // Log security event for successful population
      SecurityMonitor.logSecurityEvent({
        type: 'PORTFOLIO_POPULATED',
        severity: 'LOW',
        source: 'DefaultElementProvider.performPopulation',
        details: `Successfully populated portfolio with ${totalCopied} default elements`,
        metadata: {
          portfolioBaseDir,
          dataDir,
          copiedCounts
        }
      });
    } else {
      logger.info('[DefaultElementProvider] No new elements to copy - portfolio may already have content');
    }
  }
}

function defaultSourceBytes(type: ElementType, original: Buffer): Buffer {
  return type === ElementType.MEMORY ? Buffer.from(prepareStoredMemory(original.toString())) : original;
}
