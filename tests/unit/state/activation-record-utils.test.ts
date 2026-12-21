import { describe, expect, it } from '@jest/globals';
import {
  normalizeActivationInput, normalizePersistedActivation, removeActivationRecords, upsertActivationRecord,
} from '../../../src/state/activation-record-utils.js';
import type { PersistedActivation } from '../../../src/state/IActivationStateStore.js';

const activation = (extra: Partial<PersistedActivation>): PersistedActivation =>
  ({ name: 'Shared', activatedAt: '2026-10-21T00:00:00Z', ...extra });

describe('activation lookup keys', () => {
  it.each([
    '', '  ', '.', '..', '../bad.md', 'sub/file.md', 'sub\\file.md', 'C:bad.md', '/etc/passwd',
    '%2E%2E%2Fbad.md', 'a\0b', 'a\u202eb', 'a\u200bb', 'a\u2028b', 'a\u2029b', 'a'.repeat(256),
  ])('rejects the entire record for unsafe filename or identity %j', value => {
    for (const record of [
      activation({ filename: value }),
      activation({ filename: 'safe.md', identity: { kind: 'file', value } }),
      activation({ identity: { kind: 'database', value } }),
    ]) {
      expect(normalizeActivationInput(record.name, record.filename, record.identity)).toBeUndefined();
      expect(normalizePersistedActivation(record)).toBeUndefined();
    }
  });

  it('does not silently discard malformed legacy keys or coerce non-string names', () => {
    for (const invalid of [{ name: 42 }, { filename: 42 }, { identity: null }, { identity: { kind: 'file', value: 42 } }]) {
      expect(normalizePersistedActivation({ name: 'Safe', ...invalid })).toBeUndefined();
    }
  });

  it('preserves legitimate filenames and database row IDs', () => {
    const filename = 'résumé 2.0.md';
    const file = { kind: 'file' as const, value: filename };
    const database = { kind: 'database' as const, value: '11111111-1111-4111-8111-111111111111' };
    expect(normalizeActivationInput('Shared', filename, file)).toEqual({ name: 'Shared', filename, identity: file });
    expect(normalizePersistedActivation(activation({ identity: database }))).toEqual(activation({ identity: database }));
  });
});

describe('exact activation removal with legacy records', () => {
  it.each(['file', 'database'] as const)('does not broaden a %s identity match into legacy display-name matches', kind => {
    const identity = { kind, value: 'target' };
    const target = activation({ identity });
    const otherFile = activation({ filename: 'other.md' });
    const ambiguousName = activation({});
    expect(removeActivationRecords([otherFile, ambiguousName, target], { name: 'Shared', identity }).records)
      .toEqual([otherFile, ambiguousName]);
  });

  it('does not broaden a filename match into an ambiguous name-only match', () => {
    const target = activation({ filename: 'target.md' });
    const ambiguous = activation({});
    expect(removeActivationRecords([ambiguous, target], { name: 'Shared', filename: 'target.md' }).records)
      .toEqual([ambiguous]);
  });

  it('can remove an exact legacy filename using a file identity', () => {
    const target = activation({ filename: 'target.md' });
    const other = activation({ filename: 'other.md' });
    expect(removeActivationRecords([other, target], { name: 'Shared', identity: { kind: 'file', value: 'target.md' } }).records)
      .toEqual([other]);
  });

  it('preserves the unique name-only upgrade fallback without overriding a conflicting durable key', () => {
    const input = { name: 'Shared', identity: { kind: 'file' as const, value: 'target.md' } };
    expect(removeActivationRecords([activation({})], input).records).toEqual([]);
    const other = activation({ filename: 'other.md' });
    expect(removeActivationRecords([other], input).records).toEqual([other]);
  });
  it.each([false, true])('conditional removal preserves a newer same-key lifetime (deactivated=%s)', deactivated => {
    const input = { name: 'Shared', filename: 'target.md' };
    let records: PersistedActivation[] = [];
    upsertActivationRecord(records, 'persona', input, 'same-timestamp');
    const captured = records[0];
    if (deactivated) records = removeActivationRecords(records, input).records;
    upsertActivationRecord(records, 'persona', input, 'same-timestamp');
    const result = removeActivationRecords(records, input, captured);
    expect(result.removed).toBe(false);
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).not.toBe(captured);
  });

  it('conditional removal never widens to another same-name record', () => {
    const captured = activation({});
    const other = activation({ filename: 'other.md' });
    expect(removeActivationRecords([captured, other], { name: 'Shared' }, captured))
      .toEqual({ records: [other], removed: true });
  });

});
