import { formatOperationCall } from '../utils/operationCall.js';
import { getActiveProcessGitHubTokenVar } from '../security/tokenManager.js';
import path from 'node:path';
import { ALL_AUTH_METHOD_IDS } from '../auth/embedded-as/AuthMethodFactory.js';
import { logger } from '../utils/logger.js';
import { admitToolRuntime, env } from '../config/env.js';
import { getProcessRunMode, hasHttpRuntimeAdmitted, hasLegacyConsoleAdmitted,
  markHttpRuntimeAdmitted, markLegacyConsoleAdmitted, getSharedPortfolio, type SharedPortfolio, type ProcessRunMode } from '../config/transport.js';
import { isMultiUserSignInConfigured, isMultiUserHttpProcess } from '../auth/MultiUserSignIn.js';

export { isMultiUserHttpProcess } from '../auth/MultiUserSignIn.js';

type LegacyConsoleRefusal = 'setting-off' | 'multi-user-sign-in';

export function legacyConsoleRefusal(
  input?: { runMode: ProcessRunMode; config: typeof env },
): LegacyConsoleRefusal | null {
  const { runMode, config } = input ?? { runMode: getProcessRunMode(), config: env };
  if (runMode !== 'streamable-http') return null;
  if (!config.DOLLHOUSE_HTTP_WEB_CONSOLE) return 'setting-off';
  return isMultiUserSignInConfigured(config) ? 'multi-user-sign-in' : null;
}

const REFUSAL_MESSAGES: Record<LegacyConsoleRefusal, string> = {
  'setting-off': 'Management console is unavailable in HTTP mode because DOLLHOUSE_HTTP_WEB_CONSOLE is off.',
  'multi-user-sign-in': 'Management console is unavailable in HTTP mode with multi-user sign-in.',
};

export class LegacyConsoleUnavailableError extends Error {
  readonly code = 'LEGACY_CONSOLE_UNAVAILABLE';
  constructor(readonly reason: LegacyConsoleRefusal) {
    super(REFUSAL_MESSAGES[reason]);
    this.name = 'LegacyConsoleUnavailableError';
  }
}

export class HttpRuntimeUnavailableError extends Error {
  readonly code = 'HTTP_RUNTIME_UNAVAILABLE';
  constructor() {
    super('HTTP runtime cannot start in a process that has admitted a management console start under this configuration.');
    this.name = 'HttpRuntimeUnavailableError';
  }
}

export function admitLegacyConsoleStart(): void {
  const refusal = legacyConsoleRefusal();
  if (refusal) throw new LegacyConsoleUnavailableError(refusal);
  markLegacyConsoleAdmitted();
}

function signInDescription(): string {
  const provider = `DOLLHOUSE_AUTH_PROVIDER=${env.DOLLHOUSE_AUTH_PROVIDER}`;
  if (env.DOLLHOUSE_AUTH_PROVIDER !== 'embedded') return provider;
  const methods = ALL_AUTH_METHOD_IDS.filter(method => env.DOLLHOUSE_AUTH_METHODS?.includes(method));
  return `${provider}, DOLLHOUSE_AUTH_METHODS=${methods.join(',') || '(unrecognized)'}`;
}

