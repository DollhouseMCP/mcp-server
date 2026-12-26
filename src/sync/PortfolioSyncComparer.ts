/**
 * PortfolioSyncComparer - Compares local and GitHub portfolio elements
 * 
 * Determines what actions need to be taken based on the sync mode:
 * - additive: Only add missing elements
 * - mirror: Make local exactly match GitHub
 * - backup: Treat GitHub as authoritative source
 */

import { ElementType } from '../portfolio/types.js';
import { GitHubIndexEntry } from '../portfolio/GitHubPortfolioIndexer.js';
import { collectionFailuresForName, type CollectionFailure, type CollectionReport } from '../elements/base/CollectionReport.js';
import { READ_FAILURE_REASONS } from '../elements/base/ElementReadError.js';
import { safeDescription, type LoadIssue } from '../security/contentRejection.js';
import { logger } from '../utils/logger.js';

export type SyncMode = 'additive' | 'mirror' | 'backup';

export interface SyncAction {
  type: ElementType;
  name: string;
  path: string;
  action: 'add' | 'update' | 'delete' | 'skip';
  reason?: string;
  unreadableReferences?: readonly string[];
  localSha?: string;
  localName?: string;
  localReference?: string;
  remoteSha?: string;
}

export interface LocalSyncFailure {
  readonly type: ElementType;
  readonly reference?: string;
  readonly reason: string;
  readonly loadIssue?: LoadIssue;
}

const inventoryReasons = new Set<string>(Object.values(READ_FAILURE_REASONS));

/** A comparison can also be supplied by an adapter. Only trust parser evidence or fixed labels. */
export function inventoryFailureReason(failure: {reason: string; loadIssue?: LoadIssue}): string {
  return safeDescription(failure.loadIssue) ??
    (inventoryReasons.has(failure.reason) ? failure.reason : READ_FAILURE_REASONS.recordFailed);
}

function inventoryFailure(type: ElementType, {reference, error}: CollectionFailure): LocalSyncFailure {
  const detail = error.failures.find(item => item.reference === reference) ?? error.failures.find(item => !item.reference);
  const reason = inventoryFailureReason(detail ?? {reason: error.message});
  const loadIssue = detail?.loadIssue;
  return {type, reference, reason, ...(safeDescription(loadIssue) ? {loadIssue} : {})};
}

export interface SyncActions {
  localFailures?: readonly LocalSyncFailure[];
  toAdd: SyncAction[];
  toUpdate: SyncAction[];
  toDelete: SyncAction[];
  toSkip: SyncAction[];
}

export class PortfolioSyncComparer {
  /**
   * Compare GitHub and local elements to determine sync actions
   */
  compareElements(
    githubElements: Map<ElementType, GitHubIndexEntry[]>,
    localElements: Map<ElementType, any[]>,
    mode: SyncMode,
    localReports: ReadonlyMap<ElementType, CollectionReport<unknown>> = new Map(),
  ): SyncActions {
    const actions: SyncActions = {
      toAdd: [],
      toUpdate: [],
      toDelete: [],
      toSkip: []
    };

    logger.info('Comparing elements', { 
      githubCount: this.countElements(githubElements),
      localCount: this.countElements(localElements),
      mode 
    });

    // Process each element type
    const allTypes = new Set([
      ...githubElements.keys(),
      ...localElements.keys()
    ]);

    for (const type of allTypes) {
      const githubTypeElements = githubElements.get(type) || [];
      const localTypeElements = localElements.get(type) || [];
      
      this.compareTypeElements(
        type,
        githubTypeElements,
        localTypeElements,
        mode,
        actions
      );
    }

    this.excludeUncertifiedActions(actions, localReports);

    logger.info('Comparison complete', {
      toAdd: actions.toAdd.length,
      toUpdate: actions.toUpdate.length,
      toDelete: actions.toDelete.length,
      toSkip: actions.toSkip.length
    });

    return actions;
  }

