import { describe, it, expect } from '@jest/globals';
import { toJsonData } from '../../../src/utils/jsonData.js';

describe('toJsonData', () => {
  it('converts a Date to its ISO string', () => {
    expect(toJsonData({ last_sync: new Date('2026-01-02T03:04:05.000Z') }))
      .toEqual({ last_sync: '2026-01-02T03:04:05.000Z' });
  });

  it('drops an object key whose value is undefined', () => {
    const data = toJsonData({ kept: 1, dropped: undefined }) as Record<string, unknown>;
    expect(Object.keys(data)).toEqual(['kept']);
  });

  it('turns undefined inside an array into null', () => {
    expect(toJsonData([1, undefined, 3])).toEqual([1, null, 3]);
  });

  it('turns NaN into null', () => {
    expect(toJsonData({ ratio: Number.NaN })).toEqual({ ratio: null });
  });

  it('returns a new object, not the input', () => {
    const input = { nested: { value: 1 } };
    const data = toJsonData(input) as typeof input;
    expect(data).toEqual(input);
    expect(data).not.toBe(input);
    expect(data.nested).not.toBe(input.nested);
  });

  it.each([
    ['undefined', undefined],
    ['a function', () => 1],
    ['a symbol', Symbol('x')],
  ])('throws a SyntaxError for %s at the top level', (_label, value) => {
    expect(() => toJsonData(value)).toThrow(SyntaxError);
  });

  it('throws a TypeError for a circular value', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => toJsonData(circular)).toThrow(TypeError);
  });

  it('throws a TypeError for a BigInt', () => {
    expect(() => toJsonData({ count: BigInt(1) })).toThrow(TypeError);
  });
});
