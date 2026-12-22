import type { DefinitionAdmission } from '../elements/base/ElementLoader.js';
/**
 * Portfolio Manager - Manages the portfolio directory structure for all element types
 */

import { sanitizeStorageError } from '../storage/StorageScanError.js';
import { ElementUnreadableError, elementReadFailure } from '../elements/base/ElementReadError.js';
import { visitSequentially } from '../utils/visitSequentially.js';
import * as path from 'node:path';
import { homedir } from 'node:os';
import { logger } from '../utils/logger.js';
import { lstatSync, realpathSync } from 'node:fs';
import { ElementType, PortfolioConfig } from './types.js';
import { SecurityMonitor } from '../security/securityMonitor.js';
import { UnicodeValidator } from '../security/validators/unicodeValidator.js';
import { DefaultElementProvider } from './DefaultElementProvider.js';
import { FileOperationsService, isAbsentPathError } from '../services/FileOperationsService.js';
import { type PathService, validatePortfolioOverride } from '../paths/PathService.js';
import type { ContextTracker } from '../security/encryption/ContextTracker.js';

// Constants
const ELEMENT_FILE_EXTENSIONS: Record<ElementType, string> = {
  [ElementType.PERSONA]: '.md',
  [ElementType.SKILL]: '.md',
  [ElementType.TEMPLATE]: '.md',
  [ElementType.AGENT]: '.md',
  [ElementType.MEMORY]: '.yaml',
  [ElementType.ENSEMBLE]: '.md'
};

// Default extension for backward compatibility
const DEFAULT_ELEMENT_FILE_EXTENSION = '.md';

/**
 * Get the file extension for an element type without requiring a PortfolioManager instance.
 * Issue #815: Shared by PortfolioRepoManager and submitToPortfolioTool to avoid
 * hardcoded '.md' assumptions.
 */
export function getElementFileExtension(type: string): string {
  return ELEMENT_FILE_EXTENSIONS[type as ElementType] || DEFAULT_ELEMENT_FILE_EXTENSION;
}

export { ElementType };
export type { PortfolioConfig };

export interface PortfolioManagerOptions {
  admitDefinition?: DefinitionAdmission;
  /**
   * PathService instance for per-user-aware path resolution. When
   * present AND a session context is active, `getElementDir(type)`
   * delegates to `PathService.getUserElementDir(type)`, which routes
   * through `IUserPathResolver` — flat layout returns the shared
   * baseDir (byte-identical to legacy behavior), per-user layout
   * returns `<root>/users/<sub>/portfolio/<type>/`. When this option
   * is omitted, PortfolioManager keeps its legacy flat behavior
   * (used by standalone test harnesses and the CLI scripts).
   *
   * @since Phase 4.5 follow-up — closes the HTTP multi-user
   *        filesystem-isolation gap.
   */
  pathService?: PathService;
  /**
   * ContextTracker used to detect whether a session is active. When
   * no session is in scope (startup, sweepers, MigrationManager
   * pre-bootstrap), `getElementDir` falls back to the flat baseDir
   * rather than triggering the UserIdResolver's "no session" throw.
   */
  contextTracker?: ContextTracker | null;
}

function existingDirectory(directory: string): boolean {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) {
    return false;
  }
  if (stat.isSymbolicLink()) {
    throw new Error('Portfolio path contains a symbolic link');
  }
  if (!stat.isDirectory()) {
    throw Object.assign(new Error('Portfolio component is not a directory'), { code: 'ENOTDIR' });
  }
  return true;
}

// Resolve system aliases above a new layout (e.g. /var on macOS) without
// treating a permission error or a non-directory as a missing component.
function canonicalDirectory(directory: string): string {
  try {
    return realpathSync.native(directory);
  } catch (error) {
    const parent = path.dirname(directory);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === directory) {
      throw error;
    }
    return path.join(canonicalDirectory(parent), path.basename(directory));
  }
}

