import type { DatabaseMemoryAccountDeletionBoundary } from '../../../storage/DatabaseMemoryAccountDeletionBoundary.js';
import type { IUserConfigStore } from '../../../storage/userConfig/IUserConfigStore.js';
import type {
  ConsoleHandlerResult,
  ConsoleModuleDescriptor,
  ConsoleRequest,
} from '../../platform/ConsolePlatformTypes.js';
import type { IOAuthGrantRevocationService } from '../../services/oauth/IConsoleOAuthGrantRevocationService.js';
import type { IRuntimeSessionControlStore } from '../../services/runtime/IRuntimeSessionControlStore.js';
import type { IConsoleAccountAdminStore } from '../../stores/IConsoleAccountAdminStore.js';
import type { IConsoleFactorStore } from '../../stores/IConsoleFactorStore.js';
import type { IConsoleSessionStore } from '../../stores/IConsoleSessionStore.js';
import type { IUserIntegrationStore } from '../../stores/IUserIntegrationStore.js';
import {
  AccountAdminDeletionService,
  type AccountDeletionBillingOptions,
} from '../account-admin/AccountAdminDeletionService.js';
import type { IAccountAdminMutationTransactionRunner } from '../account-admin/AccountAdminMutationTransaction.js';
import {
  AccountAdminRuntimeTerminationService,
  type AccountAdminRuntimeTerminationService as RuntimeTerminationService,
} from '../account-admin/AccountAdminRuntimeTerminationService.js';
import type { HookStore } from '../hooks/HookTypes.js';
import {
  SelfServiceAccountDeletionService,
  createHookCredentialRevoker,
  type RevokeHookCredentialsHook,
} from './SelfServiceAccountDeletionService.js';
import { SelfDeletionReauthGuard } from './SelfServiceDeletionReauth.js';
import { SelfServiceProfileService } from './SelfServiceProfileService.js';
import { SelfServiceSettingsService } from './SelfServiceSettingsService.js';
import {
  projectSelfAccountDeletion,
  projectSelfProfile,
  projectSelfSetting,
  projectSelfSettings,
} from './SelfServicePrivacyProjectors.js';

const SELF_CAPABILITY = 'console:self';

export interface SelfServiceModuleOptions {
  readonly accountAdminStore: IConsoleAccountAdminStore;
  readonly userConfigStore: IUserConfigStore;
  readonly memoryDeletionBoundary?: DatabaseMemoryAccountDeletionBoundary;
  readonly integrationStore?: IUserIntegrationStore | null;
  readonly sessionStore: IConsoleSessionStore;
  readonly oauthGrantRevocationService?: IOAuthGrantRevocationService | null;
  readonly runtimeSessionControlStore?: IRuntimeSessionControlStore | null;
  readonly runtimeTerminationAcknowledgementTimeoutMs?: number;
  readonly runtimeTerminationService?: Pick<RuntimeTerminationService, 'terminatePrincipalSessions'> | null;
  readonly hookStore?: Pick<HookStore, 'list' | 'revoke' | 'revokeAllForUser'> | null;
  readonly revokeHookCredentials?: RevokeHookCredentialsHook | null;
  /** The shared mutation transaction runner also used by administrator deletion. */
  readonly accountAdminMutationTransactionRunner: IAccountAdminMutationTransactionRunner;
  /** TOTP enrolment lookup used to pick the re-authentication requirement for self-delete. */
  readonly factorStore?: Pick<IConsoleFactorStore, 'getTotpStatus'> | null;
  /** Billing guarantees from the #3396 DI core (cancellation hook presence, required flag, drain). */
  readonly billing?: AccountDeletionBillingOptions;
  readonly now?: () => Date;
}

