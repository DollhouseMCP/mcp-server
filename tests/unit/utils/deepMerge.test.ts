import {describe, it, expect} from '@jest/globals';
import {runInNewContext} from 'node:vm';
import {deepMerge} from '../../../src/utils/deepMerge.js';

describe('deepMerge object ownership', () => {
  class Value { constructor(readonly value: number) {} }
  it.each([
    [new Map([['old', 1]]), new Map([['new', 2]])],
    [new Set([1]), new Set([2])],
    [new Date(0), new Date(1)],
    [new Value(1), new Value(2)],
  ])('replaces non-plain values without losing their identity', (before, after) => {
    expect(deepMerge({value: before}, {value: after}).value).toBe(after);
  });
  it('merges plain objects from other realms and structured clones', () => {
    for (const value of [runInNewContext('({keep: true, change: "old"})'), structuredClone({keep: true, change: 'old'})]) {
      expect(deepMerge({value}, {value: {change: 'new'}})).toEqual({value: {keep: true, change: 'new'}});
    }
  });
  it('recurses into plain and null-prototype objects without mutating either input', () => {
    const before = {value: Object.assign(Object.create(null), {a: 1})};
    const after = {value: {b: 2}};
    expect(deepMerge(before, after)).toEqual({value: {a: 1, b: 2}});
    expect(before.value).toEqual({a: 1});
    expect(after.value).toEqual({b: 2});
  });
});
