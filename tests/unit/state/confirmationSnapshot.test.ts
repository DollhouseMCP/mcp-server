import { describe, expect, it } from '@jest/globals';
import { emptyConfirmationSnapshot, mergeConfirmationSnapshot } from '../../../src/state/confirmationSnapshot.js';

describe('atomic confirmation snapshot deltas', () => {
  it('preserves unseen records, decisions and prompt state while merging only this writer additions', () => {
    const base = { ...emptyConfirmationSnapshot(), cliApprovals: [['a', { consumed: false }]] };
    const next = { ...base, cliApprovals: [['a', { consumed: false, optional: undefined }], ['b', { consumed: false }]] };
    const current = { ...base, cliApprovals: [['a', { consumed: true, approvedAt: 'now' }], ['c', { consumed: false }]], permissionPromptActive: true };
    expect(mergeConfirmationSnapshot(base, next, current)).toEqual({ ...current, cliApprovals: [['a', { consumed: true, approvedAt: 'now' }], ['c', { consumed: false }], ['b', { consumed: false }]] });
  });
  it('compares JSON-compatible records without cloning, ignoring nested optional keys and property order', () => {
    const base = { ...emptyConfirmationSnapshot(), cliApprovals: [['a', { detail: { nested: undefined, values: [undefined, 1] }, consumed: false }]] };
    const next = { ...base, cliApprovals: [['a', { consumed: false, detail: { values: [null, 1] } }]] };
    const current = { ...base, cliApprovals: [['a', { consumed: true }]] };
    expect(mergeConfirmationSnapshot(base, next, current)).toEqual(current);
  });
  it('refuses overlapping stale decisions or deletes rather than losing concurrent approval state', () => {
    const base = { ...emptyConfirmationSnapshot(), cliApprovals: [['a', { consumed: false }]] };
    const latest = { ...base, cliApprovals: [['a', { consumed: true }]] };
    expect(() => mergeConfirmationSnapshot(base, { ...base, cliApprovals: [['a', { consumed: false, approvedAt: 'stale' }]] }, latest)).toThrow('Concurrent');
    expect(() => mergeConfirmationSnapshot(base, { ...base, cliApprovals: [] }, latest)).toThrow('Concurrent');
  });
  it('rejects duplicate/corrupt persisted entries and accepts identical concurrent outcomes', () => {
    const base = emptyConfirmationSnapshot(), next = { ...base, cliApprovals: [['a', { consumed: false }]] };
    expect(mergeConfirmationSnapshot(base, next, next)).toEqual(next);
    expect(() => mergeConfirmationSnapshot(base, next, { ...next, cliApprovals: [...next.cliApprovals, ...next.cliApprovals] })).toThrow('Invalid');
  });
});
