import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import type { DatabaseInstance } from '../../database/connection.js';
import { withUserContext } from '../../database/rls.js';
import { elements, elementTags } from '../../database/schema/elements.js';
import { PackageResourceLocator } from '../../paths/PackageResourceLocator.js';
import { FrontmatterParser } from '../../storage/FrontmatterParser.js';
import { canonicalElementName } from '../../storage/ElementNameKeys.js';
import { logger } from '../../utils/logger.js';

const FRONTMATTER_REGEX = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;

export interface StarterElementSpec {
  readonly elementType: 'personas' | 'skills' | 'templates';
  readonly name: string;
  readonly relativePath: string;
}

export interface StarterElementContent {
  readonly elementType: 'personas' | 'skills' | 'templates';
  readonly name: string;
  readonly rawContent: string;
}

export const DEFAULT_STARTER_ELEMENT_SPECS: readonly StarterElementSpec[] = Object.freeze([
  { elementType: 'personas', name: 'dollhouse-expert', relativePath: 'data/personas/dollhouse-expert.md' },
  { elementType: 'personas', name: 'debug-detective', relativePath: 'data/personas/debug-detective.md' },
  { elementType: 'skills', name: 'code-review', relativePath: 'data/skills/code-review.md' },
  { elementType: 'templates', name: 'meeting-notes', relativePath: 'data/templates/meeting-notes.md' },
]);

export interface StarterPortfolioProvisionResult {
  readonly provisionedCount: number;
  readonly skippedExisting: boolean;
}

export interface IStarterPortfolioProvisioner {
  provisionForUser(userId: string): Promise<StarterPortfolioProvisionResult>;
}

export interface PostgresStarterPortfolioProvisionerOptions {
  readonly db: DatabaseInstance;
  readonly loadStarterElements?: () => Promise<readonly StarterElementContent[]>;
  readonly specs?: readonly StarterElementSpec[];
  readonly resourceLocator?: Pick<PackageResourceLocator, 'locate' | 'getPackageRoot'>;
}

/**
 * Provisions a curated set of starter portfolio elements for a newly signed-up
 * user inside an RLS-scoped transaction (`withUserContext(db, userId, ...)`).
 *
 * Idempotent: if the user already has any elements, starter seeding is skipped
 * so returning users and retries never receive duplicates or overwritten edits.
 */
export class PostgresStarterPortfolioProvisioner implements IStarterPortfolioProvisioner {
  private readonly db: DatabaseInstance;
  private readonly loadStarterElements: () => Promise<readonly StarterElementContent[]>;

  constructor(options: PostgresStarterPortfolioProvisionerOptions) {
    this.db = options.db;
    const specs = options.specs ?? DEFAULT_STARTER_ELEMENT_SPECS;
    const locator = options.resourceLocator ?? new PackageResourceLocator();
    this.loadStarterElements = options.loadStarterElements ?? (() => loadBundledStarterElements(specs, locator));
  }

  async provisionForUser(userId: string): Promise<StarterPortfolioProvisionResult> {
    const starterElements = await this.loadStarterElements();
    if (starterElements.length === 0) {
      return { provisionedCount: 0, skippedExisting: false };
    }

    // All writes execute inside withUserContext(db, userId, ...) so PostgreSQL
    // Row-Level Security isolates every row strictly to the new user's tenant.
    return withUserContext(this.db, userId, async (tx) => {
      const existing = await tx
        .select({ id: elements.id })
        .from(elements)
        .where(eq(elements.userId, userId))
        .limit(1);

      if (existing.length > 0) {
        return { provisionedCount: 0, skippedExisting: true };
      }

      const provisionedCount = await provisionStarterElementsSequentially(
        tx,
        userId,
        starterElements,
      );

      return { provisionedCount, skippedExisting: false };
    });
  }
}

type UserContextTx = Parameters<Parameters<typeof withUserContext>[2]>[0];

async function provisionStarterElementsSequentially(
  tx: UserContextTx,
  userId: string,
  starterElements: readonly StarterElementContent[],
  index = 0,
  provisionedCount = 0,
): Promise<number> {
  if (index >= starterElements.length) {
    return provisionedCount;
  }
  const inserted = await provisionSingleStarterElement(tx, userId, starterElements[index]);
  return provisionStarterElementsSequentially(
    tx,
    userId,
    starterElements,
    index + 1,
    provisionedCount + (inserted ? 1 : 0),
  );
}

