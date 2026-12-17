import { resolveAuthMethods, type AuthMethodId } from './embedded-as/AuthMethodFactory.js';
import { getProcessRunMode, type ProcessRunMode } from '../config/transport.js';
import { env } from '../config/env.js';

export const WEB_CONSOLE_SINGLE_USER_AUTH_METHODS: ReadonlySet<AuthMethodId> = new Set(['trivial-consent']);

export function isMultiUserSignInConfigured(config = env): boolean {
  if (!config.DOLLHOUSE_AUTH_ENABLED) return false;
  if (config.DOLLHOUSE_AUTH_PROVIDER === 'oidc') return true;
  return config.DOLLHOUSE_AUTH_PROVIDER === 'embedded' && resolveAuthMethods({
    enabled: config.DOLLHOUSE_AUTH_ENABLED,
    provider: config.DOLLHOUSE_AUTH_PROVIDER,
    methods: config.DOLLHOUSE_AUTH_METHODS as AuthMethodId[] | undefined,
  }).some(method => !WEB_CONSOLE_SINGLE_USER_AUTH_METHODS.has(method));
}


export function isMultiUserHttpProcess(runMode: ProcessRunMode = getProcessRunMode()): boolean {
  return runMode === 'streamable-http' && isMultiUserSignInConfigured(env);
}
