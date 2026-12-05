export { createSelfServiceModule } from './SelfServiceModule.js';
export type { SelfServiceModuleOptions } from './SelfServiceModule.js';
export {
  SelfServiceAccountDeletionService,
  SELF_DELETE_CONFIRMATION_VALUE,
  createHookCredentialRevoker,
  type RevokeHookCredentialsHook,
  type SelfServiceAccountDeletionServiceOptions,
} from './SelfServiceAccountDeletionService.js';
export {
  SelfDeletionReauthGuard,
  type SelfDeletionReauthOptions,
} from './SelfServiceDeletionReauth.js';
export {
  serializeSelfAccountDeletion,
  type SelfAccountDeletionDto,
} from './SelfServiceDtos.js';
export { projectSelfAccountDeletion } from './SelfServicePrivacyProjectors.js';
