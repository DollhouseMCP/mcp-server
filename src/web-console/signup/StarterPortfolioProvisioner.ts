import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { PackageResourceLocator } from '../../paths/PackageResourceLocator.js';
import { FrontmatterParser } from '../../storage/FrontmatterParser.js';
import { logger } from '../../utils/logger.js';

import { visitSequentially } from '../../utils/visitSequentially.js';
import {
  PortfolioElementAlreadyExistsError,
  type ConsolePortfolioElementCreateInput,
  type IPortfolioElementStore,
} from '../stores/IPortfolioElementStore.js';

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

interface StarterPortfolioProgress {
  readonly resume: boolean;
  readonly recordStarted: () => Promise<void>;
}

export interface IStarterPortfolioProvisioner {
  provisionForUser(userId: string, progress?: StarterPortfolioProgress): Promise<StarterPortfolioProvisionResult>;
}

export type StarterPortfolioUserContextRunner = <T>(userId: string, work: () => Promise<T>) => Promise<T>;

export interface PortfolioStoreStarterPortfolioProvisionerOptions {
  readonly portfolioStore: IPortfolioElementStore;
  readonly withUserContext?: StarterPortfolioUserContextRunner;
  readonly loadStarterElements?: () => Promise<readonly StarterElementContent[]>;
  readonly specs?: readonly StarterElementSpec[];
  readonly resourceLocator?: Pick<PackageResourceLocator, 'locate' | 'getPackageRoot'>;
  readonly now?: () => Date;
}

/** Seeds an empty portfolio through the same authoring path as the console. */
export class PortfolioStoreStarterPortfolioProvisioner implements IStarterPortfolioProvisioner {
  private readonly loadStarterElements: () => Promise<readonly StarterElementContent[]>;
  private readonly now: () => Date;

  constructor(private readonly options: PortfolioStoreStarterPortfolioProvisionerOptions) {
    this.loadStarterElements = options.loadStarterElements
      ?? (() => loadBundledStarterElements(options.specs, options.resourceLocator));
    this.now = options.now ?? (() => new Date());
  }

  async provisionForUser(userId: string, progress?: StarterPortfolioProgress): Promise<StarterPortfolioProvisionResult> {
    const items = await this.loadStarterElements();
    if (items.length === 0) return { provisionedCount: 0, skippedExisting: false };

    const work = () => this.seedPortfolio(userId, items, progress);
    return this.options.withUserContext ? this.options.withUserContext(userId, work) : work();
  }

  private async seedPortfolio(
    userId: string,
    items: readonly StarterElementContent[],
    progress?: StarterPortfolioProgress,
  ): Promise<StarterPortfolioProvisionResult> {
    const { portfolioStore } = this.options;
    const store = portfolioStore.bindForOperation ? await portfolioStore.bindForOperation(userId) : portfolioStore;
    const existing = await store.listByUser(userId);
    if (!progress?.resume && existing.items.length > 0) {
      return { provisionedCount: 0, skippedExisting: true };
    }
    if (!existing.complete) throw new Error('Could not list the starter portfolio');

    const now = this.now();
    const creates = items.map(item => starterCreateInput(userId, item, now));
    if (!progress?.resume) await progress?.recordStarted();

    let provisionedCount = 0;
    await visitSequentially(creates.values(), async input => {
      if (await createStarterElement(store, input)) provisionedCount += 1;
    });

    store.assertOperationBinding?.();
    return { provisionedCount, skippedExisting: false };
  }
}

function starterCreateInput(userId: string, item: StarterElementContent, now: Date): ConsolePortfolioElementCreateInput {
  const frontmatter = FrontmatterParser.extractMetadata(item.rawContent, item.elementType);
  const { name, tags, ...metadata } = frontmatter;
  return {
    userId,
    writeIntent: 'authoring',
    type: item.elementType,
    name: item.name,
    displayName: name,
    metadata,
    content: item.rawContent.replace(FRONTMATTER_REGEX, '').trim(),
    tags: [...new Set(tags)],
    now,
  };
}

async function createStarterElement(store: IPortfolioElementStore, input: ConsolePortfolioElementCreateInput): Promise<boolean> {
  try {
    await store.create(input);
    return true;
  } catch (error) {
    if (error instanceof PortfolioElementAlreadyExistsError) return false;
    throw error;
  }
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
