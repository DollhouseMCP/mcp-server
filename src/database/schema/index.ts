/**
 * Database Schema — Barrel Export
 *
 * All Drizzle table definitions for the DollhouseMCP database.
 * Used by drizzle-kit for migration generation and by the
 * application for type-safe queries.
 *
 * @since v2.2.0 — Phase 4, Step 4.1
 */

export { users, userSettings } from './users.js';
export { elements, elementTags, elementRelationships } from './elements.js';
export { portfolioImportQuarantine } from './portfolioImportQuarantine.js';
export { elementProvenance } from './provenance.js';
export { memoryEntries } from './memories.js';
export { memoryVolumes } from './memoryVolumes.js';
export { memoryHeadInvalidationRuns } from './memoryHeadInvalidationRuns.js';
export { memoryBackendModes } from './memoryBackendModes.js';
export { ensembleMembers } from './ensembles.js';
export { agentStates } from './agents.js';
export { sessions } from './sessions.js';
export { authAccounts, authIdentityEvents, authKv } from './auth.js';
// Phase 4.5 storage completion:
export { operatorSettings } from './operatorSettings.js';
export { sharedCache } from './sharedCache.js';
export { authSigningKeys } from './signingKeys.js';
export { userOauthTokens } from './userOauthTokens.js';
export { rateLimitState } from './rateLimitState.js';
export { securityAuditEvents } from './securityAuditEvents.js';
export { auditHmacKeys } from './auditHmacKeys.js';
export {
  accountInvitations,
  accountInvitationGenerations,
  accountInvitationIntendedRoles,
  accountInvitationClaimAssertions,
  accountInvitationDeliveryAttempts,
} from './invitations.js';
export type {
  InvitationState,
  InvitationGenerationState,
  InvitationClaimState,
  InvitationDeliveryState,
} from './invitations.js';
// Sign-in allowlist:
export { authAllowlist } from './authAllowlist.js';
export type { AuthAllowlistKind, AuthAllowlistEntry } from './authAllowlist.js';
export {
  userAdminRoles,
  accountAllowlistAuthorityOrderSequence,
  accountAllowlistEntries,
  consoleSessions,
  consoleAuthPolicy,
  consoleLoginTransactions,
  userIntegrations,
  integrationProviderDescriptors,
  integrationOpenApiSpecs,
  portfolioSyncJobs,
  idempotencyRecords,
  accountFactors,
  accountFactorBackupCodes,
  securityInvalidationEvents,
  securityInvalidationReplicaCursors,
  securityInvalidationReplicaLeases,
  securityInvalidationAcks,
  runtimeSessionPresence,
  sessionActivationRecords,
  sessionActivationEvents,
  sessionActivityEvents,
  approvalAuditEvents,
  runtimeControlCommands,
  runtimeControlAcks,
  adminAuditChainHeads,
  adminAuditEvents,
} from './webConsole.js';
export type {
  ConsoleAccountFactorType,
  ConsoleAdminRole,
  ConsoleLoginFlowKind,
  UserIntegrationProvider,
  UserIntegrationErrorReason,
  UserIntegrationStatus,
  IntegrationDescriptorOwnership,
  IntegrationAuthStrategy,
  PortfolioSyncDirection,
  PortfolioSyncConflictPolicy,
  PortfolioSyncJobStatus,
  ConsoleSecurityInvalidationKind,
  ConsoleSecurityInvalidationUrgency,
  RuntimeSessionTransport,
  RuntimeSessionStatus,
  SessionActivationElementType,
  SessionActivationAction,
  SessionActivityLevel,
  RuntimeTerminationReason,
  RuntimeTerminationRequesterKind,
  RuntimeTerminationAckResult,
} from './webConsole.js';

export { dangerZoneBlocks, dangerZoneBlockEvidence } from './dangerZoneBlocks.js';

export { hookCredentials, hookDecisions, hookApprovalConsumptions } from './hookCredentials.js';
export { hookDeviceAuthorizations } from './hookDeviceAuthorizations.js';

export { companionPushDevices, companionIngestTokens, companionAuthChallenges, companionAlertReplies } from './companion.js';
export * from './billing.js';