function layoutRefusal(layout: SharedPortfolio): string {
  const lines = ['Multi-user HTTP cannot start.'];
  if (layout.kind === 'flat') {
    lines.push(
      'Everyone who signs in would share one portfolio, stored GitHub token and state.',
      `Flat layout detected at ${layout.anchor}.`,
    );
  } else {
    lines.push(
      'Everyone who signs in would share one portfolio.',
      `DOLLHOUSE_PORTFOLIO_DIR=${layout.portfolio} does not match the per-user layout at ${layout.anchor}.`,
    );
  }
  lines.push(signInDescription(), 'Choose one fix:');
  const firstFix = layout.kind === 'override'
    ? [
        `- Unset DOLLHOUSE_PORTFOLIO_DIR or set it to ${path.join(layout.anchor, 'portfolio')}.`,
        '  This does not move or import elements. Each user will see only their own portfolio.',
      ]
    : [
        '- Set DOLLHOUSE_HOME_DIR to a fresh absolute path with no .dollhouse directory.',
        '  Unset or repoint every DOLLHOUSE_*_DIR override that points into the old directory.',
      ];
  const emptyStart = layout.kind === 'flat' ? 'A fresh home with old overrides cleared or a new database' : 'A new database';
  lines.push(
    ...firstFix,
    '- Configure DOLLHOUSE_DATABASE_URL first, then set DOLLHOUSE_STORAGE_BACKEND=database.',
    `  ${emptyStart} starts with no portfolio elements. Files stay in place.`,
    '- For one person only, set DOLLHOUSE_AUTH_PROVIDER=local.',
  );
  if (process.argv.includes('--web')) {
    lines.push('Start HTTP in a separate process without --web or its DOLLHOUSE_PORTFOLIO_DIR override.');
  }
  lines.push('See docs/guides/deployment-configuration.md, section "HTTP storage layout".');
  return lines.join('\n');
}

export class FlatLayoutUnavailableError extends Error {
  readonly code = 'FLAT_LAYOUT_UNAVAILABLE';
  readonly anchor: string;
  constructor(layout: SharedPortfolio) {
    super(layoutRefusal(layout));
    this.anchor = layout.anchor;
    this.name = 'FlatLayoutUnavailableError';
  }
}

export function assertHttpLayoutAllowed(runMode: ProcessRunMode = getProcessRunMode()): void {
  const layout = getSharedPortfolio();
  if (layout && isMultiUserHttpProcess(runMode)) throw new FlatLayoutUnavailableError(layout);
}

function localSharingWarning(layout: SharedPortfolio | undefined, tokenVar: string | null): string {
  const parts = ['HTTP sign-in uses the local provider'];
  if (layout) {
    parts.push(layout.kind === 'flat'
      ? 'on a flat file layout. Every token subject shares one portfolio, stored GitHub token and state.'
      : 'with a shared DOLLHOUSE_PORTFOLIO_DIR. Every token subject shares one portfolio.');
  }
  if (tokenVar) {
    parts.push(layout ? `${tokenVar} is also set.` : `with ${tokenVar} set.`,
      'Every token subject acts through this server\'s process GitHub token.');
  }
  if (layout && tokenVar) parts.push('Both fixes are needed before sharing this server.');
  if (layout) {
    parts.push(layout.kind === 'flat'
      ? 'Before sharing this server, use database storage or a per-user file layout.'
      : 'Before sharing this server, unset DOLLHOUSE_PORTFOLIO_DIR.');
  }
  if (tokenVar) {
    parts.push(layout ? 'Then unset' : 'Before sharing this server, unset',
      `all three variables GITHUB_TOKEN, TEST_GITHUB_TOKEN and GITHUB_TEST_TOKEN and have each person call ${formatOperationCall('setup_github_auth')}.`);
  }
  parts.push('If only one person uses this server, set DOLLHOUSE_AUTH_LOCAL_LAYOUT_WARNING=false to turn this message off.');
  return parts.join(' ');
}

export function admitHttpRuntime(): void {
  admitToolRuntime();
  assertHttpLayoutAllowed('streamable-http');
  if (hasHttpRuntimeAdmitted()) return;
  if (hasLegacyConsoleAdmitted() && legacyConsoleRefusal({ runMode: 'streamable-http', config: env })) {
    throw new HttpRuntimeUnavailableError();
  }
  const layout = getSharedPortfolio();
  const tokenVar = getActiveProcessGitHubTokenVar();
  if ((layout || tokenVar) && env.DOLLHOUSE_AUTH_ENABLED &&
      env.DOLLHOUSE_AUTH_PROVIDER === 'local' && env.DOLLHOUSE_AUTH_LOCAL_LAYOUT_WARNING) {
    logger.warn(localSharingWarning(layout, tokenVar));
  }
  markHttpRuntimeAdmitted();
}
