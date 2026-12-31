import { admitStoredCopy } from '../../elements/base/definitionAdmission.js';
import type { DefinitionAdmission } from '../../elements/base/ElementLoader.js';
/**
 * SharedPoolInstaller
 *
 * The admin-elevated write path for shared-pool content. This is the
 * ONLY code path that creates SYSTEM-owned elements — admin elevation
 * is code-path-scoped, not user-role-scoped.
 *
 * Backend-agnostic: delegates to IProvenanceStore for provenance and
 * uses either the DB admin path or file writes depending on mode.
 *
 * Two consumers:
 * - `install_collection_content` MCP tool (collection origin)
 * - `DeploymentSeedLoader` at bootstrap (deployment_seed origin)
 *
 * @module collection/shared-pool/SharedPoolInstaller
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { logger } from '../../utils/logger.js';
import { SecurityMonitor } from '../../security/securityMonitor.js';
import type { DatabaseInstance } from '../../database/connection.js';
import type { IProvenanceStore } from './IProvenanceStore.js';
import type { ISharedPoolInstaller } from './ISharedPoolInstaller.js';
import type {
  SharedPoolInstallRequest,
  SharedPoolInstallResult,
  ProvenanceRecord,
} from './types.js';
import { SYSTEM_USER_UUID } from './SharedPoolConfig.js';
import { DatabaseTenantMemoryRegistry } from '../../storage/DatabaseTenantMemoryRegistry.js';
import { requireDatabaseSystemMemoryLegacyMode } from '../../storage/DatabaseMemoryLegacyMutationGuard.js';

/**
 * Strategy for writing element content to the shared pool.
 * Injected at construction so the installer stays backend-agnostic.
 */
export interface SharedPoolWriteStrategy {
  /**
   * Write element content to the shared pool and return the element ID.
   *
   * @param request - The install request with content and metadata.
   * @param contentHash - Pre-computed SHA-256 hex digest.
   * @returns The element identifier (UUID in DB mode, relative path in file mode).
   */
  writeElement(request: SharedPoolInstallRequest, contentHash: string): Promise<string>;
}

export class SharedPoolInstaller implements ISharedPoolInstaller {
  constructor(
    private readonly provenanceStore: IProvenanceStore,
    private readonly writeStrategy: SharedPoolWriteStrategy,
  ) {}

  async install(input: SharedPoolInstallRequest): Promise<SharedPoolInstallResult> {
    const request = Object.freeze({ ...input });
    const contentHash = createHash('sha256')
      .update(request.content, 'utf-8')
      .digest('hex');

    const lookupResult = await this.provenanceStore.lookup(
      request.origin,
      request.sourceUrl,
      request.sourceVersion,
      contentHash,
    );

    switch (lookupResult.status) {
      case 'match':
        return {
          action: 'skipped',
          elementId: lookupResult.record.elementId,
          provenance: lookupResult.record,
          reason: 'Identical content already exists in the shared pool',
        };

      case 'hash_mismatch':
        return this.handleHashMismatch(request, lookupResult, contentHash);

      case 'not_found':
        return this.installNew(request, contentHash);
    }
  }

  private async handleHashMismatch(
    request: SharedPoolInstallRequest,
    lookupResult: { record: ProvenanceRecord; actualHash: string },
    contentHash: string,
  ): Promise<SharedPoolInstallResult> {
    if (request.origin === 'deployment_seed') {
      const elementId = await this.writeStrategy.writeElement(request, contentHash);

      const updatedRecord: ProvenanceRecord = {
        ...lookupResult.record,
        elementId,
        contentHash,
        installedAt: new Date().toISOString(),
      };

      await this.provenanceStore.update(updatedRecord);
      this.logSecurityEvent('SHARED_POOL_UPDATED', request, elementId);

      logger.info('[SharedPoolInstaller] Deployment seed updated', {
        name: request.name,
        elementType: request.elementType,
      });

      return {
        action: 'installed',
        elementId,
        provenance: updatedRecord,
      };
    }

    this.logSecurityEvent('SHARED_POOL_TAMPER_DETECTED', request, lookupResult.record.elementId);

    return {
      action: 'rejected',
      elementId: lookupResult.record.elementId,
      provenance: lookupResult.record,
      reason: `Content hash mismatch for ${request.origin} element '${request.name}' — ` +
        `stored hash ${lookupResult.record.contentHash.slice(0, 12)}... does not match ` +
        `incoming ${contentHash.slice(0, 12)}...`,
    };
  }

