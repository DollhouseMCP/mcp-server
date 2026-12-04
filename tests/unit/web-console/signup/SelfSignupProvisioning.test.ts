import { jest } from '@jest/globals';
import { cp, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { InMemoryAuthStorageLayer } from '../../../../src/auth/embedded-as/storage/InMemoryAuthStorageLayer.js';
import type { DatabaseInstance } from '../../../../src/database/connection.js';
import { PackageResourceLocator } from '../../../../src/paths/PackageResourceLocator.js';
import { CONSOLE_SIGNUP_INTENT_COOKIE } from '../../../../src/web-console/middleware/ConsoleCookies.js';
import {
  DEFAULT_SELF_SIGNUP_PLAN_CATALOG,
  PostgresSelfSignupBillingProvisioner,
  type ISelfSignupBillingProvisioner,
} from '../../../../src/web-console/signup/SelfSignupBillingProvisioner.js';
import {
  DEFAULT_STARTER_ELEMENT_SPECS,
  loadBundledStarterElements,
  PostgresStarterPortfolioProvisioner,
  type IStarterPortfolioProvisioner,
} from '../../../../src/web-console/signup/StarterPortfolioProvisioner.js';
import {
  SelfSignupAccountProvisioner,
  type ITosConsentStore,
} from '../../../../src/web-console/signup/SelfSignupAccountProvisioner.js';
import { createSignupIntent } from '../../../../src/web-console/signup/SignupIntentStore.js';
import { catalogDigest, deriveSnapshot } from '../../../../src/billing/model.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';

function createMockRlsDatabase(existingElementRows: Array<{ id: string }> = []) {
  const executedQueries: string[] = [];
  const insertedElements: Array<Record<string, unknown>> = [];
  const insertedTags: Array<Record<string, unknown>> = [];
  let seq = 0;

  const tx = {
    execute: jest.fn(async (query: { queryChunks?: unknown[] }) => {
      const text = JSON.stringify(query);
      executedQueries.push(text);
      return [];
    }),
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          limit: jest.fn(async () => existingElementRows),
        })),
      })),
    })),
    insert: jest.fn(() => ({
      values: jest.fn((val: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (Array.isArray(val)) {
          insertedTags.push(...val);
          return { onConflictDoNothing: jest.fn(async () => []) };
        }
        insertedElements.push(val);
        seq += 1;
        const rowId = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
        return {
          onConflictDoNothing: jest.fn(() => ({
            returning: jest.fn(async () => [{ id: rowId }]),
          })),
        };
      }),
    })),
  };

  const db = {
    transaction: jest.fn(async (fn: (txArg: unknown) => Promise<unknown>) => fn(tx)),
  } as unknown as DatabaseInstance;

  return { db, tx, executedQueries, insertedElements, insertedTags };
}

function createMockBillingDb() {
  const insertedPromoCodes: Array<Record<string, unknown>> = [];
  const insertedRedemptions: Array<Record<string, unknown>> = [];
  const tx = {
    execute: jest.fn(async () => [{ canBypassRls: true, currentUser: 'postgres' }]),
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          for: jest.fn(async () => [{ id: USER_ID }]),
          limit: jest.fn(async () => [{ id: '22222222-2222-4222-8222-222222222222' }]),
        })),
      })),
    })),
    insert: jest.fn(() => ({
      values: jest.fn((val: Record<string, unknown>) => {
        if ('codeHash' in val) {
          insertedPromoCodes.push(val);
          return {
            onConflictDoNothing: jest.fn(() => ({
              returning: jest.fn(async () => [{ id: '22222222-2222-4222-8222-222222222222' }]),
            })),
          };
        }
        insertedRedemptions.push(val);
        return { onConflictDoNothing: jest.fn(async () => []) };
      }),
    })),
  };
  const db = {
    transaction: jest.fn(async (fn: (txArg: unknown) => Promise<unknown>) => fn(tx)),
  } as unknown as DatabaseInstance;
  return { db, insertedPromoCodes, insertedRedemptions };
}