  /** Keep incompleteness separate from ordinary up-to-date skips. */
  private excludeUncertifiedActions(actions: SyncActions, reports: ReadonlyMap<ElementType, CollectionReport<unknown>>): void {
    const failures: LocalSyncFailure[] = [];
    for (const [type, report] of reports) {
      for (const failure of report.failures) failures.push(inventoryFailure(type, failure));
      if (report.authoritative === false || (!report.complete && report.failures.length === 0)) {
        failures.push({type, reason: 'Element index is not authoritative'});
      }
    }
    if (failures.length === 0) return;
    actions.localFailures = failures;
    const blocked: SyncAction[] = [];
    for (const bucket of ['toAdd', 'toUpdate', 'toDelete', 'toSkip'] as const) {
      actions[bucket] = actions[bucket].filter(action => {
        const report = reports.get(action.type);
        if (!report) return true;
        const holding = [...collectionFailuresForName(report, action.name),
          ...collectionFailuresForName(report, action.localName ?? action.name)];
        if (!holding.length) return true;
        const unreadableReferences = [...new Set(holding.map(f => f.reference || 'collection'))];
        const references = unreadableReferences.map(reference => `${action.type}/${reference}`);
        blocked.push({...action, action: 'skip', unreadableReferences, reason: `local definition unreadable: ${references.join(', ')}`});
        return false;
      });
    }
    actions.toSkip.push(...blocked);
  }

  /**
   * Compare elements of a specific type
   */
  private compareTypeElements(
    type: ElementType,
    githubElements: GitHubIndexEntry[],
    localElements: any[],
    mode: SyncMode,
    actions: SyncActions
  ): void {
    // Create maps for efficient lookup
    const githubMap = new Map(
      githubElements.map(e => [this.normalizeElementName(e.name), e])
    );
    const localMap = new Map(
      localElements.map(e => [this.normalizeElementName(e.name || e.metadata?.name), e])
    );

    // Process GitHub elements (additions and updates)
    for (const [name, githubElement] of githubMap) {
      const localElement = localMap.get(name);
      
      if (!localElement) {
        // Element exists on GitHub but not locally
        actions.toAdd.push({
          type,
          name: githubElement.name,
          path: githubElement.path,
          action: 'add',
          remoteSha: githubElement.sha
        });
      } else if (mode === 'backup' || this.shouldUpdate(githubElement, localElement, mode)) {
        // Element needs updating
        actions.toUpdate.push({
          type,
          name: githubElement.name,
          path: githubElement.path,
          action: 'update',
          localName: localElement.name || localElement.metadata?.name,
          localReference: localElement.filePath || localElement.filename,
          reason: mode === 'backup' ? 'backup mode' : 'newer on GitHub',
          localSha: localElement.sha,
          remoteSha: githubElement.sha
        });
      } else {
        // Element is up to date or should be skipped
        actions.toSkip.push({
          type,
          name: githubElement.name,
          path: githubElement.path,
          action: 'skip',
          reason: 'up to date',
          localSha: localElement.sha,
          remoteSha: githubElement.sha
        });
      }
    }

    // Process local elements (deletions - only in mirror mode)
    if (mode === 'mirror') {
      for (const [name, localElement] of localMap) {
        if (!githubMap.has(name)) {
          // Element exists locally but not on GitHub
          actions.toDelete.push({
            type,
            name: localElement.name || localElement.metadata?.name || name,
            path: localElement.filePath || localElement.filename,
            localName: localElement.name || localElement.metadata?.name || name,
            localReference: localElement.filePath || localElement.filename,
            action: 'delete',
            reason: 'not on GitHub',
            localSha: localElement.sha
          });
        }
      }
    }
  }

  /**
   * Determine if an element should be updated
   */
  private shouldUpdate(
    githubElement: GitHubIndexEntry,
    localElement: any,
    mode: SyncMode
  ): boolean {
    // In backup mode, always update from GitHub
    if (mode === 'backup') {
      return true;
    }

    // In additive mode, never update existing elements
    if (mode === 'additive') {
      return false;
    }

    // In mirror mode, update if SHAs differ
    // If we don't have SHAs, compare modified dates
    if (githubElement.sha && localElement.sha) {
      return githubElement.sha !== localElement.sha;
    }

    // Compare modified dates if available
    if (githubElement.lastModified && localElement.lastModified) {
      const githubDate = new Date(githubElement.lastModified).getTime();
      const localDate = new Date(localElement.lastModified).getTime();
      return githubDate > localDate;
    }

    // If we can't determine, skip updating in mirror mode
    return false;
  }

  /**
   * Normalize element name for comparison
   * Handles different naming formats and extensions
   */
  private normalizeElementName(name: string): string {
    if (!name) return '';
    
    // Remove .md extension if present
    let normalized = name.replace(/\.md$/i, '');
    
    // Convert to lowercase for comparison
    normalized = normalized.toLowerCase();
    
    // Replace spaces with hyphens (some systems use different formats)
    normalized = normalized.replaceAll(/\s+/g, '-');
    
    return normalized;
  }

  /**
   * Count total elements in a map
   */
  private countElements(elements: Map<ElementType, any[]>): number {
    let count = 0;
    for (const typeElements of elements.values()) {
      count += typeElements.length;
    }
    return count;
  }
}