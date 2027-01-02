import { describe, expect, it } from '@jest/globals';
import { formatTiming, probeTiming, withinPackedVersionLimit } from '../../../scripts/ci/cli-info-probe.cjs';

describe('CLI information probe timing (#3619)', () => {
  const start = 12_345_678_901n;

  it('measures and reports both events from the same start', () => {
    const timing = probeTiming(start, start + 10_000_000n, start + 12_500_000n);
    expect(timing).toEqual({ exitNs: 10_000_000n, closeNs: 12_500_000n });
    expect(formatTiming(timing)).toBe('spawn to exit: 10 ms, spawn to close: 12.5 ms');
    expect(withinPackedVersionLimit(timing)).toBe(true);
  });

  it('rejects a fast exit followed by late pipe closure in packed CI', () => {
    const timing = probeTiming(start, start + 1n, start + 750_000_000n);
    expect(withinPackedVersionLimit(timing)).toBe(false);
  });

  it('requires an exit event even when close is immediate', () => {
    expect(() => probeTiming(start, undefined, start)).toThrow('without an exit event');
  });

  it('checks each packed deadline independently at nanosecond precision', () => {
    const below = 499_999_999n;
    const limit = 500_000_000n;
    expect(withinPackedVersionLimit({ exitNs: below, closeNs: below })).toBe(true);
    expect(withinPackedVersionLimit({ exitNs: below, closeNs: limit })).toBe(false);
    expect(withinPackedVersionLimit({ exitNs: limit, closeNs: below })).toBe(false);
  });

  it('allows slower shims up to the separate five-second hang deadline through close', () => {
    const timing = probeTiming(start, start + 600_000_000n, start + 4_999_999_999n);
    expect(timing.closeNs).toBe(4_999_999_999n);
    expect(withinPackedVersionLimit(timing)).toBe(false);
    expect(() => probeTiming(start, start + 1n, start + 5_000_000_000n)).toThrow('hang deadline');
  });
});