describe('PostgresStarterPortfolioProvisioner (RLS-isolated starter portfolio)', () => {
  it('writes starter elements and tags strictly inside withUserContext RLS transaction', async () => {
    const { db, executedQueries, insertedElements, insertedTags } = createMockRlsDatabase([]);
    const provisioner = new PostgresStarterPortfolioProvisioner({
      db,
      loadStarterElements: async () => [
        {
          elementType: 'personas',
          name: 'dollhouse-expert',
          rawContent: '---\nname: dollhouse-expert\ndescription: Starter helper\ntags:\n  - starter\n  - guide\n---\nHello!',
        },
        {
          elementType: 'skills',
          name: 'code-review',
          rawContent: '---\nname: code-review\ndescription: Review code\ntags:\n  - engineering\n---\nReview body',
        },
      ],
    });

    const result = await provisioner.provisionForUser(USER_ID);
    expect(result).toEqual({ provisionedCount: 2, skippedExisting: false });

    // Confirm PostgreSQL RLS context was set to the target userId before writes.
    expect(executedQueries.some(q => q.includes('app.current_user_id') && q.includes(USER_ID))).toBe(true);
    expect(insertedElements).toHaveLength(2);
    expect(insertedElements.every(el => el.userId === USER_ID && el.visibility === 'private')).toBe(true);
    expect(insertedTags).toHaveLength(3);
    expect(insertedTags.every(tag => tag.userId === USER_ID)).toBe(true);
  });

  it('loads all default starter elements from package-root data/ directory on disk', async () => {
    const loaded = await loadBundledStarterElements();
    expect(loaded).toHaveLength(DEFAULT_STARTER_ELEMENT_SPECS.length);
    for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
      const match = loaded.find(item => item.elementType === spec.elementType && item.name === spec.name);
      expect(match).toBeDefined();
      expect(match!.rawContent.trim().length).toBeGreaterThan(50);
    }

    // Also verify default PostgresStarterPortfolioProvisioner (no loadStarterElements override)
    // inserts all 4 bundled elements into RLS-scoped storage.
    const { db, insertedElements } = createMockRlsDatabase([]);
    const defaultProvisioner = new PostgresStarterPortfolioProvisioner({ db });
    const result = await defaultProvisioner.provisionForUser(USER_ID);
    expect(result).toEqual({
      provisionedCount: DEFAULT_STARTER_ELEMENT_SPECS.length,
      skippedExisting: false,
    });
    expect(insertedElements).toHaveLength(DEFAULT_STARTER_ELEMENT_SPECS.length);
  });

  it('skips provisioning idempotently when the user already has elements', async () => {
    const { db, insertedElements } = createMockRlsDatabase([{ id: 'existing-element-id' }]);
    const provisioner = new PostgresStarterPortfolioProvisioner({
      db,
      loadStarterElements: async () => [
        { elementType: 'personas', name: 'dollhouse-expert', rawContent: '---\nname: dollhouse-expert\n---\nBody' },
      ],
    });

    const result = await provisioner.provisionForUser(USER_ID);
    expect(result).toEqual({ provisionedCount: 0, skippedExisting: true });
    expect(insertedElements).toHaveLength(0);
  });
});