async function provisionSingleStarterElement(
  tx: UserContextTx,
  userId: string,
  item: StarterElementContent,
): Promise<boolean> {
  const frontmatter = FrontmatterParser.extractMetadata(item.rawContent, item.elementType);
  const elementName = canonicalElementName(item.name || frontmatter.name);
  const contentHash = createHash('sha256').update(item.rawContent, 'utf8').digest('hex');
  const byteSize = Buffer.byteLength(item.rawContent, 'utf8');
  const bodyContent = extractBodyContent(item.rawContent);

  const inserted = await tx
    .insert(elements)
    .values({
      userId,
      rawContent: item.rawContent,
      bodyContent,
      contentHash,
      byteSize,
      elementType: item.elementType,
      name: elementName,
      description: frontmatter.description || '',
      version: frontmatter.version || '1.0.0',
      author: frontmatter.author || 'DollhouseMCP',
      elementCreated: typeof frontmatter.created === 'string' ? frontmatter.created : null,
      metadata: frontmatter.extra ?? {},
      visibility: 'private',
      memoryType: null,
      autoLoad: null,
      priority: null,
    })
    .onConflictDoNothing()
    .returning({ id: elements.id });

  const row = inserted[0];
  if (!row) return false;

  const uniqueTags = [...new Set(frontmatter.tags.map(tag => tag.trim()).filter(Boolean))];
  if (uniqueTags.length > 0) {
    await tx
      .insert(elementTags)
      .values(uniqueTags.map(tag => ({ elementId: row.id, userId, tag })))
      .onConflictDoNothing();
  }
  return true;
}

export async function loadBundledStarterElements(
  specs: readonly StarterElementSpec[] = DEFAULT_STARTER_ELEMENT_SPECS,
  locator: Pick<PackageResourceLocator, 'locate' | 'getPackageRoot'> = new PackageResourceLocator(),
): Promise<StarterElementContent[]> {
  const packageRoot = locator.getPackageRoot();
  const loaded = await Promise.all(
    specs.map(spec => loadSingleBundledStarterElement(packageRoot, spec, locator)),
  );
  return loaded.filter((item): item is StarterElementContent => item !== null);
}

async function loadSingleBundledStarterElement(
  packageRoot: string,
  spec: StarterElementSpec,
  locator: Pick<PackageResourceLocator, 'locate'>,
): Promise<StarterElementContent | null> {
  try {
    // Bundled `data/` assets ship at the package root (alongside package.json),
    // outside `src/` and `dist/`. Check package root first with strict containment,
    // then fall back to locator.locate() for tree-relative or custom locators.
    const locatedPath = await locatePackageRootAsset(packageRoot, spec.relativePath)
      ?? await locator.locate(spec.relativePath);
    if (!locatedPath) {
      logger.warn('[StarterPortfolioProvisioner] Starter element asset not found; skipping', {
        elementType: spec.elementType,
        name: spec.name,
      });
      return null;
    }
    const rawContent = await readFile(locatedPath, 'utf8');
    return {
      elementType: spec.elementType,
      name: spec.name,
      rawContent,
    };
  } catch (error) {
    logger.warn('[StarterPortfolioProvisioner] Failed to read starter element asset; skipping', {
      elementType: spec.elementType,
      name: spec.name,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function locatePackageRootAsset(
  packageRoot: string,
  relativePath: string,
): Promise<string | null> {
  if (!relativePath || path.isAbsolute(relativePath)) return null;
  const resolvedRoot = path.resolve(packageRoot);
  const candidate = path.resolve(resolvedRoot, relativePath);
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  if (candidate === resolvedRoot || !candidate.startsWith(prefix)) return null;
  try {
    const [realRoot, realCandidate] = await Promise.all([
      realpath(resolvedRoot),
      realpath(candidate),
    ]);
    const realPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
    if (realCandidate === realRoot || !realCandidate.startsWith(realPrefix)) return null;
    return realCandidate;
  } catch {
    return null;
  }
}

function extractBodyContent(rawContent: string): string | null {
  const match = FRONTMATTER_REGEX.exec(rawContent);
  if (!match) return rawContent;
  return rawContent.slice(match[0].length);
}
