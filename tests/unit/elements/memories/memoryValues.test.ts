import { expect, it } from '@jest/globals';
import { applyMemoryValues, assertMemoryValues, correctStoredMemory } from '../../../../src/elements/memories/memoryValues.js';
import { prepareStoredMemory } from '../../../../src/elements/memories/storedMemoryValues.js';
import { SecureYamlParser } from '../../../../src/security/secureYamlParser.js';
import { Memory } from '../../../../src/elements/memories/Memory.js';
import { createTestMetadataService } from '../../../helpers/di-mocks.js';

const metadataService = createTestMetadataService();
const name = 'Memory values';

it.each([
  ['maxEntries', 0, 1000], ['maxEntries', Number.NaN, 1000], ['maxEntries', null, 1000],
  ['maxEntries', 5000, 1000], ['maxEntries', '100', 100], ['maxEntries', Number.POSITIVE_INFINITY, 1000],
  ['privacyLevel', 'unknown', 'private'], ['onFull', 'typo', 'error'], ['storageBackend', '', 'memory'],
  ...[null, false, '', Number.NaN, 'NaN', '+NaN', '-nan', '30d', '6m', '1y'].map(value => ['retentionDays', value, 999999]),
] as [string, unknown, unknown][])('distinguishes stored from new %s %p', (field, value, expected) => {
  const data = {name, [field]: value};
  expect(() => assertMemoryValues(data)).toThrow(field);
  const memory = new Memory(data, metadataService);
  expect(memory.definitionErrors()).toEqual(expect.arrayContaining([expect.objectContaining({field})]));
  const document = {metadata: structuredClone(data), extensions: {[field]: value}};
  correctStoredMemory(document);
  expect(document.metadata[field]).toBe(expected);
  if (field !== 'storageBackend') expect(document.extensions[field]).toBe(expected);
  assertMemoryValues(document.metadata);
  const once = structuredClone(document);
  correctStoredMemory(document);
  expect(document).toEqual(once);
});

it.each(['1.5','-1','1e2','  ','0','9999999',0,1.5,-1,Infinity])('requires repair of %p before appending', async retentionDays => {
  const fields = {name, retentionDays};
  correctStoredMemory(fields);
  const memory = new Memory(fields as never, metadataService);
  await expect(memory.addEntry('Refused entry')).rejects.toThrow('retentionDays');
  expect(memory.getEntries().size).toBe(0);
  applyMemoryValues(fields, {retentionDays: '30'});
  expect(fields.retentionDays).toBe(30);
  assertMemoryValues(fields);
});

it.each([['30', 30], ['30d', 999999], ['-NaN', 999999], [false, 999999], [null, 999999]] as const)(
  'preserves implicit full behavior for %p', (retentionDays, expected) => {
    const fields = {name, retentionDays};
    correctStoredMemory(fields);
    const memory = new Memory(fields as never, metadataService);
    expect(memory.metadata.retentionDays).toBe(expected);
    expect(memory.getOnFullPolicy()).toBe(expected === 30 ? 'evict_oldest' : 'error');
  });

it.each([30,'30d','1 year','perpetual','7days'])('normalizes only the policy default %p', value => {
  const policy = {default: value, byTag: {work: '6m'}};
  const fields = {retention_policy: policy};
  expect(() => assertMemoryValues(fields)).toThrow('retention_policy.default');
  correctStoredMemory(fields);
  expect(fields.retention_policy.byTag).toEqual({work: '6m'});
  expect(fields.retention_policy.default).toBe(value === 30 ? '30 days' : value === '7days' ? '7 days' : 'permanent');
  assertMemoryValues(fields);
});

it('preserves an explicit replacement over the legacy spelling and keeps siblings', () => {
  const target = {storage_backend: 'invalid', retention_policy: {default: '1 day', by_tag: {a: '1y'}}};
  applyMemoryValues(target, {storageBackend: 'indexed', retentionDays: 22});
  expect(target).toEqual({storageBackend: 'indexed', retentionDays: 22, retention_policy: {by_tag: {a: '1y'}}});
  assertMemoryValues(target);
});

it.each(['extra: 9007199254740993', 'entries: [{metadata: {counter: 9007199254740993}}]'])(
  'avoids a lossy rewrite of %s and preserves valid bytes', field => {
    const raw = 'name: example\n# retained\n' + field + '\n';
    expect(prepareStoredMemory(raw)).toBe(raw);
    expect(prepareStoredMemory(raw + 'privacyLevel: bad\n')).toBe(raw + 'privacyLevel: bad\n');
  });

it.each([['30d', 999999], ['7days', 7]] as const)('repairs a policy-only %s mirror', (value, days) => {
  const doc = {metadata: {retention_policy: {default: value}}, extensions: {retentionDays: 10}};
  correctStoredMemory(doc);
  expect(doc.extensions.retentionDays).toBe(days);
  expect(doc.metadata).not.toHaveProperty('retentionDays');
});

it.each(['priority: .nan', 'maxEntries: .nan', 'retentionDays: -.inf', 'retention_policy: {default: .nan}'])(
  'only qualifies stored scalar %s in memory configuration', value => {
    const stored = {numericPolicy: 'stored-memory-fidelity', contentPolicy: 'structure-only'} as const;
    expect(() => SecureYamlParser.parseRawYaml(value, stored)).not.toThrow();
    expect(() => SecureYamlParser.parseRawYaml('metadata: {' + value + '}', stored)).not.toThrow();
    expect(() => SecureYamlParser.parseRawYaml(value, {...stored, numericPolicy:'read-fidelity'})).toThrow();
    expect(() => SecureYamlParser.parseRawYaml('entries: [{' + value + '}]', stored)).toThrow();
    expect(() => SecureYamlParser.parseRawYaml(value + '\nother: 9007199254740993', stored)).toThrow();
  });

it('preserves valid policy-only source bytes without adding a direct spelling', () => {
  const source = 'name: Example\nretention_policy: {default: "30 days"} # keep comment\nentries: []\n';
  expect(prepareStoredMemory(source)).toBe(source);
});

it.each(['extensions: {maxEntries: .nan}', 'extensions: {priority: .nan}',
  'metadata: {maxEntries: .nan}\nextensions: {maxEntries: .inf}', 'metadata: {other: {retentionDays: .inf}}'])(
  'does not qualify an unmatched scalar in %s', source => {
    expect(() => SecureYamlParser.parseRawYaml(source, {numericPolicy: 'stored-memory-fidelity'})).toThrow();
  });
