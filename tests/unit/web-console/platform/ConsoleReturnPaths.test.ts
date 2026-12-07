import { describe, expect, it } from '@jest/globals';
import {
  DEFAULT_CONSOLE_RETURN_PATH,
  isSafeConsoleReturnPath,
  normalizeConsoleReturnPath,
} from '../../../../src/web-console/platform/ConsoleReturnPaths.js';

describe('ConsoleReturnPaths', () => {
  it('defaults to the console UI, not the root JSON metadata', () => {
    expect(DEFAULT_CONSOLE_RETURN_PATH).toBe('/ui/');
    expect(normalizeConsoleReturnPath(undefined)).toBe('/ui/');
    expect(normalizeConsoleReturnPath('')).toBe('/ui/');
    expect(normalizeConsoleReturnPath(42)).toBe('/ui/');
  });

  it('keeps explicit valid return paths intact', () => {
    for (const path of ['/signup', '/ui/?welcome=1', '/ui/dashboard', '/']) {
      expect(normalizeConsoleReturnPath(path)).toBe(path);
    }
  });

  it('falls back (open-redirect guard) for unsafe paths and honours a caller fallback', () => {
    for (const unsafe of ['//evil.example', 'https://evil.example', String.raw`/\evil.example`, '/a\r\nb', 'relative']) {
      expect(isSafeConsoleReturnPath(unsafe)).toBe(false);
      expect(normalizeConsoleReturnPath(unsafe)).toBe('/ui/');
      expect(normalizeConsoleReturnPath(unsafe, '/custom')).toBe('/custom');
    }
  });
});