function checkComponents(root: string, canonical: string, target: string): void {
  const relative = path.relative(root, target);
  if (path.isAbsolute(relative) || relative.split(path.sep).includes('..')) {
    throw new Error('Portfolio path is outside the layout root');
  }
  let current = root;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    if (!existingDirectory(current)) {
      break;
    }
  }
  if (canonicalDirectory(target) !== path.join(canonical, relative)) {
    throw new Error('Portfolio path changed outside the canonical layout');
  }
}

export class PortfolioManager {
  private readonly admitDefinition?: DefinitionAdmission;
  private layoutAnchor?: string;
  private readonly initializing = new Map<string, Promise<void>>();
  private readonly baseDir: string;
  private readonly fileOperations: FileOperationsService;
  private readonly pathService?: PathService;
  private readonly contextTracker: ContextTracker | null;

  /**
   * Create a new PortfolioManager instance
   *
   * @param fileOperations - FileOperationsService for dependency injection.
   *                         BREAKING CHANGE (v1.5.0): Added as second parameter for DI.
   *                         Direct instantiation without DI container should pass undefined
   *                         or provide a FileOperationsService instance.
   * @param config - Optional portfolio configuration (legacy baseDir override)
   * @param options - Phase 4.5 follow-up: optional PathService + ContextTracker
   *                  for per-user-aware element-dir resolution. When provided,
   *                  getElementDir consults PathService when a session is
   *                  active. Omit for standalone test harnesses / CLI scripts
   *                  where flat behavior is desired.
   */
  constructor(
    fileOperations: FileOperationsService,
    config?: PortfolioConfig,
    options?: PortfolioManagerOptions,
  ) {
    this.fileOperations = fileOperations;
    this.pathService = options?.pathService;
    this.admitDefinition = options?.admitDefinition;
    this.contextTracker = options?.contextTracker ?? null;
    const approvedBase = this.pathService?.portfolioBase;
    const envDir = approvedBase === undefined ? process.env.DOLLHOUSE_PORTFOLIO_DIR?.trim() : undefined;
    if (envDir) validatePortfolioOverride(envDir);
    const configDir = config?.baseDir;
    const defaultDir = path.join(homedir(), '.dollhouse', 'portfolio');

    // Validate config directory if provided
    if (configDir && !path.isAbsolute(configDir)) {
      throw new Error('Portfolio config baseDir must be an absolute path');
    }

    this.baseDir = approvedBase ?? (envDir || configDir || defaultDir);

    logger.info(`[PortfolioManager] Portfolio base directory: ${this.baseDir}`);
  }

  /**
   * Get the base portfolio directory.
   *
   * Always returns the flat base. This is the layout root on fresh
   * installs and `<root>/portfolio` on legacy installs, including after
   * migration. Use `getElementDir(type)` for session-scoped content.
   */
  public getBaseDir(): string {
    return this.baseDir;
  }

  /**
   * Get the directory for a specific element type.
   *
   * Phase 4.5 follow-up: when a PathService is wired AND a session
   * context is active, delegates to `PathService.getUserElementDir(type)`.
   * The resolver behind the facade decides what that means for the
   * current layout:
   *   - Flat layout (`FlatPathResolver`)     → returns `<baseDir>/<type>/`
   *     (byte-identical to pre-fix behavior; userId ignored)
   *   - Per-user layout (`PerUserPathResolver`) → returns
   *     `<root>/users/<sub>/portfolio/<type>/`, which is the
   *     correct per-user filesystem isolation point.
   *
   * Falls back to the flat `path.join(this.baseDir, type)` when:
   *   - No PathService was wired (legacy callers, standalone tests)
   *   - An explicit portfolio override points outside the detected layout
   *   - No session context is active (startup, sweepers,
   *     MigrationManager pre-bootstrap, background tasks)
   *
   * The fallback preserves the flat behavior that legacy single-user
   * deployments rely on and guarantees that init-time / background
   * code paths don't throw via `UserIdResolver`'s "no session" rule.
   */
  public getElementDir(type: ElementType): string {
    if (this.pathService && this.contextTracker?.getSessionContext()?.userId) {
      const directory = this.resolveLayoutPath(this.pathService.getUserElementDir(type), type);
      if (directory) return directory;
    }
    return path.join(this.baseDir, type);
  }