describe('PostgresSelfSignupBillingProvisioner (Free, reverse trial, and promo code without card)', () => {
  const fixedNow = new Date('2026-12-03T18:00:00.000Z');

  it('exposes the canonical fallback PlanCatalog across all tiers', () => {
    expect(catalogDigest(DEFAULT_SELF_SIGNUP_PLAN_CATALOG)).toMatch(/^[a-f0-9]{64}$/);
    expect(DEFAULT_SELF_SIGNUP_PLAN_CATALOG).toEqual({
      currency: 'usd',
      tiers: {
        free: {
          maxElements: 50,
          maxStorageBytes: 50 * 1024 * 1024,
          maxSessions: 2,
          retentionDays: 7,
          supervisionCreditsMonthly: 0,
        },
        pro: {
          maxElements: 500,
          maxStorageBytes: 1024 * 1024 * 1024,
          maxSessions: 5,
          retentionDays: 30,
          supervisionCreditsMonthly: 0,
        },
        team: {
          maxElements: 2_500,
          maxStorageBytes: 10 * 1024 * 1024 * 1024,
          maxSessions: 10,
          retentionDays: 30,
          supervisionCreditsMonthly: 3_000,
        },
        business: {
          maxElements: 10_000,
          maxStorageBytes: 50 * 1024 * 1024 * 1024,
          maxSessions: 25,
          retentionDays: 90,
          supervisionCreditsMonthly: 5_000,
        },
        enterprise: {
          maxElements: 100_000,
          maxStorageBytes: 500 * 1024 * 1024 * 1024,
          maxSessions: 1_000,
          retentionDays: 90,
          supervisionCreditsMonthly: 5_000,
        },
      },
    });
  });

  it('provisions default Free tier without credit card when trialDays=0 and no promo code', async () => {
    const { db, insertedRedemptions } = createMockBillingDb();
    const freeSnapshot = {
      ...deriveSnapshot(DEFAULT_SELF_SIGNUP_PLAN_CATALOG, [], [], fixedNow),
      authzVersion: 1,
    };
    const billing = { reconcile: jest.fn(async () => freeSnapshot) };
    const promoService = { redeem: jest.fn(async () => 'redemption-id') };

    const provisioner = new PostgresSelfSignupBillingProvisioner({
      db,
      trial: { durationDays: 0, tier: 'pro', modules: ['dollhouse'] },
      billing,
      promoService,
      now: () => fixedNow,
    });

    const result = await provisioner.provisionInitialEntitlement({ userId: USER_ID });
    expect(result.effectiveTier).toBe('free');
    expect(result.grantKind).toBe('free');
    expect(insertedRedemptions).toHaveLength(0);
    expect(promoService.redeem).not.toHaveBeenCalled();
    expect(billing.reconcile).toHaveBeenCalledWith({ userId: USER_ID }, fixedNow);
  });

  it('grants configurable no-card reverse trial driven by server config durationDays', async () => {
    const { db, insertedPromoCodes, insertedRedemptions } = createMockBillingDb();
    const trialDays = 21;
    const expectedExpiry = new Date(fixedNow.getTime() + trialDays * 86_400_000);
    const proSnapshot = {
      ...deriveSnapshot(
        DEFAULT_SELF_SIGNUP_PLAN_CATALOG,
        [{ id: 'g1', tier: 'pro', modules: ['dollhouse', 'gateway'], source: 'promo', activeUntil: expectedExpiry }],
        [],
        fixedNow,
      ),
      authzVersion: 2,
    };
    const billing = { reconcile: jest.fn(async () => proSnapshot) };
    const promoService = { redeem: jest.fn(async () => 'redemption-id') };

    const provisioner = new PostgresSelfSignupBillingProvisioner({
      db,
      trial: { durationDays: trialDays, tier: 'pro', modules: ['dollhouse', 'gateway'] },
      billing,
      promoService,
      now: () => fixedNow,
    });

    const result = await provisioner.provisionInitialEntitlement({ userId: USER_ID });
    expect(result.effectiveTier).toBe('pro');
    expect(result.grantKind).toBe('reverse_trial');
    expect(insertedPromoCodes).toHaveLength(1);
    expect(insertedPromoCodes[0].durationDays).toBe(21);
    expect(insertedPromoCodes[0].requiresCard).toBe(false);
    expect(insertedRedemptions).toHaveLength(1);
    expect(insertedRedemptions[0].userId).toBe(USER_ID);
    expect(insertedRedemptions[0].grantExpiresAt).toEqual(expectedExpiry);
  });

  it('redeems ?code= promo without card (verifiedCard=false) and handles card_required gracefully', async () => {
    const { db } = createMockBillingDb();
    const proSnapshot = {
      ...deriveSnapshot(
        DEFAULT_SELF_SIGNUP_PLAN_CATALOG,
        [{ id: 'p1', tier: 'team', modules: ['dollhouse'], source: 'promo', activeUntil: null }],
        [],
        fixedNow,
      ),
      authzVersion: 2,
    };
    const billing = { reconcile: jest.fn(async () => proSnapshot) };
    const promoService = { redeem: jest.fn(async () => 'redemption-1') };

    const provisioner = new PostgresSelfSignupBillingProvisioner({
      db,
      trial: { durationDays: 0, tier: 'pro', modules: ['dollhouse'] },
      billing,
      promoService,
      now: () => fixedNow,
    });

    const applied = await provisioner.provisionInitialEntitlement({
      userId: USER_ID,
      promoCode: 'A'.repeat(40),
    });
    expect(applied.grantKind).toBe('promo');
    expect(applied.promoStatus).toBe('applied');
    expect(promoService.redeem).toHaveBeenCalledWith({ userId: USER_ID }, 'A'.repeat(40), false);

    // Card-required promo (PB006) falls back cleanly to Free tier with promoStatus='card_required'.
    const freeSnapshot = {
      ...deriveSnapshot(DEFAULT_SELF_SIGNUP_PLAN_CATALOG, [], [], fixedNow),
      authzVersion: 1,
    };
    billing.reconcile.mockResolvedValueOnce(freeSnapshot);
    promoService.redeem.mockRejectedValueOnce(Object.assign(new Error('verified card required'), { code: 'PB006' }));

    const cardRequired = await provisioner.provisionInitialEntitlement({
      userId: USER_ID,
      promoCode: 'B'.repeat(40),
    });
    expect(cardRequired.grantKind).toBe('free');
    expect(cardRequired.promoStatus).toBe('card_required');
  });
});

