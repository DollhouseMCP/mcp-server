export { createSelfServiceModule } from './SelfServiceModule.js';
export type { SelfServiceModuleOptions } from './SelfServiceModule.js';
export {
  SelfServiceAccountDeletionService,
  SELF_DELETE_CONFIRMATION_VALUE,
  type CancelActiveSubscriptionsHook,
  type PurgeUserDataHook,
  type RevokeHookCredentialsHook,
  type SelfServiceAccountDeletionServiceOptions,
  type SubscriptionCancellationResult,
} from './SelfServiceAccountDeletionService.js';
export {
  serializeSelfAccountDeletion,
  type SelfAccountDeletionDto,
} from './SelfServiceDtos.js';
export { projectSelfAccountDeletion } from './SelfServicePrivacyProjectors.js';
