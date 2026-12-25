import { describe, expect, it } from '@jest/globals';
import { PortfolioSyncComparer } from '../../../src/sync/PortfolioSyncComparer.js';
import { loadIssue } from '../../../src/security/contentRejection.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { ElementUnreadableError } from '../../../src/elements/base/ElementReadError.js';

const skill = ElementType.SKILL;
const remote = (name: string) => ({name, path: `skills/${name}.md`, lastModified: new Date('2030-01-01')});
const failure = (reference?: string, candidateNames?: string[]) => ({reference, candidateNames, error: new ElementUnreadableError('Unreadable')});
const run = (mode: string, report: any, locals: any[] = [], names = ['X', 'New']) =>
  (new PortfolioSyncComparer().compareElements as any)(new Map([[skill, names.map(remote)],
    [ElementType.PERSONA, [{name: 'Other', path: 'personas/other.md'}]]]), new Map([[skill, locals]]), mode, new Map([[skill, report]]));

describe.each(['additive', 'mirror', 'backup'])('%s failure-aware planning', mode => {
  it.each([['x.md', undefined], ['renamed/custom.md', ['X']], ['unrelated.md', ['x']]])('blocks possible name X held by %s', (reference, candidateNames) => {
    const report = {items: [], complete: false, authoritative: true, failures: [failure(reference as string, candidateNames as string[])]};
    const result = run(mode, report);
    expect(result.toAdd.map((a: any) => a.name)).toEqual(['New', 'Other']);
    expect(result.toSkip).toEqual([expect.objectContaining({name: 'X', reason: expect.stringContaining('local definition unreadable: skills/')} )]);
  });
  it.each(['unattributed', 'nonauthoritative'])('blocks the entire type for %s evidence', kind => {
    const report = {items: [], complete: false, authoritative: kind !== 'nonauthoritative',
      failures: [failure(kind === 'unattributed' ? undefined : 'x.md')]};
    const result = run(mode, report, [{name: 'Bar', filePath: 'bar.md'}]);
    expect(result.toAdd.map((a: any) => a.name)).toEqual(['Other']);
    expect(result.toDelete).toEqual([]);
    expect(result.toUpdate).toEqual([]);
    expect(result.toSkip.every((a: any) => a.reason.includes('unreadable'))).toBe(true);
  });
});
it('deletes only the certified local survivor and marks mirror incomplete', () => {
  const result = run('mirror', {items: [], complete: false, authoritative: true, failures: [failure('foo.md')]},
    [{name: 'Bar', filePath: 'alternate.md'}], ['Foo']);
  expect(result.toDelete).toEqual([expect.objectContaining({name: 'Bar', localReference: 'alternate.md'})]);
  expect(result.localFailures).toEqual([expect.objectContaining({type: skill, reference: 'foo.md'})]);
});

it('reports the classified first failure reason, without a raw parser cause', () => {
  const error = new ElementUnreadableError('Unreadable', {cause: new Error('secret raw YAML'),
    failures: [{reference: 'x.md', reason: 'Definition content could not be read or validated', contentRejected: true}]});
  const result = run('backup', {items: [], complete: false, authoritative: true, failures: [{reference: 'x.md', error}]});
  expect(result.localFailures[0].reason).toBe('Definition content could not be read or validated');
  expect(JSON.stringify(result)).not.toContain('secret raw YAML');
});

it('keeps only verified field reasons in the sync plan', () => {
  const verified = loadIssue('description contains a blocked pattern');
  const failures = [verified, {description: 'private field text'}].map((issue, index) => {
    const reference = index + '.md';
    const error = new ElementUnreadableError('private diagnostic', {
      failures: [{reference, reason: 'private parser error', loadIssue: issue}],
    });
    return {reference, error};
  });
  const result = run('backup', {items: [], complete: false, authoritative: true, failures});
  expect(result.localFailures[0].loadIssue).toBe(verified);
  expect(result.localFailures[0].reason).toBe(verified.description);
  expect(result.localFailures[1].reason).toBe('Definition could not be read or validated');
  expect(JSON.stringify(result)).not.toContain('private');
});
