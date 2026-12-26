import { legacyFilenameStem, slugNameKey } from '../storage/ElementNameKeys.js';

/** Shared console discovery spelling; these names are hints, never storage authority. */
export function canonicalizePortfolioName(value: string): string {
  return value.trim().toLowerCase().replace(/\.md$|\.ya?ml$/u, '');
}

export function portfolioFilenameStem(value: string): string {
  return slugNameKey(value);
}

export function matchesPortfolioName(actual: string, requested: string): boolean {
  if (canonicalizePortfolioName(actual) === canonicalizePortfolioName(requested)) return true;
  // Guarded reads must also account for unsanitized punctuation aliases in old records.
  const legacy = legacyFilenameStem(actual);
  if (legacy && !/\P{ASCII}/u.test(actual + requested) && legacy === legacyFilenameStem(requested)) return true;
  const actualStem = portfolioFilenameStem(actual);
  const requestedStem = portfolioFilenameStem(requested);
  return actualStem.length > 0 && requestedStem.length > 0 && actualStem === requestedStem;
}