  private async installNew(
    request: SharedPoolInstallRequest,
    contentHash: string,
  ): Promise<SharedPoolInstallResult> {
    const elementId = await this.writeStrategy.writeElement(request, contentHash);

    const record: ProvenanceRecord = {
      elementId,
      origin: request.origin,
      sourceUrl: request.sourceUrl,
      sourceVersion: request.sourceVersion,
      contentHash,
      forkedFrom: null,
      installedAt: new Date().toISOString(),
    };

    await this.provenanceStore.save(record);
    this.logSecurityEvent('SHARED_POOL_INSTALLED', request, elementId);

    logger.info('[SharedPoolInstaller] Element installed to shared pool', {
      name: request.name,
      elementType: request.elementType,
      origin: request.origin,
    });

    return {
      action: 'installed',
      elementId,
      provenance: record,
    };
  }

  private logSecurityEvent(
    type: string,
    request: SharedPoolInstallRequest,
    elementId: string,
  ): void {
    SecurityMonitor.logSecurityEvent({
      type: type as 'ELEMENT_CREATED',
      severity: 'MEDIUM',
      source: 'SharedPoolInstaller.install',
      details: `Shared pool ${type}: ${request.elementType}/${request.name} [${request.origin}]`,
      additionalData: {
        elementId,
        elementType: request.elementType,
        origin: request.origin,
        sourceUrl: request.sourceUrl,
        sourceVersion: request.sourceVersion,
      },
    });
  }
}

// ── Write Strategy Implementations ────────────────────────────────

/**
 * File-mode write strategy — writes element content to `shared/<type>/<name>.md`.
 */
export class FileSharedPoolWriteStrategy implements SharedPoolWriteStrategy {
  constructor(private readonly sharedPoolDir: string, private readonly admit: DefinitionAdmission) {}

  private static readonly VALID_ELEMENT_TYPES = new Set([
    'personas', 'skills', 'templates', 'agents', 'memories', 'ensembles',
  ]);

  async writeElement(input: SharedPoolInstallRequest, _contentHash: string): Promise<string> {
    const request = Object.freeze({ ...input });
    const elementType = this.requireElementType(request.elementType);

    const safeName = path.basename(request.name.replaceAll('\\', '/').replaceAll('\0', ''));
    if (safeName === '' || safeName === '.' || safeName === '..') {
      throw new Error('Shared-pool element name must contain a valid filename');
    }
    const filename = safeName.endsWith('.md') ? safeName : `${safeName}.md`;
    await admitStoredCopy(this.admit, elementType, request.content, filename);
    await fs.mkdir(this.sharedPoolDir, { recursive: true });
    const resolvedBase = await fs.realpath(this.sharedPoolDir);
    const typeDir = path.join(resolvedBase, elementType);
    await fs.mkdir(typeDir, { recursive: true });
    const resolvedTypeDir = await fs.realpath(typeDir);
    this.assertContainedPath(resolvedBase, resolvedTypeDir, request.elementType);

    const filePath = path.join(resolvedTypeDir, filename);

    const resolvedPath = path.resolve(filePath);
    this.assertContainedPath(resolvedTypeDir, resolvedPath, request.name);

    const relativePath = `${elementType}/${filename}`;

    const tmpPath = path.join(resolvedTypeDir, `.${filename}.${randomUUID()}.tmp`);
    try {
      await fs.writeFile(tmpPath, request.content, { encoding: 'utf-8', flag: 'wx' });
      await fs.rename(tmpPath, filePath);
    } finally {
      await fs.rm(tmpPath, { force: true });
    }

    return relativePath;
  }