  /** Submission uses the session portfolio only for tenant-scoped containment. */
  public getEffectivePortfolioDir(): string {
    if (!this.pathService || !this.contextTracker?.getSessionContext()?.userId) return this.baseDir;
    const directory = this.pathService.getUserPortfolioDir();
    const scope = this.pathService.getUserElementTrustRoot(this.baseDir, directory);
    if (scope?.submission !== 'tenant') return this.baseDir;
    this.validateLayoutTarget(scope.root, directory);
    return directory;
  }

  private validateLayoutTarget(root: string, target: string): void {
    existingDirectory(root);
    this.layoutAnchor ??= canonicalDirectory(root);
    checkComponents(root, this.layoutAnchor, target);
  }

  private resolveLayoutPath(resolverPath: string, type?: ElementType): string | undefined {
    const target = path.resolve(resolverPath);
    const portfolio = type ? path.dirname(target) : target;
    const scope = this.pathService?.getUserElementTrustRoot(this.baseDir, portfolio);
    if (!scope) return undefined;
    this.validateLayoutTarget(scope.root, target);
    if (!type) {
      this.checkInitializationPaths(portfolio);
    } else if (type === ElementType.AGENT) {
      existingDirectory(path.join(target, '.state'));
    }
    return target;
  }

  private checkInitializationPaths(portfolio: string): void {
    for (const type of Object.values(ElementType)) {
      existingDirectory(path.join(portfolio, type));
    }
    existingDirectory(path.join(portfolio, ElementType.AGENT, '.state'));
    existingDirectory(path.join(portfolio, '.initialize.lock'));
  }

  /**
   * Get the file extension for a specific element type
   * FIX (#1213): Expose ELEMENT_FILE_EXTENSIONS mapping for correct extension display
   */
  public getFileExtension(type: ElementType): string {
    return ELEMENT_FILE_EXTENSIONS[type] || DEFAULT_ELEMENT_FILE_EXTENSION;
  }

  /**
   * Initialize the portfolio directory structure
   * Uses locking to prevent race conditions during concurrent initialization
   */
  public async initialize(): Promise<void> {
    return this.initializeAt(this.baseDir);
  }

  /** Initialize the local user's element directories when they live under the layout root. */
  public async initializeLocalUser(userId: string): Promise<void> {
    if (!this.pathService) {
      return;
    }
    const directory = this.resolveLayoutPath(this.pathService.getUserPortfolioDir(userId));
    if (directory) {
      await this.initializeAt(directory);
    }
  }

  private async initializeAt(directory: string): Promise<void> {
    const pending = this.initializing.get(directory);
    if (pending) {
      return pending;
    }

    const initialization = this.performInitializationIfNeeded(directory);
    this.initializing.set(directory, initialization);
    try {
      await initialization;
    } finally {
      this.initializing.delete(directory);
    }
  }

  private async performInitializationIfNeeded(directory: string): Promise<void> {
    if (await this.isFullyInitialized(directory)) {
      logger.debug('[PortfolioManager] Portfolio already fully initialized');
      return;
    }

    logger.info('[PortfolioManager] Initializing portfolio directory structure');
    
    if (directory !== this.baseDir) {
      this.resolveLayoutPath(directory);
      await this.fileOperations.createDirectory(directory);
      this.resolveLayoutPath(directory);
      await this.fileOperations.withWriteLock(path.join(directory, '.initialize'), async () => {
        this.resolveLayoutPath(directory);
        if (!await this.isFullyInitialized(directory)) {
          await this.populatePortfolio(directory);
        }
        this.resolveLayoutPath(directory);
      });
      return;
    }

    // Create base directory
    try {
      await this.fileOperations.createDirectory(directory);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      // In read-only environments (like Docker), we can't create directories
      // Log but continue - the portfolio will be empty but functional
      if (err.code === 'EACCES' || err.code === 'EROFS' || err.code === 'ENOENT') {
        logger.warn(`[PortfolioManager] Cannot create portfolio directory (read-only environment?): ${err.message}`);
        logger.info(`[DollhouseMCP] Running in read-only mode - portfolio features disabled`);
        return;
      }
      throw error;
    }
    
    await this.populatePortfolio(directory);
  }

