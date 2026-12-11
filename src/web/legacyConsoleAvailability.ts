import { env } from '../config/env.js';
import { getProcessRunMode, hasHttpRuntimeAdmitted, hasLegacyConsoleAdmitted,
  markHttpRuntimeAdmitted, markLegacyConsoleAdmitted, type ProcessRunMode } from '../config/transport.js';
import { isMultiUserSignInConfigured } from '../web-console/WebConsoleActivationProfile.js';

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

export function admitHttpRuntime(): void {
  if (hasHttpRuntimeAdmitted()) return;
  if (hasLegacyConsoleAdmitted() && legacyConsoleRefusal({ runMode: 'streamable-http', config: env })) {
    throw new HttpRuntimeUnavailableError();
  }
  markHttpRuntimeAdmitted();
}