  private requireElementType(elementType: string): string {
    if (!FileSharedPoolWriteStrategy.VALID_ELEMENT_TYPES.has(elementType)) {
      throw new Error(`Invalid element type for shared pool: ${elementType}`);
    }
    return elementType;
  }

  private assertContainedPath(base: string, candidate: string, input: string): void {
    const relative = path.relative(base, candidate);
    if (relative === '' || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
      throw new Error(`Path traversal detected in shared-pool input: ${input}`);
    }
  }
}

/**
 * DB-mode write strategy — inserts SYSTEM-owned element via admin context.
 */
export class DatabaseSharedPoolWriteStrategy implements SharedPoolWriteStrategy {
  private readonly enforceMemoryMode: boolean;

  constructor(
    private readonly db: DatabaseInstance,
    private readonly admit: DefinitionAdmission,
    options?: Readonly<{ registry: DatabaseTenantMemoryRegistry; applicationDb: DatabaseInstance }>,
  ) {
    this.enforceMemoryMode = arguments.length >= 3;
    if (this.enforceMemoryMode && (!(options?.registry instanceof DatabaseTenantMemoryRegistry) ||
      !options.registry.matchesDatabase(options.applicationDb))) {
      throw new TypeError('Actual application memory registry required for configured SYSTEM writes');
    }
  }

  async writeElement(request: SharedPoolInstallRequest, contentHash: string): Promise<string> {
    // Retain primitive request fields before imports/transaction acquisition can yield.
    const captured = Object.freeze({ ...request });
    const reference = '00000000-0000-4000-8000-000000000001';
    await admitStoredCopy(this.admit, captured.elementType, captured.content, reference);
    const { withSystemContext } = await import('../../database/admin.js');
    const { elements } = await import('../../database/schema/elements.js');
    const { FrontmatterParser } = await import('../../storage/FrontmatterParser.js');
    const { sql } = await import('drizzle-orm');

    const frontmatter = FrontmatterParser.extractMetadata(captured.content, captured.elementType);
    const byteSize = Buffer.byteLength(captured.content, 'utf-8');

    const bodyContent = this.extractBody(captured.content);

    const elementId = await withSystemContext(this.db, async (tx) => {
      if (this.enforceMemoryMode && captured.elementType === 'memories') {
        // This role-agnostic tuple check holds its lock until the real privileged upsert settles.
        await requireDatabaseSystemMemoryLegacyMode(tx);
      }
      const values = {
        userId: SYSTEM_USER_UUID,
        rawContent: captured.content,
        bodyContent,
        contentHash,
        byteSize,
        elementType: captured.elementType,
        name: captured.name,
        description: frontmatter.description,
        version: frontmatter.version,
        author: frontmatter.author,
        elementCreated: typeof frontmatter.created === 'string' ? frontmatter.created : null,
        metadata: this.extractMetadata(frontmatter),
        visibility: 'public',
      };

      const rows = await tx
        .insert(elements)
        .values(values)
        .onConflictDoUpdate({
          target: [elements.userId, elements.elementType, elements.name],
          set: {
            rawContent: values.rawContent,
            bodyContent: values.bodyContent,
            contentHash: values.contentHash,
            byteSize: values.byteSize,
            description: values.description,
            version: values.version,
            author: values.author,
            metadata: values.metadata,
            visibility: values.visibility,
            updatedAt: sql`NOW()`,
          },
        })
        .returning({ id: elements.id });

      if (!rows[0]) {
        throw new Error(`Failed to insert shared-pool element '${captured.name}'`);
      }

      return rows[0].id;
    });

    return elementId;
  }

  private extractBody(rawContent: string): string | null {
    const match = /^---\n[\s\S]*?\n---\n([\s\S]*)$/.exec(rawContent);
    return match?.[1]?.trim() || null;
  }

  private extractMetadata(frontmatter: Record<string, unknown>): Record<string, unknown> {
    const skip = new Set([
      'name', 'description', 'version', 'author', 'created',
      'visibility', 'memoryType', 'autoLoad', 'priority',
    ]);
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(frontmatter)) {
      if (!skip.has(key) && value !== undefined) {
        result[key] = value;
      }
    }
    return result;
  }
}