describe('SelfSignupAccountProvisioner (atomic single-use intent + ToS persistence)', () => {
  it('consumes signup intent once, persists tos_accepted_at, seeds portfolio, and provisions billing', async () => {
    const storage = new InMemoryAuthStorageLayer();
    const acceptedAt = new Date('2026-12-03T18:10:00.000Z');
    const handle = await createSignupIntent(storage, {
      provider: 'github',
      tosAcceptedAt: acceptedAt,
      params: { plan: 'pro', interval: 'year', code: 'C'.repeat(40), client: 'claude-code' },
      now: acceptedAt,
    });

    const tosConsentStore: ITosConsentStore = {
      recordTosAcceptance: jest.fn(async () => undefined),
    };
    const starterPortfolio: IStarterPortfolioProvisioner = {
      provisionForUser: jest.fn(async () => ({ provisionedCount: 4, skippedExisting: false })),
    };
    const billingProvisioner: ISelfSignupBillingProvisioner = {
      provisionInitialEntitlement: jest.fn(async () => ({
        effectiveTier: 'pro' as const,
        grantKind: 'promo' as const,
        promoStatus: 'applied' as const,
      })),
    };

    const provisioner = new SelfSignupAccountProvisioner({
      authStorage: storage,
      tosConsentStore,
      starterPortfolio,
      billingProvisioner,
      now: () => acceptedAt,
    });

    const cookieHeader = `${CONSOLE_SIGNUP_INTENT_COOKIE}=${encodeURIComponent(handle.cookieValue)}`;
    const first = await provisioner.completeIfPresent({
      cookieHeader,
      userId: USER_ID,
      sub: 'github_12345',
      returnTo: '/ui/?welcome=1&plan=pro&interval=year&client=claude-code',
    });

    expect(first.handled).toBe(true);
    expect(first.tosAcceptedAt).toEqual(acceptedAt);
    expect(first.starterElementsProvisioned).toBe(4);
    expect(first.returnTo).toBe('/ui/?welcome=1&plan=pro&interval=year&client=claude-code&promo_status=applied');
    expect(first.returnTo).not.toContain('CCCC');
    expect(tosConsentStore.recordTosAcceptance).toHaveBeenCalledWith(USER_ID, acceptedAt);
    expect(starterPortfolio.provisionForUser).toHaveBeenCalledWith(USER_ID);
    expect(billingProvisioner.provisionInitialEntitlement).toHaveBeenCalledWith({
      userId: USER_ID,
      promoCode: 'C'.repeat(40),
    });

    // Replay of the same signup intent cookie is a no-op (single-use enforcement).
    const replay = await provisioner.completeIfPresent({
      cookieHeader,
      userId: USER_ID,
      sub: 'github_12345',
      returnTo: '/ui/',
    });
    expect(replay.handled).toBe(false);
    expect(tosConsentStore.recordTosAcceptance).toHaveBeenCalledTimes(1);
  });
});

interface DockerfileCopyEntry {
  readonly fromStage: string | null;
  readonly source: string;
  readonly destination: string;
}