  private async populatePortfolio(directory: string): Promise<void> {
    // Create subdirectories for each element type
    await visitSequentially(Object.values(ElementType).values(), async elementType => {
      const elementDir = path.join(directory, elementType);
      if (directory !== this.baseDir) {
        this.resolveLayoutPath(elementDir, elementType);
      }
      await this.fileOperations.createDirectory(elementDir);
      logger.debug(`[PortfolioManager] Created directory: ${elementDir}`);
    });
    
    const agentStateDir = path.join(directory, ElementType.AGENT, '.state');
    if (directory === this.baseDir) {
      await this.fileOperations.createDirectory(agentStateDir);
      // Migration for v1.4.2 users: rename singular directories to plural.
      await this.migrateFromSingularDirectories();
    }
    
    // Populate with default elements if this is a new installation
    // Skip during tests to avoid interference
    if (directory !== this.baseDir) {
      this.resolveLayoutPath(directory);
    }
    if (process.env.NODE_ENV !== 'test') {
      try {
        if (!this.admitDefinition) throw new Error('Default definition reader unavailable');
        const defaultProvider = new DefaultElementProvider({admitDefinition: this.admitDefinition});
        await defaultProvider.populateDefaults(directory);
      } catch (error) {
        logger.error('[PortfolioManager] Error populating default elements:', error);
        // Log to stderr for MCP client visibility
        logger.error(`[PortfolioManager] CRITICAL: Failed to populate default elements: ${error instanceof Error ? error.message : String(error)}`);
        // Continue anyway - empty portfolio is valid
      }
    }

    // For the local user, create the final directory after copying defaults so
    // startup still checks an interrupted population on the next run.
    if (directory !== this.baseDir) {
      this.resolveLayoutPath(directory);
      await this.fileOperations.createDirectory(agentStateDir);
    }
    logger.info('[PortfolioManager] Portfolio directory structure initialized');
  }
  
  /**
   * Check if portfolio directory exists
   */
  public async exists(): Promise<boolean> {
    return this.probeDirectory('portfolio directory', () => this.fileOperations.directoryExists(this.baseDir));
  }

  /** The strict probe answers absence itself; a failure is reported by directory role, never by server path. */
  private async probeDirectory(role: string, probe: () => Promise<boolean>): Promise<boolean> {
    try {
      return await probe();
    } catch (error) {
      throw sanitizeStorageError(error, undefined, undefined, role);
    }
  }

  /** Check the base, element directories and agent state directory without assuming failed probes are absent. */
  private async isFullyInitialized(directory = this.baseDir): Promise<boolean> {
    if (!await this.probeDirectory('portfolio directory', () => this.fileOperations.directoryExists(directory))) return false;
    const directories = [
      ...Object.values(ElementType).map(elementType => path.join(directory, elementType)),
      path.join(directory, ElementType.AGENT, '.state'),
    ];
    for (const directory of directories) {
      if (!await this.probeDirectory('portfolio element directory', () => this.fileOperations.directoryExists(directory))) return false;
    }
    return true;
  }

