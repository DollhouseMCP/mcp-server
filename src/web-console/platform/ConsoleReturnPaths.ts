/** Where a console sign-in lands when no (valid) `return_to` was supplied: the console UI, not the `/` JSON metadata. */
export const DEFAULT_CONSOLE_RETURN_PATH = '/ui/';

export function normalizeConsoleReturnPath(value: unknown, fallback = DEFAULT_CONSOLE_RETURN_PATH): string {
  if (typeof value !== 'string' || value === '') return fallback;
  if (!isSafeConsoleReturnPath(value)) return fallback;
  return value;
}

export function isSafeConsoleReturnPath(value: string): boolean {
  return value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.includes('\\') &&
    !/[\r\n]/.test(value);
}