function parseDockerfileStages(source: string): Map<string, string[]> {
  const stages = new Map<string, string[]>();
  let currentStage: string | null = null;
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const fromMatch = /^FROM\s+\S+\s+AS\s+([A-Za-z0-9._-]+)$/iu.exec(line);
    if (fromMatch) {
      currentStage = fromMatch[1];
      stages.set(currentStage, []);
      continue;
    }
    if (currentStage) {
      stages.get(currentStage)!.push(line);
    }
  }
  return stages;
}

function normalizeAppRelativePath(rawPath: string): string {
  return rawPath
    .replace(/^\/app\//u, '')
    .replace(/^\.\//u, '')
    .replace(/\/+$/u, '');
}

function extractStageDataCopies(stageLines: readonly string[]): DockerfileCopyEntry[] {
  const entries: DockerfileCopyEntry[] = [];
  for (const line of stageLines) {
    if (!line.startsWith('COPY ')) continue;
    const tokens = line.slice('COPY '.length).trim().split(/\s+/u);
    let fromStage: string | null = null;
    const operands: string[] = [];
    for (const token of tokens) {
      if (token.startsWith('--from=')) {
        fromStage = token.slice('--from='.length);
      } else if (!token.startsWith('--')) {
        operands.push(token);
      }
    }
    if (operands.length < 2) continue;
    const rawDest = operands.at(-1)!;
    const destIsDirTarget = rawDest.endsWith('/');
    const normalizedDest = normalizeAppRelativePath(rawDest);
    for (const rawSrc of operands.slice(0, -1)) {
      const src = normalizeAppRelativePath(rawSrc);
      const dest = destIsDirTarget && path.posix.extname(src) !== ''
        ? path.posix.join(normalizedDest, path.posix.basename(src))
        : normalizedDest;
      if (dest === 'data' || dest.startsWith('data/')) {
        entries.push({ fromStage, source: src, destination: dest });
      }
    }
  }
  return entries;
}

function isAssetCoveredByCopies(copies: readonly DockerfileCopyEntry[], relativePath: string): boolean {
  return copies.some((entry) => {
    if (entry.destination === relativePath) return true;
    return relativePath.startsWith(`${entry.destination}/`);
  });
}

function matchGlobSegment(pattern: string, segment: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === segment;
  const parts = pattern.split('*');
  let cursor = 0;
  if (parts[0] && !segment.startsWith(parts[0])) return false;
  cursor = parts[0].length;
  const lastPart = parts.at(-1)!;
  if (lastPart && !segment.endsWith(lastPart)) return false;
  const limit = segment.length - lastPart.length;
  if (limit < cursor) return false;
  for (let i = 1; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!part) continue;
    const found = segment.indexOf(part, cursor);
    if (found === -1 || found + part.length > limit) return false;
    cursor = found + part.length;
  }
  return true;
}

function matchGlobSegments(
  patternParts: readonly string[],
  pathParts: readonly string[],
  pi = 0,
  si = 0,
): boolean {
  if (pi === patternParts.length) return si === pathParts.length;
  const token = patternParts[pi];
  if (token === '**') {
    if (matchGlobSegments(patternParts, pathParts, pi + 1, si)) return true;
    return si < pathParts.length && matchGlobSegments(patternParts, pathParts, pi, si + 1);
  }
  if (si >= pathParts.length) return false;
  return matchGlobSegment(token, pathParts[si]) && matchGlobSegments(patternParts, pathParts, pi + 1, si + 1);
}

function isCoveredByPackageFiles(filesEntries: readonly string[], relativePath: string): boolean {
  let included = false;
  const pathParts = relativePath.split('/');
  for (const rawEntry of filesEntries) {
    const isNegated = rawEntry.startsWith('!');
    const entry = (isNegated ? rawEntry.slice(1) : rawEntry).replace(/^\.\//u, '').replace(/\/+$/u, '');
    const matched = entry.includes('*')
      ? matchGlobSegments(entry.split('/'), pathParts)
      : entry === relativePath || relativePath.startsWith(`${entry}/`);
    if (matched) {
      included = !isNegated;
    }
  }
  return included;
}

describe('Starter portfolio asset packaging parity', () => {
  const repoRoot = process.cwd();

  it('verifies every declared starter element exists on disk and is packaged in npm files', async () => {
    const pkgJson = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      files?: string[];
    };
    const packageFiles = pkgJson.files ?? [];
    const verifyScript = await readFile(path.join(repoRoot, 'scripts', 'verify-npm-package-assets.mjs'), 'utf8');

    for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
      const diskPath = path.resolve(repoRoot, spec.relativePath);
      const info = await stat(diskPath);
      expect(info.isFile()).toBe(true);
      expect(info.size).toBeGreaterThan(0);
      expect(isCoveredByPackageFiles(packageFiles, spec.relativePath)).toBe(true);
      expect(verifyScript).toContain(`'${spec.relativePath}'`);
    }
  });

  it.each([
    {
      dockerfile: 'docker/Dockerfile',
      dockerignore: '.dockerignore',
      requiresBuilderCopy: true,
    },
    {
      dockerfile: 'docker/Dockerfile.prebuilt',
      dockerignore: 'docker/Dockerfile.prebuilt.dockerignore',
      requiresBuilderCopy: false,
    },
  ])(
    'bundles and loads every starter asset in $dockerfile runtime-assets stage',
    async ({ dockerfile, dockerignore, requiresBuilderCopy }) => {
      const dockerfileSource = await readFile(path.join(repoRoot, dockerfile), 'utf8');
      const dockerignoreSource = await readFile(path.join(repoRoot, dockerignore), 'utf8');
      const stages = parseDockerfileStages(dockerfileSource);

      // Ensure dockerignore does not exclude any starter asset directory or file.
      const ignorePatterns = dockerignoreSource
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('#'));
      for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
        const assetDir = path.posix.dirname(spec.relativePath);
        expect(ignorePatterns).not.toContain('data/');
        expect(ignorePatterns).not.toContain('data');
        expect(ignorePatterns).not.toContain(`${assetDir}/`);
        expect(ignorePatterns).not.toContain(assetDir);
        expect(ignorePatterns).not.toContain(spec.relativePath);
      }

      if (requiresBuilderCopy) {
        const builderLines = stages.get('builder') ?? [];
        const builderDataCopies = extractStageDataCopies(builderLines);
        for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
          expect(isAssetCoveredByCopies(builderDataCopies, spec.relativePath)).toBe(true);
        }
      }

      const runtimeAssetsLines = stages.get('runtime-assets') ?? [];
      const runtimeDataCopies = extractStageDataCopies(runtimeAssetsLines);
      expect(runtimeDataCopies.length).toBeGreaterThan(0);
      for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
        expect(isAssetCoveredByCopies(runtimeDataCopies, spec.relativePath)).toBe(true);
      }

      const productionLines = stages.get('production') ?? [];
      expect(
        productionLines.some(line => line.includes('COPY --from=runtime-assets') && line.endsWith(' /app /app')),
      ).toBe(true);

      // Simulate the distroless /app tree with ONLY the data/ paths copied by this Dockerfile's
      // runtime-assets stage (and a dist/ locator tree with no src/ tree present).
      const simulatedAppRoot = await mkdtemp(path.join(tmpdir(), 'starter-portfolio-docker-parity-'));
      try {
        await mkdir(path.join(simulatedAppRoot, 'dist', 'paths'), { recursive: true });
        for (const copyEntry of runtimeDataCopies) {
          const srcPath = path.resolve(repoRoot, copyEntry.source);
          const dstPath = path.resolve(simulatedAppRoot, copyEntry.destination);
          await mkdir(path.dirname(dstPath), { recursive: true });
          await cp(srcPath, dstPath, { recursive: true });
        }

        const compiledLocatorUrl = pathToFileURL(
          path.join(simulatedAppRoot, 'dist', 'paths', 'PackageResourceLocator.js'),
        ).href;
        const prodLocator = new PackageResourceLocator(compiledLocatorUrl);
        const loaded = await loadBundledStarterElements(DEFAULT_STARTER_ELEMENT_SPECS, prodLocator);

        expect(loaded).toHaveLength(DEFAULT_STARTER_ELEMENT_SPECS.length);
        for (const spec of DEFAULT_STARTER_ELEMENT_SPECS) {
          const match = loaded.find(item => item.elementType === spec.elementType && item.name === spec.name);
          expect(match).toBeDefined();
          expect(match!.rawContent.trim().length).toBeGreaterThan(50);
        }
      } finally {
        await rm(simulatedAppRoot, { recursive: true, force: true });
      }
    },
  );
});