  /**
   * Check if a filename appears to be a test element
   * SAFETY: Pattern-based filtering only, no content parsing
   *
   * This method IDENTIFIES test patterns (always returns true for test files).
   * The actual FILTERING decision (whether to exclude them) is made in listElements().
   */
  public isTestElement(filename: string): boolean {
    // Dangerous test patterns that should never appear in production
    const dangerousPatterns = [
      /^bin-sh/i,
      /^rm-rf/i,
      /^nc-e-bin/i,
      /^python-c-import/i,
      /^curl.*evil/i,
      /^wget.*malicious/i,
      /^eval-/i,
      /^exec-/i,
      /^bash-c-/i,
      /^sh-c-/i,
      /^powershell-/i,
      /^cmd-c-/i,
      /shell-injection/i
    ];

    // NOTE: Test-pattern filtering removed entirely (Issue #287)
    // Users can legitimately create elements with "test" in the name.
    // Only dangerous patterns (security concerns) are filtered.

    // Check dangerous patterns only
    if (dangerousPatterns.some(pattern => pattern.test(filename))) {
      logger.warn(`[PortfolioManager] Filtered dangerous element: ${filename}`);
      return true;
    }

    return false;
  }

  /**
   * List all elements of a specific type
   */
  public async listElements(
    type: ElementType
  ): Promise<string[]> {
    const elementDir = this.getElementDir(type);
    const fileExtension = ELEMENT_FILE_EXTENSIONS[type] || DEFAULT_ELEMENT_FILE_EXTENSION;

    try {
      const files = await this.fileOperations.listDirectory(elementDir);
      // Filter for correct file extension based on element type
      let filteredFiles = files.filter(file => file.endsWith(fileExtension));

      // Issue #654: Exclude backup files from all element types.
      // Safety net — MemoryStorageLayer also filters, but any code path that
      // calls listElements() directly should never return backup artifacts.
      filteredFiles = filteredFiles.filter(file =>
        !file.includes('.backup-') && !file.includes('.backup.')
      );

      // Filter out test/dangerous elements unless explicitly disabled
      // DISABLE_ELEMENT_FILTERING can be set in E2E tests that need test elements
      // Integration tests and production both use filtering by default
      const shouldFilter = process.env.DISABLE_ELEMENT_FILTERING !== 'true';
      if (shouldFilter) {
        filteredFiles = filteredFiles.filter(file => !this.isTestElement(file));
      }

      return filteredFiles;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw elementReadFailure(error, type);
    }
  }
  
  /**
   * Get full path to an element file
   */
  public getElementPath(type: ElementType, filename: string): string {
    // Validate filename to prevent path traversal
    if (!filename || typeof filename !== 'string') {
      SecurityMonitor.logSecurityEvent({
        type: 'PATH_TRAVERSAL_ATTEMPT',
        severity: 'MEDIUM',
        source: 'PortfolioManager.getElementPath',
        details: `Invalid filename provided: ${typeof filename}`,
        additionalData: { elementType: type, filename: String(filename) }
      });
      throw new Error('Invalid filename: must be a non-empty string');
    }
    
    // Check for path traversal attempts
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\') || path.isAbsolute(filename)) {
      SecurityMonitor.logSecurityEvent({
        type: 'PATH_TRAVERSAL_ATTEMPT',
        severity: 'HIGH',
        source: 'PortfolioManager.getElementPath',
        details: `Path traversal attempt detected in filename: ${filename}`,
        additionalData: { elementType: type, filename }
      });
      throw new Error(`Invalid filename: contains path traversal characters: ${filename}`);
    }
    
    // Additional validation for hidden files and special characters
    if (filename.startsWith('.') || filename.includes('\0')) {
      SecurityMonitor.logSecurityEvent({
        type: 'PATH_TRAVERSAL_ATTEMPT',
        severity: 'MEDIUM',
        source: 'PortfolioManager.getElementPath',
        details: `Invalid filename characters detected: ${filename}`,
        additionalData: { elementType: type, filename, hasHiddenFile: filename.startsWith('.'), hasNullByte: filename.includes('\0') }
      });
      throw new Error(`Invalid filename: contains invalid characters: ${filename}`);
    }
    
