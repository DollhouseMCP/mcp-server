import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { mkdtemp, mkdir, rm, symlink, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FlatPathResolver } from '../../../src/paths/FlatPathResolver.js';
import { PerUserPathResolver } from '../../../src/paths/PerUserPathResolver.js';
import { PackageResourceLocator } from '../../../src/paths/PackageResourceLocator.js';
const actual = await import('../../../src/utils/pathSecurity.js');
const canonicalize = jest.fn(actual.canonicalizePath);
jest.unstable_mockModule('../../../src/utils/pathSecurity.js', () => ({ ...actual, canonicalizePath: canonicalize }));
const { PathService } = await import('../../../src/paths/PathService.js');
let home: string;
beforeEach(async () => { home = await mkdtemp(path.join(os.tmpdir(), 'path-trust-')); canonicalize.mockReset().mockImplementation(actual.canonicalizePath); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });
function service() {
  return new PathService({ userResolver: new PerUserPathResolver(home), packageLocator: new PackageResourceLocator(),
    userIdResolver: () => 'alice', layoutDecision: 'database' });
}
it('compares both paths once at first use for each distinct base', async () => {
  await mkdir(path.join(home, 'portfolio'));
  const base = path.join(home, 'alias'); await symlink(path.join(home, 'portfolio'), base, 'junction');
  const paths = service(); expect(canonicalize).not.toHaveBeenCalled();
  expect(paths.getUserElementTrustRoot(base, paths.getUserPortfolioDir())).toEqual({ root: home, submission: 'tenant' });
  expect(canonicalize.mock.calls.map(([directory]) => directory)).toEqual([base, path.join(home, 'portfolio')]);
  expect(paths.getUserElementTrustRoot(base, paths.getUserPortfolioDir())).toEqual({ root: home, submission: 'tenant' });
  expect(canonicalize).toHaveBeenCalledTimes(2);
  const override = path.join(home, 'override');
  expect(paths.getUserElementTrustRoot(override, paths.getUserPortfolioDir())).toBeNull();
  expect(paths.getUserElementTrustRoot(override, paths.getUserPortfolioDir())).toBeNull();
  expect(canonicalize).toHaveBeenCalledTimes(4);
});
it('trusts identical resolved paths without canonicalization even when it would fail', () => {
  canonicalize.mockImplementation(() => { throw Object.assign(new Error('Unavailable'), { code: 'EACCES' }); });
  const paths = service();
  const direct = path.join(home, 'portfolio');
  const alternate = `${path.join(home, 'unused')}${path.sep}..${path.sep}portfolio`;
  expect(alternate).not.toBe(direct);
  expect(paths.getUserElementTrustRoot(direct, paths.getUserPortfolioDir())).toEqual({ root: home, submission: 'tenant' });
  expect(paths.getUserElementTrustRoot(alternate, paths.getUserPortfolioDir())).toEqual({ root: home, submission: 'tenant' });
  expect(canonicalize).not.toHaveBeenCalled();
});
it.each(['old', 'new'])('compares a retargeted default alias with the %s target at first use', async target => {
  const oldTarget = path.join(home, 'old'), newTarget = path.join(home, 'new'), alias = path.join(home, 'portfolio');
  await mkdir(oldTarget); await mkdir(newTarget); await symlink(oldTarget, alias, 'junction');
  const paths = service();
  await unlink(alias); await symlink(newTarget, alias, 'junction');
  const base = target === 'old' ? oldTarget : newTarget;
  const expected = target === 'old' ? null : { root: home, submission: 'tenant' };
  expect(paths.getUserElementTrustRoot(base, paths.getUserPortfolioDir())).toEqual(expected);
  expect(canonicalize).toHaveBeenCalledTimes(2);
  await unlink(alias); await symlink(oldTarget, alias, 'junction');
  expect(paths.getUserElementTrustRoot(base, paths.getUserPortfolioDir())).toEqual(expected);
  expect(canonicalize).toHaveBeenCalledTimes(2);
});
it.each(['anchor', 'base'])('keeps the base when canonicalizing the %s fails at first use', stage => {
  const base = path.join(home, 'alias'), defaultPortfolio = path.join(home, 'portfolio');
  const paths = service();
  canonicalize.mockImplementation(directory => {
    if (directory === (stage === 'anchor' ? defaultPortfolio : base)) throw Object.assign(new Error('Unavailable'), { code: 'EACCES' });
    return actual.canonicalizePath(directory);
  });
  expect(paths.getUserElementTrustRoot(base, paths.getUserPortfolioDir())).toBeNull();
  expect(canonicalize).toHaveBeenCalledTimes(2);
  expect(paths.getUserElementTrustRoot(base, paths.getUserPortfolioDir())).toBeNull();
  expect(canonicalize).toHaveBeenCalledTimes(2);
});

it('skips a bare flat portfolio at the base or under an unrelated override', () => {
  const paths = new PathService({
    userResolver: new FlatPathResolver(home),
    packageLocator: new PackageResourceLocator(),
    userIdResolver: () => 'alice',
  });
  const flat = paths.getUserPortfolioDir();
  expect(paths.getUserElementTrustRoot(flat, flat)).toBeNull();
  expect(paths.getUserElementTrustRoot(path.join(home, 'other'), flat)).toBeNull();
});

it('checks the candidate shape even after matching a base', () => {
  const paths = service();
  expect(paths.getUserElementTrustRoot(home, paths.getUserPortfolioDir())).toEqual({ root: home, submission: 'base' });
  const malformed = path.join(home, 'other', 'alice', 'portfolio');
  expect(() => paths.getUserElementTrustRoot(home, malformed)).toThrow('Unexpected per-user portfolio path');
});
