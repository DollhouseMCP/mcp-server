import { expect, it } from '@jest/globals';
import { CollectionPathInvalidError } from '../../../src/collection/CollectionErrors.js';
import { collectionInstallHint, isInstallableCollectionPath, resolveCollectionElementType } from '../../../src/collection/collectionPath.js';
import { ElementType } from '../../../src/portfolio/types.js';

it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])('rejects inherited segment %s', segment => {
  const path = `library/${segment}/sample.md`;
  expect(() => resolveCollectionElementType(path)).toThrow(CollectionPathInvalidError);
  expect(isInstallableCollectionPath(path)).toBe(false);
  expect(collectionInstallHint(path)).toBe('');
});

it.each([
  ['library/skills/_draft.md', false],
  ['library/skills/nested/_draft.md', false],
  ['library/skills/nested/sample.md', true],
  ['library/memories/sample.yml', true],
] as const)('checks the local install filename for %s', (path, valid) => {
  expect(isInstallableCollectionPath(path)).toBe(valid);
  expect(collectionInstallHint(path).includes('install_collection_content')).toBe(valid);
});

it('keeps type resolution independent of the local filename constraint', () => {
  expect(resolveCollectionElementType('library/skills/_draft.md')).toBe(ElementType.SKILL);
});
