import { env } from './env.js';

export type RuntimeTransportName = 'stdio' | 'streamable-http';
export type ProcessRunMode = RuntimeTransportName | 'web';
/** Constant form of the streamable-http transport name. Used in /healthz,
 *  /readyz, and runtime selection — extracted so changes (or typos) can't
 *  drift across the multiple emission sites. */
export const STREAMABLE_HTTP: RuntimeTransportName = 'streamable-http';

/**
 * Each fact records that this process admitted the corresponding start. It is
 * set synchronously at the start of the guarded entry point (startWebServer,
 * openPortfolioBrowser, startStreamableHttpServer or createStreamableHttpRuntime),
 * before that entry point performs any setup of its own.
 * Production never clears it, even if startup
 * fails or the listener closes, so incompatible overlapping starts cannot both
 * pass admission. Configuration is read once at process start, so an admission
 * cannot become stale.
 */
let httpRuntimeAdmitted = false;
let legacyConsoleAdmitted = false;
export type SharedPortfolio =
  | { readonly kind: 'flat'; readonly anchor: string }
  | { readonly kind: 'override'; readonly anchor: string; readonly portfolio: string };

let sharedPortfolio: SharedPortfolio | undefined;

/** The first shared portfolio remains a process-wide admission fact. */
export function recordSharedPortfolio(layout: SharedPortfolio): void {
  sharedPortfolio ??= layout;
}

export function getSharedPortfolio(): SharedPortfolio | undefined {
  return sharedPortfolio;
}

export function hasHttpRuntimeAdmitted(): boolean {
  return httpRuntimeAdmitted;
}

export function hasLegacyConsoleAdmitted(): boolean {
  return legacyConsoleAdmitted;
}

export function markHttpRuntimeAdmitted(): void {
  httpRuntimeAdmitted = true;
}

export function markLegacyConsoleAdmitted(): void {
  legacyConsoleAdmitted = true;
}

export function getRequestedTransportName(): RuntimeTransportName {
  if (process.argv.includes('--streamable-http') || process.argv.includes('--http')) {
    return STREAMABLE_HTTP;
  }

  return env.DOLLHOUSE_TRANSPORT;
}

export function getProcessRunMode(): ProcessRunMode {
  if (hasHttpRuntimeAdmitted()) return STREAMABLE_HTTP;
  if (process.argv.includes('--web')) return 'web';
  return getRequestedTransportName();
}

/** Reset admission facts for tests only. @internal */
export function _resetTransportAdmissions(): void {
  httpRuntimeAdmitted = false;
  legacyConsoleAdmitted = false;
  sharedPortfolio = undefined;
}