    // Ensure filename ends with .md
    const safeFilename = filename.endsWith('.md') ? filename : `${filename}.md`;
    const directory = this.getElementDir(type);
    const target = path.join(directory, safeFilename);
    if (directory !== path.join(this.baseDir, type) && lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Portfolio element is a symbolic link');
    }
    return target;
  }
  
  /**
   * Check if an element exists
   */
  public async elementExists(type: ElementType, filename: string): Promise<boolean> {
    try {
      return await this.fileOperations.exists(this.getElementPath(type, filename));
    } catch (cause) {
      throw new ElementUnreadableError('Portfolio element existence lookup failed', { cause });
    }
  }
  
  /**
   * Get legacy personas directory path (for migration)
   */
  public getLegacyPersonasDir(): string {
    return path.join(homedir(), '.dollhouse', 'personas');
  }
  
  /**
   * Check if legacy personas directory exists
   */
  public async hasLegacyPersonas(): Promise<boolean> {
    const legacyDir = this.getLegacyPersonasDir();
    return this.probeDirectory('legacy personas directory', async () => {
      try {
        if (!await this.fileOperations.exists(legacyDir)) return false;
        const files = await this.fileOperations.listDirectory(legacyDir);
        return files.some(file => file.endsWith('.md'));
      } catch (error) {
        // A legacy directory that disappears during the probe is simply absent.
        if (isAbsentPathError(error)) return false;
        throw error;
      }
    });
  }

  /**
   * Get portfolio statistics
   */
  public async getStatistics(): Promise<Record<ElementType, number>> {
    const stats: Record<string, number> = {};
    
    await visitSequentially(Object.values(ElementType).values(), async elementType => {
      const elements = await this.listElements(elementType);
      stats[elementType] = elements.length;
    });
    
    return stats as Record<ElementType, number>;
  }
  
  /**
   * Migrate from v1.4.2 singular directory names to v1.4.3 plural names
   * This handles the upgrade path for existing users
   */
  private async migrateFromSingularDirectories(): Promise<void> {
    const oldToNew: Record<string, string> = {
      'persona': 'personas',
      'skill': 'skills',
      'template': 'templates',
      'agent': 'agents',
      'memory': 'memories',
      'ensemble': 'ensembles'
    };
    
    await visitSequentially(Object.entries(oldToNew).values(), async ([oldName, newName]) => {
      await this.migrateSingularDirectory(oldName, newName);
    });
  }

  private async migrateSingularDirectory(oldName: string, newName: string): Promise<void> {
    const normalizedOld = UnicodeValidator.normalize(oldName);
    const normalizedNew = UnicodeValidator.normalize(newName);
    if (!normalizedOld.isValid || !normalizedNew.isValid) {
      logger.error('[PortfolioManager] Invalid Unicode in directory names during migration');
      return;
    }

    const oldDir = path.join(this.baseDir, normalizedOld.normalizedContent);
    const newDir = path.join(this.baseDir, normalizedNew.normalizedContent);
    try {
      if (!await this.fileOperations.exists(oldDir)) return;
      const newFileCount = await this.countExistingDirectoryFiles(newDir);
      if (newFileCount > 0) {
        logger.warn(
          `[PortfolioManager] Both ${oldName} and ${newName} directories exist. Keeping ${newName}, skipping migration.`,
          { oldDir, newDir, fileCount: newFileCount },
        );
        return;
      }

      logger.info(`[PortfolioManager] Migrating ${oldName} → ${newName}`);
      await this.fileOperations.renameFile(oldDir, newDir);
      SecurityMonitor.logSecurityEvent({
        type: 'DIRECTORY_MIGRATION',
        severity: 'LOW',
        source: 'PortfolioManager.migrateFromSingularDirectories',
        details: `Migrated directory from ${oldName} to ${newName} for v1.4.3 compatibility`,
        metadata: { oldDir, newDir },
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.error(`[PortfolioManager] Error during migration of ${oldName}:`, error);
      }
    }
  }

  private async countExistingDirectoryFiles(directory: string): Promise<number> {
    if (!await this.fileOperations.exists(directory)) return 0;
    return (await this.fileOperations.listDirectory(directory)).length;
  }
}