export function createSelfServiceModule(options: SelfServiceModuleOptions): ConsoleModuleDescriptor {
  const profileService = new SelfServiceProfileService(options.accountAdminStore, options.now);
  const settingsService = new SelfServiceSettingsService(options.userConfigStore);
  const runtimeTerminationService = options.runtimeTerminationService ?? (
    options.runtimeSessionControlStore
      ? new AccountAdminRuntimeTerminationService({
        runtimeStore: options.runtimeSessionControlStore,
        acknowledgementTimeoutMs: options.runtimeTerminationAcknowledgementTimeoutMs,
        now: options.now,
      })
      : null
  );
  const deletionPipeline = new AccountAdminDeletionService({
    accountAdminStore: options.accountAdminStore,
    memoryDeletionBoundary: options.memoryDeletionBoundary,
    sessionStore: options.sessionStore,
    oauthGrantRevocationService: options.oauthGrantRevocationService ?? null,
    transactionRunner: options.accountAdminMutationTransactionRunner,
    runtimeTerminationService,
    integrationStore: options.integrationStore,
    billing: options.billing,
    revokeHookCredentials: options.revokeHookCredentials ?? createHookCredentialRevoker(options.hookStore),
    now: options.now,
  });
  const accountDeletionService = new SelfServiceAccountDeletionService({
    deletionService: deletionPipeline,
    reauthGuard: new SelfDeletionReauthGuard({
      factorStore: options.factorStore,
      sessionStore: options.sessionStore,
      now: options.now,
    }),
    billingCancellationScheduled: options.billing?.required === true,
  });
  const routes: ConsoleModuleDescriptor['routes'] = [
    {
      method: 'GET',
      path: '/api/v1/me/profile',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'not_applicable',
      privacyProjector: projectSelfProfile,
      handler: req => profileService.getProfile(req),
    },
    {
      method: 'PATCH',
      path: '/api/v1/me/profile',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'required',
      privacyProjector: projectSelfProfile,
      handler: req => profileService.patchProfile(req),
    },
    {
      method: 'GET',
      path: '/api/v1/me/settings',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'not_applicable',
      privacyProjector: projectSelfSettings,
      handler: req => settingsService.getSettings(req),
    },
    {
      method: 'GET',
      path: '/api/v1/me/settings/:key',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'not_applicable',
      privacyProjector: projectSelfSetting,
      handler: req => withSettingKey(req, key => settingsService.getSetting(req, key)),
    },
    {
      method: 'PUT',
      path: '/api/v1/me/settings/:key',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'required',
      privacyProjector: projectSelfSetting,
      handler: req => withSettingKey(req, key => settingsService.putSetting(req, key)),
    },
    {
      method: 'DELETE',
      path: '/api/v1/me/settings/:key',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'required',
      privacyProjector: projectSelfSetting,
      handler: req => withSettingKey(req, key => settingsService.deleteSetting(req, key)),
    },
    {
      method: 'POST',
      path: '/api/v1/me/account/delete',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_security',
      idempotency: 'required',
      privacyProjector: projectSelfAccountDeletion,
      handler: req => accountDeletionService.deleteAccount(req),
    },
  ];
  return {
    id: 'selfService',
    apiVersion: 'v1',
    capabilities: [SELF_CAPABILITY],
    events: [
      { type: 'profile.updated.v1', schemaId: 'profile.updated.v1' },
      { type: 'settings.updated.v1', schemaId: 'settings.updated.v1' },
      { type: 'account.self_deleted.v1', schemaId: 'account.self_deleted.v1' },
    ],
    routes,
  };
}

function withSettingKey(
  req: ConsoleRequest,
  action: (key: string) => Promise<ConsoleHandlerResult>,
): Promise<ConsoleHandlerResult> | ConsoleHandlerResult {
  const key = req.params.key;
  if (typeof key !== 'string' || key.trim() === '') {
    return {
      status: 400,
      body: {
        type: 'about:blank',
        title: 'Invalid request',
        status: 400,
        code: 'invalid_request',
        detail: 'key path parameter is required.',
      },
    };
  }
  return action(key);
}
