import { createHmac, randomUUID } from 'node:crypto';
import { connectedSessionHistory } from './modules/runtime-sessions/ConnectedSessionHistory.js';
import type { IAuthProvider } from '../auth/IAuthProvider.js';
import { GatewayLinks } from './modules/supervision/SupervisionGatewayClient.js';
import { startGatewayNotifications } from './modules/supervision/GatewayNotifications.js';
import { createCompanionRouter } from './modules/companion/CompanionRouter.js';
import { CompanionAuthChallengeStore, CompanionChallengeRetentionStore } from './modules/companion/CompanionAuthChallengeStore.js';
import { AuthChallenges, type BrowserBinding } from './modules/companion/AuthChallenges.js';
import type { CompanionLogin } from '../auth/embedded-as/CompanionLogin.js';
import { qrLoginRouter } from './modules/companion/AuthChallengeRouter.js';
import { CompanionDeviceStore } from './modules/companion/CompanionDeviceStore.js';
import { CompanionIngestTokenStore } from './modules/companion/CompanionIngestTokenStore.js';
import { PostgresCompanionReplyStore, pruneExpired as pruneExpiredReplies } from './modules/companion/CompanionReplyStore.js';
import { RecentAlerts } from './modules/companion/RecentAlerts.js';
import { ApnsPushDispatcher } from './modules/companion/ApnsPushDispatcher.js';
import { createApprovalNotifier } from './modules/companion/ApprovalNotifier.js';
import { PostgresCompanionApprovalStore } from './modules/approvals/PostgresCompanionApprovalStore.js';
import type { LifecycleService } from '../lifecycle/LifecycleService.js';
import { bootstrapHostedHooks } from './modules/hooks/HostedHooksBootstrap.js';
import { createBillingConsoleModule } from './modules/billing/BillingConsoleModule.js';
import {
  BILLING_SERVICE_NAMES,
  BillingServiceRegistrar,
} from '../di/registrars/BillingServiceRegistrar.js';
import type {
  BillingBootstrapConfig,
  BillingSubscriptionCancellationHook,
} from '../billing/BillingBootstrap.js';
import type { PlanCatalog } from '../billing/model.js';
import type { BillingService } from '../billing/BillingService.js';
import type { PostgresBillingConsoleStore } from '../billing/BillingStore.js';
import type { BillingCleanupScheduler } from '../billing/BillingCleanup.js';
import { WEB_CONSOLE_SERVICE_NAMES } from './WebConsoleServiceNames.js';
import { TenantMemoryOperationProvider } from '../storage/TenantMemoryOperationProvider.js';
import { DatabaseTenantMemoryRegistry } from '../storage/DatabaseTenantMemoryRegistry.js';
import { DatabaseMemoryAccountDeletionBoundary } from '../storage/DatabaseMemoryAccountDeletionBoundary.js';
import { bootstrapWebConsoleOnboarding } from './WebConsoleOnboardingBootstrap.js';
import type { PrivateBetaOnboardingConfiguration } from '../invitations/onboarding/PrivateBetaOnboardingConfiguration.js';
import { bootstrapWebConsoleSelfSignup } from './WebConsoleSelfSignupBootstrap.js';
import type {
  ISelfSignupBillingProvisioner,
  IStarterPortfolioProvisioner,
  ITurnstileVerifier,
  SelfSignupConfiguration,
} from './signup/index.js';
import type { OnboardingHttpRouters } from '../server/createStreamableHttpApp.js';
import type { DiContainerFacade } from '../di/DiContainerFacade.js';
import type { DatabaseInstance } from '../database/connection.js';
import { env } from '../config/env.js';
import { logger } from '../utils/logger.js';
import type { Router } from 'express';
import type { IAuthStorageLayer } from '../auth/embedded-as/storage/IAuthStorageLayer.js';
import type { Gatekeeper } from '../handlers/mcp-aql/Gatekeeper.js';
import { InMemoryAdminAuditWriter } from './audit/InMemoryAdminAuditWriter.js';
import { PostgresAdminAuditWriter, type AdminAuditHmacKeyResolver } from './audit/PostgresAdminAuditWriter.js';
import { InMemoryConsoleIdentityResolver } from './identity/InMemoryConsoleIdentityResolver.js';
import { ConsoleStoreCleanupScheduler } from './lifecycle/ConsoleStoreCleanupScheduler.js';
import type { ConsoleStoreCleanupError } from './lifecycle/ConsoleStoreCleanupScheduler.js';
import type { IConsoleOpaqueValueService } from './security/ConsoleOpaqueValues.js';
import { HmacConsoleOpaqueValueService } from './security/ConsoleOpaqueValues.js';
import type { AeadSecretKey, ISecretEncryptionService } from './security/SecretEncryption.js';
import { AeadSecretEncryptionService } from './security/SecretEncryption.js';
import type { IAdminAuditWriter } from './audit/IAdminAuditWriter.js';
import type { IConsoleIdentityResolver } from './identity/IConsoleIdentityResolver.js';
import { ConsoleModuleRegistry } from './platform/ConsoleModuleRegistry.js';
import { assembleSecuredConsoleRouter } from './platform/ConsoleSecuredRouterAssembler.js';
import {
  resolveWebConsoleEntitlementEnforcement,
  type ConsoleEntitlementEnforcementOptions,
} from './middleware/entitlementEnforcement.js';
import type { IConsoleSessionStore } from './stores/IConsoleSessionStore.js';
import { InMemoryConsoleSessionStore } from './stores/InMemoryConsoleSessionStore.js';
import type { IIdempotencyStore } from './stores/IIdempotencyStore.js';
import { InMemoryIdempotencyStore } from './stores/InMemoryIdempotencyStore.js';
import type { ILoginTransactionStore } from './stores/ILoginTransactionStore.js';
import { InMemoryLoginTransactionStore } from './stores/InMemoryLoginTransactionStore.js';
import type { IConsoleFactorStore } from './stores/IConsoleFactorStore.js';
import type { IConsoleAuthPolicyStore } from './stores/IConsoleAuthPolicyStore.js';
import { InMemoryConsoleAuthPolicyStore } from './stores/InMemoryConsoleAuthPolicyStore.js';
import type { IConsoleAccountAdminStore } from './stores/IConsoleAccountAdminStore.js';
import type { IConsoleAccountAllowlistStore } from './stores/IConsoleAccountAllowlistStore.js';
import type { IUserIntegrationStore } from './stores/IUserIntegrationStore.js';
import type { IIntegrationDescriptorStore } from './stores/IIntegrationDescriptorStore.js';
import type { IIntegrationOpenApiSpecStore } from './stores/IIntegrationOpenApiSpecStore.js';
import type { IPortfolioElementStore } from './stores/IPortfolioElementStore.js';
import type { IPortfolioSyncJobStore } from './stores/IPortfolioSyncJobStore.js';
import type { IConsoleSecurityInvalidationStore } from './services/invalidation/IConsoleSecurityInvalidationStore.js';
import {
  ConsoleOAuthGrantRevocationService,
  PostgresConsoleOAuthSubjectResolver,
  type IOAuthGrantRevocationService,
} from './services/oauth/index.js';
import type { IRuntimeSessionControlStore } from './services/runtime/IRuntimeSessionControlStore.js';
import {
  StaticConsoleSecurityInvalidationReadiness,
  StoreBackedConsoleSecurityInvalidationReadiness,
  type IConsoleSecurityInvalidationReadiness,
} from './services/invalidation/ConsoleSecurityInvalidationReadiness.js';
import {
  ConsolePortfolioSyncExecutor,
  ConsolePortfolioSyncWorker,
  type IConsolePortfolioSyncWorker,
  type IPortfolioSyncJobExecutor,
} from './services/portfolio-sync/index.js';
import {
  ConsoleSecurityInvalidationProcessor,
  type IConsoleSecurityInvalidationProcessor,
} from './services/invalidation/ConsoleSecurityInvalidationProcessor.js';
import type { IUserConfigStore } from '../storage/userConfig/IUserConfigStore.js';
import type { IOperatorConfigStore } from '../storage/operatorConfig/IOperatorConfigStore.js';
import { InMemoryOperatorConfigStore } from '../storage/operatorConfig/InMemoryOperatorConfigStore.js';
import { PostgresOperatorConfigStore } from '../storage/operatorConfig/PostgresOperatorConfigStore.js';
import type { ISigningKeyStore } from '../storage/signingKeys/ISigningKeyStore.js';
import { InMemorySigningKeyStore } from '../storage/signingKeys/InMemorySigningKeyStore.js';
import { InMemoryUserConfigStore } from '../storage/userConfig/InMemoryUserConfigStore.js';
import { InMemoryConsoleAccountAdminStore } from './stores/InMemoryConsoleAccountAdminStore.js';
import { InMemoryConsoleAccountAllowlistStore } from './stores/InMemoryConsoleAccountAllowlistStore.js';
import { InMemoryUserIntegrationStore } from './stores/InMemoryUserIntegrationStore.js';
import { InMemoryIntegrationDescriptorStore } from './stores/InMemoryIntegrationDescriptorStore.js';
import { InMemoryIntegrationMutationCoordinator } from './stores/InMemoryIntegrationMutationCoordinator.js';
import { InMemoryIntegrationOpenApiSpecStore } from './stores/InMemoryIntegrationOpenApiSpecStore.js';
import { InMemoryPortfolioElementStore } from './stores/InMemoryPortfolioElementStore.js';
import {
  ManagerBackedPortfolioElementStore,
  type ManagerBackedPortfolioManagers,
} from './stores/ManagerBackedPortfolioElementStore.js';
import { InMemoryPortfolioSyncJobStore } from './stores/InMemoryPortfolioSyncJobStore.js';
import { InMemoryConsoleSecurityInvalidationStore } from './services/invalidation/InMemoryConsoleSecurityInvalidationStore.js';
import { InMemoryRuntimeSessionControlStore } from './services/runtime/InMemoryRuntimeSessionControlStore.js';
import type { SessionActivationRegistry } from '../state/SessionActivationState.js';
import type { ContextTracker } from '../security/encryption/ContextTracker.js';
import type { UserIdResolver } from '../database/UserContext.js';
import type { IElement } from '../types/elements/IElement.js';
import type { BaseElementManager } from '../elements/base/BaseElementManager.js';
import { DatabaseConfirmationStore } from '../state/DatabaseConfirmationStore.js';
import {
  InMemorySessionActivationStateAdapter,
  InMemorySessionActivationEventSink,
  PostgresSessionActivationEventSink,
  PostgresSessionActivationStateAdapter,
  RegistrySessionActivationStateAdapter,
  type ISessionActivationEventSink,
  type ISessionActivationStateAdapter,
} from './modules/activations/index.js';
import {
  InMemorySessionApprovalEventSink,
  InMemorySessionApprovalStore,
  ConfirmationSessionApprovalStore,
  GatekeeperSessionApprovalStore,
  PostgresSessionApprovalEventSink,
  createApprovalModule,
  type ISessionApprovalEventSink,
  type SessionApprovalStore,
} from './modules/approvals/index.js';
import {
  InMemoryAdminAuditQuery,
  InMemoryApprovalAuditQuery,
  InMemoryAuthenticationAuditQuery,
  PostgresAdminAuditQuery,
  PostgresApprovalAuditQuery,
  PostgresAuthenticationAuditQuery,
  createAuditModule,
  type IAdminAuditQuery,
  type IApprovalAuditQuery,
  type IAuthenticationAuditQuery,
} from './modules/audit/index.js';
import {
  EmptySessionGatekeeperReader,
  GatekeeperSessionStateReader,
  InMemorySessionExecutionReader,
  PostgresSessionExecutionReader,
  PostgresSessionGatekeeperReader,
  createExecutionModule,
  type SessionExecutionReader,
  type SessionGatekeeperReader,
} from './modules/executions/index.js';
import { createAccountAdminModule } from './modules/account-admin/AccountAdminModule.js';
import { createActivationModule } from './modules/activations/index.js';
import { createMeLogsModule, createMemoryConsoleLogSource, type IConsoleLogSource } from './modules/me-logs/index.js';
import { sql } from 'drizzle-orm';
import { loadReleaseMigrations } from '../database/releaseMigrations.js';
import type { MigrationLedgerMonitor } from './setup/MigrationLedgerMonitor.js';
import { isDatabaseBehindRelease, type MigrationLedgerResult } from './setup/MigrationLedgerProbe.js';
import { createReleaseMigrationLedgerMonitor } from './setup/ReleaseMigrationLedgerMonitor.js';
import { probeAllowlistParity, type AllowlistParityResult } from './setup/AllowlistParityProbe.js';
import { cacheProbe } from './setup/cachedProbe.js';
import {
  AUDIT_TELEMETRY_PROBE_TTL_MS,
  auditTelemetrySourcesFrom,
  probeAuditTelemetry,
  type AuditTelemetryResult,
  type AuditTelemetrySources,
} from './setup/AuditTelemetryProbe.js';
import type { SignInAllowlistAuthority } from '../auth/embedded-as/allowlistGate.js';
import { hasNoCurrentCanaryResult, type CanaryMonitor, type CanaryStatus } from './canary/CanaryMonitor.js';
import { createDatabaseCanaryMonitor, type DatabaseCanaryMonitorOptions } from './canary/DatabaseCanaryMonitor.js';
import { buildSetupStatusReport } from './setup/SetupStatusReport.js';
import { PostgresSetupUsageRecords } from './setup/SetupUsageRecords.js';
import { createHealthModule, type HealthReadinessChecks } from './modules/health/index.js';
import { createConsoleMetaModule } from './modules/console-meta/ConsoleMetaModule.js';
import {
  GitHubAppIntegrationProvider,
  type GitHubAppIntegrationProviderConfig,
} from './modules/integrations/GitHubAppIntegrationProvider.js';
import type { IGitHubIntegrationProvider } from './modules/integrations/GitHubIntegrationProvider.js';
import { createIntegrationModule } from './modules/integrations/IntegrationModule.js';
import type { IIntegrationProvider } from './modules/integrations/IntegrationProvider.js';
import { loadCuratedIntegrationProviders } from './modules/integrations/CuratedIntegrationProviders.js';
import { INTEGRATION_OUTBOUND_OVERRIDES } from './modules/integrations/IntegrationOutboundOverrides.js';
import type { DnsLookup } from './modules/integrations/IntegrationPublicHostGuard.js';
import type { PinnedOutboundFactory } from './modules/integrations/PinnedOutboundFactory.js';
import {
  InMemoryConsoleTelemetryQuery,
  PostgresConsoleTelemetryQuery,
  createOperationsModule,
  type IConsoleTelemetryQuery,
  type OperationsHealthChecks,
} from './modules/operations/index.js';
import type { ISystemMetricsSource } from './modules/operations/SystemMetricsSource.js';
import {
  createCollectionModule,
  type CollectionDetailPort,
  type CollectionIndexPort,
  type CollectionInstallPort,
  type CollectionSearchPort,
} from './modules/collection/index.js';
import { PortfolioImportAcknowledgments } from './modules/portfolio/PortfolioImportAcknowledgment.js';
import { PostgresPortfolioImportQuarantine } from './modules/portfolio/PortfolioImportQuarantine.js';
import { createPortfolioModule } from './modules/portfolio/PortfolioModule.js';
import {
  InMemoryPortfolioActivityEventSink,
  PostgresPortfolioActivityEventSink,
  type IPortfolioActivityEventSink,
} from './modules/portfolio/PortfolioActivityEvents.js';
import { PostgresConsoleAuditRetentionStore, type AuditRetentionTarget } from './stores/PostgresConsoleAuditRetentionStore.js';
import { PostgresHookStore } from './modules/hooks/PostgresHookStore.js';
import { createRuntimeSessionModule } from './modules/runtime-sessions/RuntimeSessionModule.js';
import { createSelfServiceModule } from './modules/self-service/SelfServiceModule.js';
import type { AccountDeletionBillingOptions } from './modules/account-admin/AccountAdminDeletionService.js';
import type { AccountLinkRegistry } from '../auth/embedded-as/accountLink.js';
import { AccountLinkService, loginProvider } from './modules/self-security/AccountLinkService.js';
import { PostgresAccountLinkStore } from './stores/PostgresAccountLinkStore.js';
import { createSelfSecurityModule } from './modules/self-security/SelfSecurityModule.js';
import { createSecurityAdminModule } from './modules/security-admin/index.js';
import type { AdminTotpService } from '../auth/embedded-as/totp/AdminTotpService.js';
import { PostgresRateLimitStore } from '../auth/embedded-as/storage/PostgresRateLimitStore.js';
import { InMemoryRateLimitStore } from '../auth/embedded-as/storage/InMemoryRateLimitStore.js';
import { DatabaseDangerZoneBlockStore } from '../state/DatabaseDangerZoneBlockStore.js';
import {
  InMemoryOwnedActivityQuery,
  InMemoryOwnedMetricQuery,
  PostgresOwnedActivityQuery,
  PostgresOwnedMetricQuery,
  createSessionTelemetryModule,
  type IOwnedActivityQuery,
  type IOwnedMetricQuery,
} from './modules/session-telemetry/index.js';
import type { IConsoleAccountInviteIssuer } from './modules/account-admin/AccountAdminInviteService.js';
import { PostgresConsoleAccountInviteIssuer } from './modules/account-admin/PostgresConsoleAccountInviteIssuer.js';
import {
  InMemoryAccountAdminMutationTransactionRunner,
  PostgresAccountAdminMutationTransactionRunner,
  type IAccountAdminMutationTransactionRunner,
} from './modules/account-admin/AccountAdminMutationTransaction.js';
import type { IRateLimitStore } from '../auth/embedded-as/storage/IRateLimitStore.js';
import { ConsoleProtectedCorrelationRateLimiter } from './services/rate-limit/ConsoleProtectedCorrelationRateLimiter.js';
import { ConsoleCollectionFetchRateLimiter } from './services/rate-limit/ConsoleCollectionFetchRateLimiter.js';
import { createPortfolioImportQuotaReader } from './modules/portfolio/PortfolioImportQuota.js';
import { ConsolePortfolioExportRateLimiter } from './services/rate-limit/ConsolePortfolioExportRateLimiter.js';
import {
  assertWebConsoleProductionActivation,
  markWebConsoleProductionAdapter,
  type WebConsoleActivationProfile,
  type WebConsoleProductionRouteDependency,
  type WebConsoleProductionReadinessOptions,
} from './WebConsoleProductionActivation.js';
import {
  createPostgresProductionDatabaseReadiness,
  productionDatabaseNotVerified,
  type IProductionDatabaseReadiness,
} from './WebConsoleProductionDatabaseReadiness.js';
import { resolveStableWebConsoleReplicaId, resolveWebConsoleReplicaId } from './WebConsoleReplicaIdentity.js';
import {
  resolveWebConsoleActivationProfile,
  type WebConsoleDeploymentSignal,
} from './WebConsoleActivationProfile.js';
import {
  EmbeddedAsConsoleOAuthClient,
  createConsoleBffAuthModule,
  type IConsoleOAuthClient,
} from './auth/index.js';
import {
  SECURITY_ADMIN_MODULE_ID,
  type WebConsoleOmittableRouteModuleId,
} from './WebConsoleRouteModuleIds.js';

export { WEB_CONSOLE_SERVICE_NAMES };

export { WEB_CONSOLE_OMITTABLE_ROUTE_MODULE_IDS } from './WebConsoleRouteModuleIds.js';
export type { WebConsoleOmittableRouteModuleId };

export interface WebConsoleRegistrarOptions {
  readonly onboardingConfiguration?: PrivateBetaOnboardingConfiguration | null;
  readonly selfSignupConfiguration?: SelfSignupConfiguration | null;
  readonly selfSignupTurnstileVerifier?: ITurnstileVerifier;
  readonly selfSignupStarterPortfolio?: IStarterPortfolioProvisioner;
  readonly selfSignupBillingProvisioner?: ISelfSignupBillingProvisioner;
  readonly activationProfile?: WebConsoleActivationProfile;
  readonly deploymentSignal?: WebConsoleDeploymentSignal;
  readonly productionReadiness?: WebConsoleProductionReadinessOptions;
  readonly productionDatabaseReadiness?: IProductionDatabaseReadiness | null;
  readonly productionDatabaseVerification?: {
    readonly expectedDatabaseName: string;
    readonly expectedCurrentUser?: string;
  };
  readonly requireExplicitProductionAdapterMetadata?: boolean;
  readonly omittedRouteModuleIds?: readonly WebConsoleOmittableRouteModuleId[];
  readonly opaqueValueHmacKey?: Buffer;
  readonly registerCleanup?: boolean;
  readonly cleanupIntervalMs?: number;
  readonly now?: () => Date;
  readonly reportCleanupError?: (error: ConsoleStoreCleanupError) => void;
  readonly secretEncryptionKey?: AeadSecretKey;
  readonly retainedSecretEncryptionKeys?: readonly AeadSecretKey[];
  readonly protectedCorrelationSelectorHmacKey?: Buffer;
  readonly oauthGrantRevocationService?: IOAuthGrantRevocationService | null;
  readonly consoleOAuthClient?: IConsoleOAuthClient | null;
  readonly authStorage?: IAuthStorageLayer | null;
  readonly accountInviteIssuer?: IConsoleAccountInviteIssuer | null;
  readonly enableAccountAllowlistRoutes?: boolean;
  readonly runtimeTerminationAcknowledgementTimeoutMs?: number;
  readonly githubIntegrationProvider?: IGitHubIntegrationProvider | null;
  readonly githubIntegrationProviderConfig?: GitHubAppIntegrationProviderConfig | null;
  readonly configuredIntegrationProviders?: readonly IIntegrationProvider[];
  /** Directory of curated integration descriptor seed files, loaded at bootstrap. */
  readonly integrationDescriptorSeedDir?: string;
  readonly portfolioStore?: IPortfolioElementStore | null;
  readonly portfolioActivityEventSink?: IPortfolioActivityEventSink | null;
  readonly enableManagerBackedPortfolioStore?: boolean;
  readonly enablePortfolioWriteRoutes?: boolean;
  /**
   * Registers the collection catalog browse routes (/api/v1/collection/*).
   * Off by default: the surface spends server-funded outbound GitHub budget,
   * so operators opt in via DOLLHOUSE_WEB_CONSOLE_COLLECTION_ENABLED.
   */
  readonly enableCollectionRoutes?: boolean;
  /**
   * Registers hosted billing routes (`/api/v1/me/billing*`) and Stripe webhook ingestion
   * (`POST /webhooks/stripe`). Off by default; opt in via `DOLLHOUSE_BILLING_ENABLED=true`.
   */
  readonly enableBillingRoutes?: boolean;
  readonly billingConfig?: BillingBootstrapConfig;
  readonly reportBillingCleanupError?: (error: unknown) => void;
  readonly portfolioSyncJobStore?: IPortfolioSyncJobStore | null;
  readonly portfolioSyncWorker?: IConsolePortfolioSyncWorker | null;
  readonly portfolioSyncJobExecutor?: IPortfolioSyncJobExecutor | null;
  readonly portfolioSyncRepositoryName?: string;
  readonly portfolioSyncWorkerId?: string;
  readonly portfolioSyncWorkerIntervalMs?: number;
  readonly portfolioSyncWorkerLeaseDurationMs?: number;
  readonly portfolioSyncWorkerBatchSize?: number;
  readonly reportPortfolioSyncWorkerError?: (error: unknown) => void;
  readonly gatewayLinks?: GatewayLinks;
  readonly approvalStore?: SessionApprovalStore | null;
  readonly approvalEventSink?: ISessionApprovalEventSink | null;
  readonly executionReader?: SessionExecutionReader | null;
  readonly gatekeeperReader?: SessionGatekeeperReader | null;
  readonly telemetryQuery?: IConsoleTelemetryQuery | null;
  readonly ownedActivityQuery?: IOwnedActivityQuery | null;
  readonly ownedMetricQuery?: IOwnedMetricQuery | null;
  readonly systemMetricsSource?: ISystemMetricsSource | null;
  readonly operatorConfigStore?: IOperatorConfigStore | null;
  readonly signingKeyStore?: ISigningKeyStore | null;
  readonly authPolicyStore?: IConsoleAuthPolicyStore | null;
  readonly entitlementEnforcement?: ConsoleEntitlementEnforcementOptions | null;
  readonly adminAuditQuery?: IAdminAuditQuery | null;
  readonly approvalAuditQuery?: IApprovalAuditQuery | null;
  readonly authenticationAuditQuery?: IAuthenticationAuditQuery | null;
  readonly securityInvalidationReadiness?: IConsoleSecurityInvalidationReadiness | null;
  /** Replaces the default migration-ledger monitor built over the console database. */
  readonly migrationLedgerMonitor?: MigrationLedgerMonitor;
  /**
   * How often the approvals and executions canary runs by itself. Absent or 0
   * means never, which is the default: it then runs only when an admin asks.
   */
  readonly canaryIntervalMs?: number;
  readonly securityInvalidationReplicaId?: string;
  readonly securityInvalidationProcessorIntervalMs?: number;
  readonly securityInvalidationProcessorLeaseDurationMs?: number;
  readonly securityInvalidationProcessorBatchSize?: number;
  readonly securityInvalidationInitialDrainMaxEvents?: number;
  readonly reportSecurityInvalidationProcessorError?: (error: unknown) => void;
  readonly publicBaseUrl?: string;
  readonly enableApiV1Mount?: boolean;
  readonly consoleOrigin?: string;
  readonly consoleSessionIdleTimeoutMs?: number;
  readonly reportApiV1InternalError?: (error: unknown, correlationId: string) => void;
}

export interface WebConsoleApiV1Mount {
  readonly router: Router;
  readonly mounted: () => boolean;
  readonly markMounted: () => void;
}

export interface WebConsoleComposition {
  readonly companionRouter?: Router;
  readonly qrLoginRouter?: Router;
  readonly companionChallenges?: AuthChallenges;
  readonly companionPush?: ApnsPushDispatcher;
  readonly hostedHookRouter?: import('express').Router;
  readonly billingWebhookRouter?: import('express').Router;
  readonly cancelActiveSubscriptionsForUser?: (
    userId: string,
  ) => Promise<{ readonly canceledSubscriptionIds: readonly string[] }>;
  readonly onboarding?: OnboardingHttpRouters;
  readonly selfSignupRouter?: import('express').Router;
  readonly activationProfile: WebConsoleActivationProfile;
  readonly registry: ConsoleModuleRegistry;
  readonly sessionStore: IConsoleSessionStore;
  readonly loginTransactionStore: ILoginTransactionStore;
  readonly idempotencyStore: IIdempotencyStore;
  readonly factorStore: IConsoleFactorStore;
  readonly accountAdminStore: IConsoleAccountAdminStore;
  readonly accountAllowlistStore: IConsoleAccountAllowlistStore;
  readonly integrationStore: IUserIntegrationStore;
  readonly integrationDescriptorStore: IIntegrationDescriptorStore;
  readonly integrationOpenApiSpecStore: IIntegrationOpenApiSpecStore;
  readonly portfolioStore: IPortfolioElementStore;
  readonly portfolioSyncJobStore: IPortfolioSyncJobStore;
  readonly securityInvalidationStore: IConsoleSecurityInvalidationStore;
  readonly runtimeSessionControlStore: IRuntimeSessionControlStore;
  readonly identityResolver: IConsoleIdentityResolver;
  readonly opaqueValues: IConsoleOpaqueValueService;
  readonly secretEncryption: ISecretEncryptionService | null;
  readonly adminAuditWriter: IAdminAuditWriter;
  readonly adminAuditQuery: IAdminAuditQuery;
  readonly approvalAuditQuery: IApprovalAuditQuery;
  readonly authenticationAuditQuery: IAuthenticationAuditQuery;
  readonly accountAdminMutationTransactionRunner: IAccountAdminMutationTransactionRunner;
  readonly protectedCorrelationRateLimiter: ConsoleProtectedCorrelationRateLimiter | null;
  readonly sessionActivationStateAdapter: ISessionActivationStateAdapter;
  readonly sessionActivationEventSink: ISessionActivationEventSink;
  readonly sessionApprovalStore: SessionApprovalStore;
  readonly sessionApprovalEventSink: ISessionApprovalEventSink;
  readonly sessionExecutionReader: SessionExecutionReader;
  readonly sessionGatekeeperReader: SessionGatekeeperReader;
  readonly telemetryQuery: IConsoleTelemetryQuery;
  readonly ownedActivityQuery: IOwnedActivityQuery;
  readonly ownedMetricQuery: IOwnedMetricQuery;
  readonly oauthGrantRevocationService: IOAuthGrantRevocationService | null;
  readonly consoleOAuthClient: IConsoleOAuthClient | null;
  readonly authStorage: IAuthStorageLayer | null;
  readonly accountInviteIssuer: IConsoleAccountInviteIssuer | null;
  readonly githubIntegrationProvider: IGitHubIntegrationProvider | null;
  readonly operatorConfigStore: IOperatorConfigStore;
  readonly signingKeyStore: ISigningKeyStore;
  readonly authPolicyStore: IConsoleAuthPolicyStore;
  readonly userConfigStore: IUserConfigStore;
  readonly securityInvalidationReadiness: IConsoleSecurityInvalidationReadiness;
  readonly securityInvalidationProcessor: IConsoleSecurityInvalidationProcessor | null;
  readonly portfolioSyncWorker: IConsolePortfolioSyncWorker | null;
  readonly entitlementEnforcement?: ConsoleEntitlementEnforcementOptions | null;
  readonly apiV1Mount: WebConsoleApiV1Mount | null;
  readonly cleanupScheduler: ConsoleStoreCleanupScheduler | null;
  readonly billingCleanupScheduler?: BillingCleanupScheduler | null;
  /** Null without a database: there are no per-session stores for the canary to exercise. */
  readonly canaryMonitor: CanaryMonitor | null;
  readonly storageBackend: 'memory' | 'postgres';
  readonly routesMounted: boolean;
  /**
   * Whether this replica may take traffic at all. False only when the server
   * has verified that its database is behind this release's migrations. Null
   * when there is no database to check.
   */
  readonly isSafeToServe: (() => Promise<boolean>) | null;
}

export class WebConsoleRegistrar {
  constructor(private readonly options: WebConsoleRegistrarOptions = {}) {}

  private resolveMemoryDeletionBoundary(
    container: DiContainerFacade,
    database: ReturnType<typeof resolveConsoleDatabase>,
    memoryProvider: ReturnType<typeof resolveConsoleMemoryProvider>,
  ): DatabaseMemoryAccountDeletionBoundary | undefined {
    if (!memoryProvider) return undefined;
    const boundary = container.resolve<DatabaseMemoryAccountDeletionBoundary>('DatabaseMemoryAccountDeletionBoundary');
    if (!(boundary instanceof DatabaseMemoryAccountDeletionBoundary) || !database) {
      throw new Error('Configured console account deletion requires its actual system database boundary');
    }
    boundary.requireDatabase(database);
    return boundary;
  }

  private resolveIntegrationProviderOutbound(container: DiContainerFacade) {
    return {
      ...(container.hasRegistration(INTEGRATION_OUTBOUND_OVERRIDES.pinnedOutboundFactory)
        ? { pinnedOutbound: container.resolve<PinnedOutboundFactory>(INTEGRATION_OUTBOUND_OVERRIDES.pinnedOutboundFactory) }
        : {}),
      ...(container.hasRegistration(INTEGRATION_OUTBOUND_OVERRIDES.dnsLookup)
        ? { dnsLookup: container.resolve<DnsLookup>(INTEGRATION_OUTBOUND_OVERRIDES.dnsLookup) }
        : {}),
    };

  }

  private cloneOnboardingConfiguration() {
    return this.options.onboardingConfiguration ? structuredClone(this.options.onboardingConfiguration) : null;
  }

  private consoleStorageBackend(database: ReturnType<typeof resolveConsoleDatabase>): 'postgres' | 'memory' {
    return database ? 'postgres' : 'memory';
  }

  private resolveMemoryUpgradeLifecycle(container: DiContainerFacade) {
    return container.hasRegistration('MemoryUpgradeLifecycle') ? container.resolve<import('../lifecycle/MemoryUpgradeLifecycle.js').MemoryUpgradeLifecycle>('MemoryUpgradeLifecycle') : undefined;
  }

  private registerHostedHooks(container: DiContainerFacade, registry: ConsoleModuleRegistry, database: DatabaseInstance | undefined,
    stores: Pick<ConsoleStoreSet, 'runtimeSessionControlStore' | 'portfolioStore' | 'identityResolver'>,
    activations: ISessionActivationStateAdapter, executions: SessionExecutionReader, opaqueValueHmacKey: Buffer) {
    if (!database || this.options.enableApiV1Mount !== true || !this.options.publicBaseUrl || isRouteModuleOmitted(this.options, 'hooks')) return undefined;
    const hosted = bootstrapHostedHooks({ db: database, container, publicBaseUrl: this.options.publicBaseUrl, opaqueValueHmacKey,
      runtime: stores.runtimeSessionControlStore, activations, executions, portfolio: stores.portfolioStore, identityResolver: stores.identityResolver });
    registry.register(hosted.module);
    return hosted;
  }

  private hostedHookRouteDependencies(hostedHooks: ReturnType<typeof bootstrapHostedHooks> | undefined,
    stores: Pick<ConsoleStoreSet, 'portfolioStore' | 'runtimeSessionControlStore'>,
    sessionActivationStateAdapter: ISessionActivationStateAdapter, sessionExecutionReader: SessionExecutionReader) {
    return hostedHooks ? [
      routeDependency('hooks', 'hookStore', markProductionAdapter(hostedHooks.store, 'PostgresHookStore'), 'Hosted hooks require durable hashed credentials, decision audits and approval-consumption receipts.'),
      routeDependency('hooks', 'portfolioStore', stores.portfolioStore, 'Hosted hooks require current tenant-bound policy elements.'),
      routeDependency('hooks', 'runtimeSessionControlStore', stores.runtimeSessionControlStore, 'Hosted hooks require verified session presence.'),
      routeDependency('hooks', 'sessionActivationStateAdapter', sessionActivationStateAdapter, 'Hosted hooks require canonical Console activations.'),
      routeDependency('hooks', 'sessionExecutionReader', sessionExecutionReader, 'Hosted hooks require executing-agent policy references.'),
    ] : [];
  }

  private companionPushServices(appDb: DatabaseInstance | undefined, system: DatabaseInstance | undefined,
    push: ApnsPushDispatcher | undefined, windows: IRateLimitStore, browser?: BrowserBinding) {
    if (!appDb || !system || !push) return {};
    const base = this.options.publicBaseUrl;
    const challenges = base && new URL(base).protocol === 'https:'
      ? new AuthChallenges(new CompanionAuthChallengeStore(appDb, system), base, windows, push, browser) : undefined;
    const ingest = {
      tokens: new CompanionIngestTokenStore(appDb, system), push, replies: new PostgresCompanionReplyStore(appDb),
      alerts: new RecentAlerts(env.DOLLHOUSE_COMPANION_ALERT_STORE_BODY),
    };
    return { challenges, ingest };
  }

  private configureCompanionLogin(auth: IAuthProvider & { companionLogin?: CompanionLogin },
    identity: IConsoleIdentityResolver, windows: IRateLimitStore, challenges?: AuthChallenges, devices?: CompanionDeviceStore) {
    if (auth.name !== 'embedded-oauth' || !challenges || !devices) return;
    if (env.DOLLHOUSE_COMPANION_PUSH_MFA_ENABLED && !(windows instanceof PostgresRateLimitStore)) {
      throw new Error('Hosted Companion Push MFA requires DOLLHOUSE_RATE_LIMIT_BACKEND=postgres');
    }
    auth.companionLogin = {
      challenges, windows, identity,
      requiresPush: env.DOLLHOUSE_COMPANION_PUSH_MFA_ENABLED ? userId => devices.hasSigningKey(userId) : undefined,
    };
  }

  private companionMount(container: DiContainerFacade, identity: IConsoleIdentityResolver,
    windows: IRateLimitStore | null, gatewayLinks: GatewayLinks, approvals?: PostgresCompanionApprovalStore,
    browser?: BrowserBinding) {
    if (!env.DOLLHOUSE_COMPANION_API_ENABLED || !this.options.enableApiV1Mount) return {};
    if (!windows || !container.hasRegistration('AuthProvider')) {
      throw new Error('Companion API requires AuthProvider and RateLimitStore');
    }
    const auth = container.resolve<IAuthProvider>('AuthProvider');
    // Device access and approval reads use the application role for RLS.
    const appDb = container.hasRegistration('DatabaseInstance')
      ? container.resolve<DatabaseInstance>('DatabaseInstance') : undefined;
    const devices = appDb ? new CompanionDeviceStore(appDb) : undefined;
    const system = resolveConsoleDatabase(container);
    const companionPush = devices ? new ApnsPushDispatcher(devices) : undefined;
    const { challenges, ingest } = this.companionPushServices(appDb, system, companionPush, windows, browser);
    if (browser) this.configureCompanionLogin(auth, identity, windows, challenges, devices);
    if (companionPush) container.register('ApprovalNotifier', () => createApprovalNotifier(companionPush));
    if (companionPush && container.hasRegistration('LifecycleService')) {
      const stopNotifications = startGatewayNotifications(gatewayLinks, companionPush, windows);
      container.resolve<LifecycleService>('LifecycleService').registerCleanup(() => {
        stopNotifications();
        ingest?.alerts.close();
        companionPush.close();
      });
    }
    return {
      companionRouter: createCompanionRouter({ auth, identity, windows, devices, approvals, ingest, challenges, gatewayLinks }),
      companionTokens: ingest && {
        store: ingest.tokens, windows,
        testPush: devices && companionPush?.enabled && env.DOLLHOUSE_APNS_ENVIRONMENT
          ? { devices, environment: env.DOLLHOUSE_APNS_ENVIRONMENT, push: companionPush, alerts: ingest.alerts }
          : undefined,
      },
      qrLoginRouter: qrLoginRouter(challenges, windows), companionChallenges: challenges, companionPush,
    };
  }

  private hostedHookMount(hostedHooks: ReturnType<typeof bootstrapHostedHooks> | undefined) {
    return hostedHooks ? { hostedHookRouter: hostedHooks.router } : {};
  }

  private resolveHttpMetricsSource(container: DiContainerFacade): () => unknown {
    // The runtime registers its source after binding. Resolve lazily so this
    // pre-start composition never caches an absent or stale metrics snapshot.
    return () => (
      container.hasRegistration('HttpRuntimeMetricsSource')
        ? container.resolve<() => unknown>('HttpRuntimeMetricsSource')()
        : { available: false }
    );
  }

  private buildOperationsSetupStatus(
    database: DatabaseInstance | undefined,
    healthProbes: ReturnType<typeof createConsoleHealthProbes>,
    invitationsOffered: boolean,
  ) {
    // Asked by one page, not polled, but bounded all the same: it runs several reads.
    return cacheProbe(() => buildSetupStatusReport({
      databaseMigrations: healthProbes.databaseMigrations,
      hasRejectedBlockedAgentState: database ? () => DatabaseDangerZoneBlockStore.hasRejectedSnapshots(database) : undefined,
      securityInvalidation: healthProbes.securityInvalidationReadiness,
      allowlistParity: healthProbes.allowlistParity,
      auditTelemetry: healthProbes.auditTelemetry,
      canary: healthProbes.approvalExecutionProjection,
      usage: database ? new PostgresSetupUsageRecords(database) : null,
      invitationsOffered,
    }, this.options.now), SETUP_STATUS_TTL_MS);
  }

  private resolveSecurityBlockRecovery(
    container: DiContainerFacade,
    database: DatabaseInstance | undefined,
    adminAuditWriter: IAdminAuditWriter,
    opaqueValues: IConsoleOpaqueValueService,
  ) {
    if (!database || !container.hasRegistration('AdminTotpService')) return undefined;
    return {
      database,
      auditKeys: container.resolve<AdminAuditHmacKeyResolver>('AuditHmacResolver'),
      auditWriter: adminAuditWriter,
      opaqueValues,
      totp: container.resolve<AdminTotpService>('AdminTotpService'),
      rateLimitStore: new PostgresRateLimitStore(database),
      now: this.options.now,
    };
  }

  private loadSeededIntegrationProviders(
    secretEncryption: ISecretEncryptionService | null,
    stores: Pick<ConsoleStoreSet, 'integrationDescriptorStore' | 'integrationStore'>,
    opaqueValues: IConsoleOpaqueValueService,
    outbound: ReturnType<WebConsoleRegistrar['resolveIntegrationProviderOutbound']>,
  ) {
    // Curated, data-driven providers: load descriptor seed files into the store and
    // build their connect/callback providers so the generic /:provider routes activate.
    // Requires secret encryption (to decrypt deployment OAuth client secrets); without
    // it the console is not fully configured, so no curated providers are loaded.
    if (!secretEncryption) return Promise.resolve([]);
    return loadCuratedIntegrationProviders({
      seedDir: this.options.integrationDescriptorSeedDir,
      descriptorStore: stores.integrationDescriptorStore,
      integrationStore: stores.integrationStore,
      secretEncryption,
      secretRevisionHasher: opaqueValues,
      outbound,
      ...(this.options.now ? { now: this.options.now } : {}),
    });
  }

  private registerCollectionModuleIfEnabled(
    container: DiContainerFacade,
    registry: ConsoleModuleRegistry,
    portfolioStore: IPortfolioElementStore,
  ): void {
    // Whole-module gate (not per-route like portfolio writes): when the flag is
    // off, the catalog surface is absent from the manifest entirely. The install
    // route additionally requires the portfolio write flag — install is a
    // portfolio mutation sourced from the catalog.
    if (this.options.enableCollectionRoutes !== true) return;
    const enableInstall = this.options.enablePortfolioWriteRoutes === true;
    registerRouteModule(registry, this.options, 'collection', () => createCollectionModule({
      index: resolveCollectionEngineService<CollectionIndexPort>(container, 'CollectionIndexManager'),
      search: resolveCollectionEngineService<CollectionSearchPort>(container, 'CollectionSearch'),
      details: resolveCollectionEngineService<CollectionDetailPort>(container, 'PersonaDetails'),
      install: enableInstall
        ? {
            installer: resolveCollectionEngineService<CollectionInstallPort>(container, 'ElementInstaller'),
            portfolioStore,
            now: this.options.now,
          }
        : undefined,
    }));
  }

  private resolveCollectionFetchRateLimiterWithWarning(container: DiContainerFacade) {
    if (this.options.enableCollectionRoutes !== true) return null;
    if (env.DOLLHOUSE_RATE_LIMIT_BACKEND !== 'postgres') {
      // The collection-fetch deployment budget lives in the rate-limit store.
      // With the process-local (in-memory) backend each replica keeps its own
      // budget, so a multi-replica deployment multiplies the shared GitHub
      // budget it is meant to cap. Warn so operators set a shared backend.
      logger.warn(
        '[WebConsoleRegistrar] Collection browse is enabled but DOLLHOUSE_RATE_LIMIT_BACKEND is not "postgres". ' +
        'The collection-fetch deployment budget is process-local, so a multi-replica deployment enforces one budget ' +
        'per replica and multiplies the shared GitHub API budget it exists to protect. Set ' +
        'DOLLHOUSE_RATE_LIMIT_BACKEND=postgres for a single cross-replica budget.',
      );
    }
    return resolveCollectionFetchRateLimiter(container, this.options);
  }

  private onboardingRouteDependencies(
    onboarding: Awaited<ReturnType<typeof bootstrapWebConsoleOnboarding>>,
    rateLimits: ReturnType<typeof resolveRateLimitStore>,
  ) {
    return onboarding
      ? [routeDependency(
          onboarding.adminModule.id, 'onboardingRateLimits', rateLimits,
          'Durable invitation routes require the shared PostgreSQL rate-limit adapter.',
        )]
      : [];
  }

  private assertOnboardingApiV1Mount(
    onboarding: Awaited<ReturnType<typeof bootstrapWebConsoleOnboarding>>,
    apiV1Mount: ReturnType<typeof createApiV1Mount>,
  ): void {
    if (onboarding && !apiV1Mount) {
      throw new Error('Private beta onboarding requires an activated console API mount.');
    }
  }

  private bootstrapSelfSignup(
    container: DiContainerFacade,
    database: DatabaseInstance | undefined,
    authStorage: IAuthStorageLayer | null,
    rateLimits: IRateLimitStore | null,
    stores: Pick<ConsoleStoreSet, 'portfolioStore'>,
  ): ReturnType<typeof bootstrapWebConsoleSelfSignup> {
    if (!this.options.selfSignupConfiguration || this.options.enableApiV1Mount !== true) return null;
    const billingEnabled = container.hasRegistration(BILLING_SERVICE_NAMES.enabled)
      && container.resolve<boolean>(BILLING_SERVICE_NAMES.enabled);
    const planCatalog = container.hasRegistration(BILLING_SERVICE_NAMES.planCatalog)
      ? container.resolve<PlanCatalog>(BILLING_SERVICE_NAMES.planCatalog)
      : undefined;
    return bootstrapWebConsoleSelfSignup({
      configuration: this.options.selfSignupConfiguration,
      database,
      authStorage,
      rateLimits,
      apiEnabled: true,
      turnstileVerifier: this.options.selfSignupTurnstileVerifier,
      starterPortfolio: this.options.selfSignupStarterPortfolio,
      billingProvisioner: this.options.selfSignupBillingProvisioner,
      billingEnabled,
      planCatalog,
      portfolioStore: stores.portfolioStore,
      withUserContext: resolveSelfSignupUserContext(container, this.options.now ?? (() => new Date())),
      now: this.options.now,
    });
  }

  private optionalCompositionMounts(
    hostedHooks: ReturnType<typeof bootstrapHostedHooks> | undefined,
    billing: Awaited<ReturnType<WebConsoleRegistrar['registerBilling']>>,
    onboarding: Awaited<ReturnType<typeof bootstrapWebConsoleOnboarding>>,
    selfSignup: ReturnType<typeof bootstrapWebConsoleSelfSignup>,
  ) {
    return {
      ...this.hostedHookMount(hostedHooks),
      ...this.billingMount(billing),
      ...(onboarding ? { onboarding: { claimPageRouter: onboarding.claimPageRouter, apiRouter: onboarding.apiRouter } } : {}),
      ...(selfSignup ? { selfSignupRouter: selfSignup.router } : {}),
    };
  }

  private async registerBilling(
    container: DiContainerFacade,
    registry: ConsoleModuleRegistry,
    database: DatabaseInstance | undefined,
    stores: Pick<ConsoleStoreSet, 'runtimeSessionControlStore' | 'portfolioStore'>,
  ): Promise<{
    readonly store?: PostgresBillingConsoleStore;
    readonly moduleRegistered: boolean;
    readonly webhookRouter?: Router;
    readonly cancelActiveSubscriptionsForUser?: BillingSubscriptionCancellationHook;
    readonly cleanupScheduler: BillingCleanupScheduler | null;
  } | undefined> {
    if (!container.hasRegistration(BILLING_SERVICE_NAMES.enabled) && this.options.enableBillingRoutes === true) {
      await new BillingServiceRegistrar().bootstrapAndRegister(container, {
        enabled: true,
        config: this.options.billingConfig,
        publicBaseUrl: this.options.publicBaseUrl,
        portfolioStore: stores.portfolioStore,
        runtimeStore: stores.runtimeSessionControlStore,
        registerCleanup: this.options.registerCleanup,
        now: this.options.now,
        reportCleanupError: this.options.reportBillingCleanupError,
      });
    }
    if (
      !container.hasRegistration(BILLING_SERVICE_NAMES.enabled) ||
      !container.resolve<boolean>(BILLING_SERVICE_NAMES.enabled)
    ) {
      return undefined;
    }

    const store = container.hasRegistration(BILLING_SERVICE_NAMES.store)
      ? container.resolve<PostgresBillingConsoleStore>(BILLING_SERVICE_NAMES.store)
      : undefined;
    const service = container.hasRegistration(BILLING_SERVICE_NAMES.service)
      ? container.resolve<BillingService>(BILLING_SERVICE_NAMES.service)
      : undefined;
    const webhookRouter = container.hasRegistration(BILLING_SERVICE_NAMES.webhookRouter)
      ? container.resolve<Router>(BILLING_SERVICE_NAMES.webhookRouter)
      : undefined;
    const cancelActiveSubscriptionsForUser = container.hasRegistration(BILLING_SERVICE_NAMES.subscriptionCancellationHook)
      ? container.resolve<BillingSubscriptionCancellationHook>(BILLING_SERVICE_NAMES.subscriptionCancellationHook)
      : undefined;
    const cleanupScheduler =
      this.options.registerCleanup !== false && container.hasRegistration(BILLING_SERVICE_NAMES.cleanupScheduler)
        ? container.resolve<BillingCleanupScheduler>(BILLING_SERVICE_NAMES.cleanupScheduler)
        : null;

    const moduleRegistered =
      this.options.enableBillingRoutes === true &&
      Boolean(database) &&
      Boolean(this.options.publicBaseUrl) &&
      !isRouteModuleOmitted(this.options, 'billing') &&
      Boolean(service) &&
      Boolean(store);

    if (moduleRegistered && service) {
      registry.register(createBillingConsoleModule({ service }));
    }

    return {
      store,
      moduleRegistered,
      webhookRouter,
      cancelActiveSubscriptionsForUser,
      cleanupScheduler,
    };
  }

  private billingRouteDependencies(
    billing: Awaited<ReturnType<WebConsoleRegistrar['registerBilling']>>,
  ) {
    return billing?.moduleRegistered && billing.store ? [
      routeDependency(
        'billing',
        'billingStore',
        markProductionAdapter(billing.store, 'PostgresBillingConsoleStore'),
        'Hosted billing requires durable PostgreSQL entitlements, subscriptions, promo redemptions, and webhook idempotency ledgers.',
      ),
    ] : [];
  }

  /**
   * Single source of truth for deletion's billing guarantees: hosted billing is "required"
   * exactly when `BillingServiceRegistrar` registered `BILLING_SERVICE_NAMES.enabled = true`,
   * and the cancellation hook / cleanup scheduler are the ones that registrar owns.
   */
  private billingDeletionOptions(
    billing: Awaited<ReturnType<WebConsoleRegistrar['registerBilling']>>,
  ): AccountDeletionBillingOptions {
    const scheduler = billing?.cleanupScheduler ?? null;
    return {
      required: billing !== undefined,
      cancellationHook: billing?.cancelActiveSubscriptionsForUser ?? null,
      drainCleanup: scheduler ? () => scheduler.runBatch() : null,
    };
  }

  private billingMount(
    billing: Awaited<ReturnType<WebConsoleRegistrar['registerBilling']>>,
  ) {
    return {
      ...(billing?.webhookRouter ? { billingWebhookRouter: billing.webhookRouter } : {}),
      ...(billing?.cancelActiveSubscriptionsForUser
        ? { cancelActiveSubscriptionsForUser: billing.cancelActiveSubscriptionsForUser }
        : {}),
    };
  }

  private resolveEntitlementEnforcement(
    container: DiContainerFacade,
    runtimeStore: IRuntimeSessionControlStore,
  ) {
    if (this.options.entitlementEnforcement !== undefined) {
      return this.options.entitlementEnforcement;
    }
    return resolveWebConsoleEntitlementEnforcement({
      container,
      runtimeStore,
      now: this.options.now,
    });
  }
  async bootstrapAndRegister(container: DiContainerFacade): Promise<WebConsoleComposition> {
    const onboardingConfiguration = this.cloneOnboardingConfiguration();
    const database = resolveConsoleDatabase(container);
    const storageBackend = this.consoleStorageBackend(database);
    const memoryProvider = resolveConsoleMemoryProvider(container);
    const memoryDeletionBoundary = this.resolveMemoryDeletionBoundary(container, database, memoryProvider);
    const baseStores = await createConsoleStores(database, memoryDeletionBoundary);
    const stores = {
      ...baseStores,
      portfolioStore: resolvePortfolioElementStore(container, this.options, baseStores.portfolioStore, database, memoryProvider),
      portfolioSyncJobStore: resolvePortfolioSyncJobStore(container, this.options, baseStores.portfolioSyncJobStore),
    };
    const adminAuditWriter = resolveAdminAuditWriter(database, container);
    const adminAuditQuery = resolveAdminAuditQuery(database, container, this.options);
    const approvalAuditQuery = resolveApprovalAuditQuery(database, container, this.options);
    const authenticationAuditQuery = resolveAuthenticationAuditQuery(database, container, this.options);
    const accountAdminMutationTransactionRunner = resolveAccountAdminMutationTransactionRunner({
      database,
      container,
      accountAdminStore: stores.accountAdminStore,
      accountAllowlistStore: stores.accountAllowlistStore,
      securityInvalidationStore: stores.securityInvalidationStore,
      adminAuditWriter,
      memoryDeletionBoundary,
    });
    const registry = new ConsoleModuleRegistry();
    const consoleOAuthClient = resolveConsoleOAuthClient(container, this.options);
    const authStorage = resolveAuthStorage(container, this.options);
    const oauthGrantRevocationService = resolveOAuthGrantRevocationService({
      container,
      options: this.options,
      database,
      authStorage,
    });
    const userConfigStore = resolveUserConfigStore(database, container);
    const opaqueValueHmacKey = resolveOpaqueValueHmacKey(container, this.options);
    const opaqueValues = new HmacConsoleOpaqueValueService(opaqueValueHmacKey);
    const secretEncryption = resolveSecretEncryption(container, this.options);
    const githubIntegrationProvider = resolveGitHubIntegrationProvider(container, this.options);
    const explicitIntegrationProviders = resolveConfiguredIntegrationProviders(container, this.options);
    assertIntegrationCredentialEncryptionConfigured(
      secretEncryption,
      githubIntegrationProvider,
      explicitIntegrationProviders,
    );
    const integrationPublicBaseUrl = resolveIntegrationPublicBaseUrl(
      this.options,
      githubIntegrationProvider,
      explicitIntegrationProviders,
    );
    const sessionActivationStateAdapter = resolveSessionActivationStateAdapter(container, database, this.options);
    const sessionActivationEventSink = resolveSessionActivationEventSink(container, database);
    const sessionApprovalStore = resolveSessionApprovalStore(container, database, this.options);
    const sessionApprovalEventSink = resolveSessionApprovalEventSink(container, database, this.options);
    const sessionExecutionReader = resolveSessionExecutionReader(container, database, this.options);
    const sessionGatekeeperReader = resolveSessionGatekeeperReader(container, database, this.options);
    const protectedCorrelationRateLimitStore = resolveRateLimitStore(container);
    const gatewayLinks = this.options.gatewayLinks ?? new GatewayLinks(env.DOLLHOUSE_SUPERVISION_GATEWAY_LINKS);
    // Reuse the RLS-scoped bulk query, even when mobile access is disabled.
    const accountApprovals = database && container.hasRegistration('DatabaseInstance')
      ? new PostgresCompanionApprovalStore(container.resolve<DatabaseInstance>('DatabaseInstance'),
        database, resolveOptionalAuditHmacResolver(container)) : undefined;
    const { companionTokens, ...companion } = this.companionMount(container, stores.identityResolver,
      protectedCorrelationRateLimitStore, gatewayLinks, accountApprovals,
      authStorage && consoleOAuthClient && secretEncryption && integrationPublicBaseUrl
        ? { storage: authStorage, opaqueValues } : undefined);
    const hostedHooks = this.registerHostedHooks(container, registry, database, stores, sessionActivationStateAdapter, sessionExecutionReader, opaqueValueHmacKey);
    const billing = await this.registerBilling(container, registry, database, stores);
    const telemetryQuery = resolveTelemetryQuery(container, database, this.options);
    const ownedActivityQuery = resolveOwnedActivityQuery(container, database, this.options);
    const ownedMetricQuery = resolveOwnedMetricQuery(container, database, this.options);
    const systemMetricsSource = resolveSystemMetricsSource(container, this.options);
    const operatorConfigStore = resolveOperatorConfigStore(database, container, this.options);
    const signingKeyStore = resolveSigningKeyStore(database, container, this.options);
    const accountInviteIssuer = resolveAccountInviteIssuer({
      container,
      options: this.options,
      database,
      signingKeyStore,
      publicBaseUrl: integrationPublicBaseUrl,
    });
    const authPolicyStore = await resolveAuthPolicyStore(database, container, this.options);
    const activationProfile = resolveWebConsoleActivationProfile({
      activationProfile: this.options.activationProfile,
      deploymentSignal: this.options.deploymentSignal,
    });
    const securityInvalidationRuntime = await resolveSecurityInvalidationRuntime({
      activationProfile,
      container,
      options: this.options,
      stores,
      storageBackend: storageBackend,
    });
    const securityInvalidationReadiness = securityInvalidationRuntime.readiness;
    // Single enforcer owned by BillingServiceRegistrar; null when billing is disabled or local mode.
    const entitlementEnforcement = this.resolveEntitlementEnforcement(container, stores.runtimeSessionControlStore);
    const portfolioSyncWorker = resolvePortfolioSyncWorker({
      activationProfile,
      container,
      options: this.options,
      stores,
      secretEncryption,
      storageBackend: storageBackend,
    });
    const productionReadiness = await resolveProductionReadinessForActivation(
      activationProfile,
      securityInvalidationReadiness,
      portfolioSyncWorker,
      this.options,
      container,
      database,
    );
    const onboarding = await bootstrapWebConsoleOnboarding({
      configuration: onboardingConfiguration, database, authStorage,
      rateLimits: protectedCorrelationRateLimitStore, opaqueValues,
      adminAuditKeys: resolveOptionalAuditHmacResolver(container),
      apiEnabled: this.options.enableApiV1Mount === true,
      sharedHosted: activationProfile === 'shared-hosted',
      accountAdminEnabled: !isRouteModuleOmitted(this.options, 'accountAdmin'),
      publicBaseUrl: this.options.publicBaseUrl,
    });
    const selfSignup = this.bootstrapSelfSignup(container, database, authStorage, protectedCorrelationRateLimitStore, stores);
    const apiV1MountState = createApiV1MountState();
    const migrationLedgerMonitor = resolveMigrationLedgerMonitor(this.options, database);
    const canaryMonitor = createCanaryMonitor(container, this.options, database, {
      runtimeStore: stores.runtimeSessionControlStore,
      approvalStore: sessionApprovalStore,
      executionReader: sessionExecutionReader,
      gatekeeperReader: sessionGatekeeperReader,
    });
    const healthProbes = createConsoleHealthProbes({
      database,
      stores,
      authStorage,
      securityInvalidationReadiness,
      routesMounted: apiV1MountState.mounted,
      migrationLedgerMonitor,
      canaryMonitor,
      signInAllowlistAuthority: resolveSignInAllowlistAuthority(container),
      auditTelemetrySources: auditTelemetrySourcesFrom({
        adminAuditQuery, approvalAuditQuery, authenticationAuditQuery, telemetryQuery,
      }),
    });
    const operationHealthChecks = createOperationHealthChecks(healthProbes, container);
    registry.register(createHealthModule({
      readiness: createHealthReadinessInputs(healthProbes, stores),
      now: this.options.now,
    }));
    // Bootstrap metadata (route manifest + role catalog); the manifest is resolved
    // lazily so it reflects every module registered after this point.
    registry.register(createConsoleMetaModule({
      getRouteManifest: () => registry.createRouteManifest(),
    }));
    if (consoleOAuthClient && secretEncryption && integrationPublicBaseUrl) {
      registry.register(createConsoleBffAuthModule({
        oauthClient: consoleOAuthClient,
        loginTransactions: stores.loginTransactionStore,
        sessionStore: stores.sessionStore,
        identityResolver: stores.identityResolver,
        accountAdminStore: stores.accountAdminStore,
        opaqueValues,
        secretEncryption,
        publicBaseUrl: integrationPublicBaseUrl,
        factorStore: stores.factorStore,
        now: this.options.now,
        selfSignupCompletion: selfSignup?.completionHandler,
      }));
    }
    registerRouteModule(registry, this.options, 'audit', () => createAuditModule({
      adminAuditQuery,
      approvalAuditQuery,
      authenticationAuditQuery,
    }));
    registerRouteModule(registry, this.options, 'operations', () => createOperationsModule({
      healthChecks: operationHealthChecks,
      telemetry: telemetryQuery,
      operatorConfigStore,
      systemMetrics: systemMetricsSource,
      httpMetrics: this.resolveHttpMetricsSource(container),
      ...(canaryMonitor ? { canary: canaryMonitor } : {}),
      setupStatus: this.buildOperationsSetupStatus(database, healthProbes, onboarding !== null),
      now: this.options.now,
    }));
    registerRouteModule(registry, this.options, SECURITY_ADMIN_MODULE_ID, () => createSecurityAdminModule({
      signingKeyStore,
      factorStore: stores.factorStore,
      invalidationStore: stores.securityInvalidationStore,
      authPolicyStore,
      blockRecovery: this.resolveSecurityBlockRecovery(container, database, adminAuditWriter, opaqueValues),
      now: this.options.now,
    }));
    registerRouteModule(registry, this.options, 'accountAdmin', () => createAccountAdminModule({
      accountAdminStore: stores.accountAdminStore,
      accountAllowlistStore: stores.accountAllowlistStore,
      sessionStore: stores.sessionStore,
      authStorage,
      accountInviteIssuer,
      oauthGrantRevocationService,
      runtimeSessionControlStore: stores.runtimeSessionControlStore,
      integrationStore: stores.integrationStore,
      runtimeTerminationAcknowledgementTimeoutMs: this.options.runtimeTerminationAcknowledgementTimeoutMs,
      accountAdminMutationTransactionRunner,
      memoryDeletionBoundary,
      billing: this.billingDeletionOptions(billing),
      enableAccountAllowlistRoutes: this.options.enableAccountAllowlistRoutes === true,
      now: this.options.now,
    }));
    if (onboarding) registry.register(onboarding.adminModule);
    registerRouteModule(registry, this.options, 'runtimeSessions', () => createRuntimeSessionModule({
      ...(database && this.options.enableApiV1Mount === true && this.options.publicBaseUrl ? { connect: {
        defaultConnectionName: env.DOLLHOUSE_DEFAULT_CONNECTION_NAME, hasHistory: connectedSessionHistory(database),
      } } : {}),
      runtimeStore: stores.runtimeSessionControlStore,
      accountAdminStore: stores.accountAdminStore,
      now: this.options.now,
    }));
    registerRouteModule(registry, this.options, 'activations', () => createActivationModule({
      runtimeStore: stores.runtimeSessionControlStore,
      portfolioStore: stores.portfolioStore,
      activationState: sessionActivationStateAdapter,
      eventSink: sessionActivationEventSink,
      now: this.options.now,
    }));
    registerRouteModule(registry, this.options, 'approvals', () => createApprovalModule({
      gatewayLinks,
      pendingByUser: accountApprovals && (userId => accountApprovals.listPendingAcrossSessions(userId, 100)),
      runtimeStore: stores.runtimeSessionControlStore,
      approvalStore: sessionApprovalStore,
      eventSink: sessionApprovalEventSink,
      now: this.options.now,
    }));
    registerRouteModule(registry, this.options, 'executions', () => createExecutionModule({
      runtimeStore: stores.runtimeSessionControlStore,
      executionReader: sessionExecutionReader,
      gatekeeperReader: sessionGatekeeperReader,
      now: this.options.now,
    }));
    registerRouteModule(registry, this.options, 'session-telemetry', () => createSessionTelemetryModule({
      runtimeStore: stores.runtimeSessionControlStore,
      ownedActivityQuery,
      ownedMetricQuery,
      now: this.options.now,
    }));
    // The Logs tab reads the server's own logs from the in-memory log sink (a
    // backend-agnostic source, independent of the storage backend), filtered to
    // the authenticated user.
    registerRouteModule(registry, this.options, 'me-logs', () => createMeLogsModule({
      logSource: resolveConsoleLogSource(container),
    }));
    // Same outbound overrides the gateway/bridge honor, so curated and
    // per-request-built provider OAuth token-endpoint calls share one guarded
    // transport (and wired tests can route them to a local upstream).
    const integrationProviderOutbound = this.resolveIntegrationProviderOutbound(container);
    const seededIntegrationProviders = await this.loadSeededIntegrationProviders(
      secretEncryption,
      stores,
      opaqueValues,
      integrationProviderOutbound,
    );
    const configuredIntegrationProviders = [
      ...explicitIntegrationProviders,
      ...seededIntegrationProviders,
    ];
    // The early check covers explicit providers needed by bootstrap services;
    // repeat it over the composed registry so seed-backed OAuth providers cannot
    // activate without a callback base URL.
    resolveIntegrationPublicBaseUrl(
      this.options,
      githubIntegrationProvider,
      configuredIntegrationProviders,
    );
    registerRouteModule(registry, this.options, 'integrations', () => createIntegrationModule({
      companionTokens,
      integrationStore: stores.integrationStore,
      descriptorStore: stores.integrationDescriptorStore,
      openApiSpecStore: stores.integrationOpenApiSpecStore,
      loginTransactions: stores.loginTransactionStore,
      opaqueValues,
      secretEncryption,
      githubProvider: githubIntegrationProvider,
      configuredProviders: configuredIntegrationProviders,
      providerOutbound: integrationProviderOutbound,
      publicBaseUrl: integrationPublicBaseUrl,
      now: this.options.now,
    }));
    registerRouteModule(registry, this.options, 'portfolio', () => createPortfolioModule({
      portfolioStore: stores.portfolioStore,
      integrationStore: stores.integrationStore,
      syncJobStore: stores.portfolioSyncJobStore,
      enablePortfolioWriteRoutes: this.options.enablePortfolioWriteRoutes === true,
      importReview: database ? {
        acknowledgments: new PortfolioImportAcknowledgments(opaqueValues),
        quarantine: new PostgresPortfolioImportQuarantine(database),
      } : undefined,
      readImportQuota: database && entitlementEnforcement
        ? createPortfolioImportQuotaReader(database, entitlementEnforcement.enforcer)
        : undefined,
      now: this.options.now,
      activityEventSink: resolvePortfolioActivityEventSink(container, database, this.options),
    }));
    this.registerCollectionModuleIfEnabled(container, registry, stores.portfolioStore);
    registerRouteModule(registry, this.options, 'selfService', () => createSelfServiceModule({
      accountAdminStore: stores.accountAdminStore,
      userConfigStore,
      memoryDeletionBoundary,
      integrationStore: stores.integrationStore,
      sessionStore: stores.sessionStore,
      oauthGrantRevocationService,
      runtimeSessionControlStore: stores.runtimeSessionControlStore,
      runtimeTerminationAcknowledgementTimeoutMs: this.options.runtimeTerminationAcknowledgementTimeoutMs,
      hookStore: hostedHooks?.store ?? (database ? new PostgresHookStore(database) : null),
      accountAdminMutationTransactionRunner,
      factorStore: stores.factorStore,
      billing: this.billingDeletionOptions(billing),
      now: this.options.now,
    }));
    registerRouteModule(registry, this.options, 'selfSecurity', () => createSelfSecurityModule({
      accountLinks: createAccountLinks(container, database, authStorage, opaqueValues, stores.sessionStore, !!selfSignup),
      factorStore: stores.factorStore,
      sessionStore: stores.sessionStore,
      now: this.options.now,
    }));
    const protectedCorrelationRateLimiter = resolveProtectedCorrelationRateLimiter(container, this.options);
    const portfolioExportRateLimiter = resolvePortfolioExportRateLimiter(container, this.options, opaqueValueHmacKey);
    const collectionFetchRateLimiter = this.resolveCollectionFetchRateLimiterWithWarning(container);
    assertWebConsoleProductionActivation({
      activationProfile,
      storageBackend: storageBackend,
      enableAccountAllowlistRoutes: this.options.enableAccountAllowlistRoutes === true,
      requireExplicitProductionAdapterMetadata: this.options.requireExplicitProductionAdapterMetadata === true,
      readiness: productionReadiness,
      stores: createProductionCoreStores(stores),
      registeredRouteModuleIds: registeredRouteModuleIds(registry),
      routeDependencies: [
        ...this.hostedHookRouteDependencies(hostedHooks, stores, sessionActivationStateAdapter, sessionExecutionReader),
        ...this.billingRouteDependencies(billing),
        ...this.onboardingRouteDependencies(onboarding, protectedCorrelationRateLimitStore),
        ...createProductionRouteDependencies({
          stores,
          services: {
            accountInviteIssuer,
            oauthGrantRevocationService,
            protectedCorrelationRateLimiter,
            protectedCorrelationRateLimitStore,
            collectionFetchRateLimiter,
            portfolioExportRateLimiter,
            adminAuditQuery,
            approvalAuditQuery,
            authenticationAuditQuery,
            githubIntegrationProvider,
            ownedActivityQuery,
            ownedMetricQuery,
            accountAdminMutationTransactionRunner,
            operatorConfigStore,
            signingKeyStore,
            authPolicyStore,
            userConfigStore,
            sessionActivationStateAdapter,
            sessionActivationEventSink,
            sessionApprovalStore,
            sessionApprovalEventSink,
            sessionExecutionReader,
            sessionGatekeeperReader,
            telemetryQuery,
          },
        }),
      ],
      services: {
        authStorage,
        secretEncryption,
        consoleOAuthClient,
        integrationPublicBaseUrl,
        adminAuditWriter,
        authPolicyStore,
      },
    });
    const apiV1Mount = createApiV1Mount({
      memoryUpgradeLifecycle: this.resolveMemoryUpgradeLifecycle(container),
      activationProfile,
      options: this.options,
      registry,
      sessionStore: stores.sessionStore,
      identityResolver: stores.identityResolver,
      opaqueValues,
      integrationPublicBaseUrl,
      adminAuditWriter,
      idempotencyStore: stores.idempotencyStore,
      runtimeStore: stores.runtimeSessionControlStore,
      authPolicyStore,
      protectedCorrelationRateLimiter,
      collectionFetchRateLimiter,
      entitlementEnforcement,
      portfolioExportRateLimiter,
      apiV1MountState,
      userContext: resolveConsoleUserContext(container),
    });
    this.assertOnboardingApiV1Mount(onboarding, apiV1Mount);
    const cleanupScheduler = this.createCleanupScheduler(stores, database, container);
    const billingCleanupScheduler = billing?.cleanupScheduler ?? null;
    const composition: WebConsoleComposition = {
      ...companion,
      ...this.optionalCompositionMounts(hostedHooks, billing, onboarding, selfSignup),
      activationProfile,
      registry,
      ...stores,
      opaqueValues,
      secretEncryption,
      adminAuditWriter,
      adminAuditQuery,
      approvalAuditQuery,
      authenticationAuditQuery,
      accountAdminMutationTransactionRunner,
      protectedCorrelationRateLimiter,
      sessionActivationStateAdapter,
      sessionActivationEventSink,
      sessionApprovalStore,
      sessionApprovalEventSink,
      sessionExecutionReader,
      sessionGatekeeperReader,
      telemetryQuery,
      ownedActivityQuery,
      ownedMetricQuery,
      oauthGrantRevocationService,
      consoleOAuthClient,
      authStorage,
      accountInviteIssuer,
      githubIntegrationProvider,
      operatorConfigStore,
      signingKeyStore,
      authPolicyStore,
      userConfigStore,
      securityInvalidationReadiness,
      securityInvalidationProcessor: securityInvalidationRuntime.processor,
      portfolioSyncWorker,
      entitlementEnforcement,
      apiV1Mount,
      cleanupScheduler,
      billingCleanupScheduler,
      canaryMonitor,
      storageBackend: storageBackend,
      get routesMounted() {
        return apiV1MountState.mounted();
      },
      isSafeToServe: serveSafetyCheck(migrationLedgerMonitor),
    };

    registerWebConsoleCompositionServices(container, composition);

    return composition;
  }

  private createCleanupScheduler(
    stores: Pick<WebConsoleComposition,
      'sessionStore' | 'loginTransactionStore' | 'idempotencyStore' | 'runtimeSessionControlStore'
    >,
    database: DatabaseInstance | undefined,
    container: DiContainerFacade,
  ): ConsoleStoreCleanupScheduler | null {
    if (this.options.registerCleanup === false) return null;
    const reportError = this.options.reportCleanupError;
    if (!reportError) {
      throw new Error('Web console cleanup registration requires reportCleanupError');
    }
    if (!container.hasRegistration('LifecycleService')) {
      throw new Error('Web console cleanup registration requires LifecycleService');
    }
    const retentionStore = (target: AuditRetentionTarget) => database
      ? markProductionAdapter(new PostgresConsoleAuditRetentionStore(database, target), 'PostgresConsoleAuditRetentionStore')
      : undefined;
    const scheduler = new ConsoleStoreCleanupScheduler({
      stores: {
        ...stores,
        sessionActivityStore: retentionStore('sessionActivityEvents'),
        approvalAuditStore: retentionStore('approvalAuditEvents'),
        hookDecisionStore: retentionStore('hookDecisions'),
        sessionActivationStore: retentionStore('sessionActivationEvents'),
        dangerZoneBlockStore: retentionStore('dangerZoneBlocks'),
        companionChallengeStore: database
          ? markProductionAdapter(new CompanionChallengeRetentionStore(database), 'CompanionChallengeRetentionStore')
          : undefined,
        companionReplyStore: database ? { sweepExpired: before => pruneExpiredReplies(database, before) } : undefined,
      },
      intervalMs: this.options.cleanupIntervalMs,
      now: this.options.now,
      reportError,
    });
    scheduler.register(container.resolve('LifecycleService'));
    return scheduler;
  }
}

export function registeredRouteModuleIds(registry: ConsoleModuleRegistry): readonly string[] {
  return [...new Set(registry.createRouteManifest().routes.map(route => route.moduleId))];
}

function registerRouteModule(
  registry: ConsoleModuleRegistry,
  options: WebConsoleRegistrarOptions,
  moduleId: WebConsoleOmittableRouteModuleId,
  createModule: () => Parameters<ConsoleModuleRegistry['register']>[0],
): void {
  if (isRouteModuleOmitted(options, moduleId)) return;
  registry.register(createModule());
}

function isRouteModuleOmitted(
  options: Pick<WebConsoleRegistrarOptions, 'omittedRouteModuleIds'>,
  moduleId: WebConsoleOmittableRouteModuleId,
): boolean {
  return new Set(options.omittedRouteModuleIds ?? []).has(moduleId);
}

function createProductionCoreStores(stores: ConsoleStoreSet): Readonly<Record<string, unknown>> {
  return {
    sessionStore: stores.sessionStore,
    loginTransactionStore: stores.loginTransactionStore,
    idempotencyStore: stores.idempotencyStore,
    securityInvalidationStore: stores.securityInvalidationStore,
    identityResolver: stores.identityResolver,
  };
}

export function createProductionRouteDependencies(options: {
  readonly stores: ConsoleStoreSet;
  readonly services: {
    readonly accountInviteIssuer: IConsoleAccountInviteIssuer | null;
    readonly oauthGrantRevocationService: IOAuthGrantRevocationService | null;
    readonly protectedCorrelationRateLimiter: ConsoleProtectedCorrelationRateLimiter | null;
    readonly protectedCorrelationRateLimitStore: IRateLimitStore | null;
    readonly collectionFetchRateLimiter: ConsoleCollectionFetchRateLimiter | null;
    readonly portfolioExportRateLimiter: ConsolePortfolioExportRateLimiter;
    readonly adminAuditQuery: IAdminAuditQuery;
    readonly approvalAuditQuery: IApprovalAuditQuery;
    readonly authenticationAuditQuery: IAuthenticationAuditQuery;
    readonly githubIntegrationProvider: IGitHubIntegrationProvider | null;
    readonly ownedActivityQuery: IOwnedActivityQuery;
    readonly ownedMetricQuery: IOwnedMetricQuery;
    readonly accountAdminMutationTransactionRunner: IAccountAdminMutationTransactionRunner;
    readonly operatorConfigStore: IOperatorConfigStore;
    readonly signingKeyStore: ISigningKeyStore;
    readonly authPolicyStore: IConsoleAuthPolicyStore;
    readonly userConfigStore: IUserConfigStore;
    readonly sessionActivationStateAdapter: ISessionActivationStateAdapter;
    readonly sessionActivationEventSink: ISessionActivationEventSink;
    readonly sessionApprovalStore: SessionApprovalStore;
    readonly sessionApprovalEventSink: ISessionApprovalEventSink;
    readonly sessionExecutionReader: SessionExecutionReader;
    readonly sessionGatekeeperReader: SessionGatekeeperReader;
    readonly telemetryQuery: IConsoleTelemetryQuery;
  };
}): readonly WebConsoleProductionRouteDependency[] {
  return [
    routeDependency('accountAdmin', 'accountAdminStore', options.stores.accountAdminStore,
      'accountAdmin routes require production account administration persistence or must be omitted before hosted/shared mount.'),
    routeDependency('accountAdmin', 'accountAllowlistStore', options.stores.accountAllowlistStore,
      'accountAdmin allowlist routes require production account allowlist persistence or must be omitted before hosted/shared mount.'),
    routeDependency('accountAdmin', 'accountAdminMutationTransactionRunner', options.services.accountAdminMutationTransactionRunner,
      'accountAdmin mutation routes require a production transaction runner or must be omitted before hosted/shared mount.'),
    routeDependency('accountAdmin', 'accountInviteIssuer', options.services.accountInviteIssuer,
      'accountAdmin invite routes require a production invite issuer or must be omitted before hosted/shared mount.'),
    routeDependency('accountAdmin', 'oauthGrantRevocationService', options.services.oauthGrantRevocationService,
      'accountAdmin credential revocation routes require a production OAuth grant revocation service or must be omitted before hosted/shared mount.'),
    routeDependency('accountAdmin', 'protectedCorrelationRateLimiter', options.services.protectedCorrelationRateLimiter,
      'accountAdmin protected correlation routes require a production protected-correlation rate limiter or must be omitted before hosted/shared mount.'),
    routeDependency('accountAdmin', 'protectedCorrelationRateLimitStore', options.services.protectedCorrelationRateLimitStore,
      'accountAdmin protected correlation routes require a production rate-limit store or must be omitted before hosted/shared mount.'),
    routeDependency('collection', 'collectionFetchRateLimiter', options.services.collectionFetchRateLimiter,
      'collection catalog routes require a production collection-fetch rate limiter or must be omitted before hosted/shared mount.'),
    routeDependency('runtimeSessions', 'runtimeSessionControlStore', options.stores.runtimeSessionControlStore,
      'runtime session routes require production runtime-control persistence or must be omitted before hosted/shared mount.'),
    routeDependency('runtimeSessions', 'accountAdminStore', options.stores.accountAdminStore,
      'runtime session account projections require production account administration persistence or must be omitted before hosted/shared mount.'),
    routeDependency('selfService', 'accountAdminStore', options.stores.accountAdminStore,
      'self-service profile routes require production account administration persistence or must be omitted before hosted/shared mount.'),
    routeDependency('selfService', 'userConfigStore', options.services.userConfigStore,
      'self-service settings routes require production user configuration persistence or must be omitted before hosted/shared mount.'),
    routeDependency('selfSecurity', 'factorStore', options.stores.factorStore,
      'self-security factor routes require production factor persistence or must be omitted before hosted/shared mount.'),
    routeDependency('selfSecurity', 'sessionStore', options.stores.sessionStore,
      'self-security session routes require production console-session persistence or must be omitted before hosted/shared mount.'),
    routeDependency(SECURITY_ADMIN_MODULE_ID, 'signingKeyStore', options.services.signingKeyStore,
      'security-admin signing-key routes require production signing-key persistence or must be omitted before hosted/shared mount.'),
    routeDependency(SECURITY_ADMIN_MODULE_ID, 'factorStore', options.stores.factorStore,
      'security-admin factor routes require production factor persistence or must be omitted before hosted/shared mount.'),
    routeDependency(SECURITY_ADMIN_MODULE_ID, 'authPolicyStore', options.services.authPolicyStore,
      'security-admin auth-policy routes require production auth-policy persistence or must be omitted before hosted/shared mount.'),
    routeDependency('activations', 'portfolioStore', options.stores.portfolioStore,
      'activation routes require production portfolio persistence or must be omitted before hosted/shared mount.'),
    routeDependency('activations', 'runtimeSessionControlStore', options.stores.runtimeSessionControlStore,
      'activation routes require production runtime-control persistence or must be omitted before hosted/shared mount.'),
    routeDependency('activations', 'sessionActivationStateAdapter', options.services.sessionActivationStateAdapter,
      'activation routes require a production activation-state adapter or must be omitted before hosted/shared mount.'),
    routeDependency('activations', 'sessionActivationEventSink', options.services.sessionActivationEventSink,
      'activation routes require a production activation-event sink or must be omitted before hosted/shared mount.'),
    routeDependency('approvals', 'runtimeSessionControlStore', options.stores.runtimeSessionControlStore,
      'approval routes require production runtime-control persistence or must be omitted before hosted/shared mount.'),
    routeDependency('approvals', 'sessionApprovalStore', options.services.sessionApprovalStore,
      'approval routes require a production approval store or must be omitted before hosted/shared mount.'),
    routeDependency('approvals', 'sessionApprovalEventSink', options.services.sessionApprovalEventSink,
      'approval routes require a production approval-event sink or must be omitted before hosted/shared mount.'),
    routeDependency('audit', 'adminAuditQuery', options.services.adminAuditQuery,
      'audit routes require a production admin-audit query backend or must be omitted before hosted/shared mount.'),
    routeDependency('audit', 'approvalAuditQuery', options.services.approvalAuditQuery,
      'audit approval routes require a production approval-audit query backend or must be omitted before hosted/shared mount.'),
    routeDependency('audit', 'authenticationAuditQuery', options.services.authenticationAuditQuery,
      'audit authentication routes require a production authentication-audit query backend or must be omitted before hosted/shared mount.'),
    routeDependency('executions', 'sessionExecutionReader', options.services.sessionExecutionReader,
      'execution routes require a production execution-state reader or must be omitted before hosted/shared mount.'),
    routeDependency('executions', 'sessionGatekeeperReader', options.services.sessionGatekeeperReader,
      'Gatekeeper execution routes require a production live Gatekeeper reader or must be omitted before hosted/shared mount.'),
    routeDependency('integrations', 'integrationStore', options.stores.integrationStore,
      'integration routes require production user-integration persistence or must be omitted before hosted/shared mount.'),
    routeDependency('integrations', 'githubIntegrationProvider', options.services.githubIntegrationProvider,
      'a configured GitHub integration provider must be a production adapter; absence is allowed and disables only GitHub linking.',
      true),
    routeDependency('operations', 'telemetryQuery', options.services.telemetryQuery,
      'operator telemetry routes require a production telemetry query backend or must be omitted before hosted/shared mount.'),
    routeDependency('operations', 'operatorConfigStore', options.services.operatorConfigStore,
      'operator configuration routes require production operator configuration persistence or must be omitted before hosted/shared mount.'),
    routeDependency('portfolio', 'portfolioStore', options.stores.portfolioStore,
      'portfolio routes require production portfolio persistence or must be omitted before hosted/shared mount.'),
    routeDependency('portfolio', 'integrationStore', options.stores.integrationStore,
      'portfolio sync routes require production user-integration persistence or must be omitted before hosted/shared mount.'),
    routeDependency('portfolio', 'portfolioSyncJobStore', options.stores.portfolioSyncJobStore,
      'portfolio sync routes require production sync-job persistence or must be omitted before hosted/shared mount.'),
    routeDependency('session-telemetry', 'ownedActivityQuery', options.services.ownedActivityQuery,
      'owned session log routes require a production activity query backend or must be omitted before hosted/shared mount.'),
    routeDependency('session-telemetry', 'ownedMetricQuery', options.services.ownedMetricQuery,
      'owned session metric routes require a production metric query backend or must be omitted before hosted/shared mount.'),
  ];
}

function routeDependency(
  moduleId: string,
  dependencyName: string,
  value: unknown,
  detail: string,
  optional = false,
): WebConsoleProductionRouteDependency {
  return {
    moduleId,
    dependencyName,
    value,
    detail,
    optional,
  };
}

function registerIfMissing<T>(container: DiContainerFacade, name: string, factory: () => T): void {
  if (!container.hasRegistration(name)) {
    container.register(name, factory);
  }
}

function registerWebConsoleCompositionServices(
  container: DiContainerFacade,
  composition: WebConsoleComposition,
): void {
  container.register(WEB_CONSOLE_SERVICE_NAMES.composition, () => composition);
  container.register(WEB_CONSOLE_SERVICE_NAMES.moduleRegistry, () => composition.registry);
  container.register(WEB_CONSOLE_SERVICE_NAMES.sessionStore, () => composition.sessionStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.loginTransactionStore, () => composition.loginTransactionStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.idempotencyStore, () => composition.idempotencyStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.factorStore, () => composition.factorStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.accountAdminStore, () => composition.accountAdminStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.accountAllowlistStore, () => composition.accountAllowlistStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.integrationStore, () => composition.integrationStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.integrationDescriptorStore, () => composition.integrationDescriptorStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.integrationOpenApiSpecStore, () => composition.integrationOpenApiSpecStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.portfolioStore, () => composition.portfolioStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.portfolioSyncJobStore, () => composition.portfolioSyncJobStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.securityInvalidationStore, () => composition.securityInvalidationStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.runtimeSessionControlStore, () => composition.runtimeSessionControlStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.identityResolver, () => composition.identityResolver);
  container.register(WEB_CONSOLE_SERVICE_NAMES.opaqueValues, () => composition.opaqueValues);
  if (composition.secretEncryption) {
    container.register(WEB_CONSOLE_SERVICE_NAMES.secretEncryption, () => composition.secretEncryption);
  }
  container.register(WEB_CONSOLE_SERVICE_NAMES.adminAuditWriter, () => composition.adminAuditWriter);
  container.register(WEB_CONSOLE_SERVICE_NAMES.adminAuditQuery, () => composition.adminAuditQuery);
  container.register(WEB_CONSOLE_SERVICE_NAMES.approvalAuditQuery, () => composition.approvalAuditQuery);
  container.register(WEB_CONSOLE_SERVICE_NAMES.authenticationAuditQuery, () => composition.authenticationAuditQuery);
  container.register(
    WEB_CONSOLE_SERVICE_NAMES.accountAdminMutationTransactionRunner,
    () => composition.accountAdminMutationTransactionRunner,
  );
  if (composition.protectedCorrelationRateLimiter) {
    container.register(
      WEB_CONSOLE_SERVICE_NAMES.protectedCorrelationRateLimiter,
      () => composition.protectedCorrelationRateLimiter,
    );
  }
  container.register(WEB_CONSOLE_SERVICE_NAMES.sessionActivationStateAdapter, () => composition.sessionActivationStateAdapter);
  container.register(WEB_CONSOLE_SERVICE_NAMES.sessionActivationEventSink, () => composition.sessionActivationEventSink);
  container.register(WEB_CONSOLE_SERVICE_NAMES.sessionApprovalStore, () => composition.sessionApprovalStore);
  container.register(WEB_CONSOLE_SERVICE_NAMES.sessionApprovalEventSink, () => composition.sessionApprovalEventSink);
  container.register(WEB_CONSOLE_SERVICE_NAMES.sessionExecutionReader, () => composition.sessionExecutionReader);
  container.register(WEB_CONSOLE_SERVICE_NAMES.sessionGatekeeperReader, () => composition.sessionGatekeeperReader);
  container.register(WEB_CONSOLE_SERVICE_NAMES.telemetryQuery, () => composition.telemetryQuery);
  container.register(
    WEB_CONSOLE_SERVICE_NAMES.selfSignupActive,
    () => Boolean(composition.selfSignupRouter) && composition.apiV1Mount?.mounted() === true,
    { singleton: false },
  );
  registerOptionalWebConsoleCompositionServices(container, composition);
}

function registerOptionalWebConsoleCompositionServices(
  container: DiContainerFacade,
  composition: WebConsoleComposition,
): void {
  if (composition.oauthGrantRevocationService && !container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.oauthGrantRevocationService)) {
    container.register(WEB_CONSOLE_SERVICE_NAMES.oauthGrantRevocationService, () => composition.oauthGrantRevocationService);
  }
  if (composition.consoleOAuthClient && !container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.consoleOAuthClient)) {
    container.register(WEB_CONSOLE_SERVICE_NAMES.consoleOAuthClient, () => composition.consoleOAuthClient);
  }
  if (composition.authStorage && !container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.authStorage)) {
    container.register(WEB_CONSOLE_SERVICE_NAMES.authStorage, () => composition.authStorage);
  }
  if (composition.accountInviteIssuer && !container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.accountInviteIssuer)) {
    container.register(WEB_CONSOLE_SERVICE_NAMES.accountInviteIssuer, () => composition.accountInviteIssuer);
  }
  if (composition.githubIntegrationProvider && !container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.githubIntegrationProvider)) {
    container.register(WEB_CONSOLE_SERVICE_NAMES.githubIntegrationProvider, () => composition.githubIntegrationProvider);
  }
  registerIfMissing(container, WEB_CONSOLE_SERVICE_NAMES.operatorConfigStore, () => composition.operatorConfigStore);
  registerIfMissing(container, WEB_CONSOLE_SERVICE_NAMES.signingKeyStore, () => composition.signingKeyStore);
  registerIfMissing(container, WEB_CONSOLE_SERVICE_NAMES.authPolicyStore, () => composition.authPolicyStore);
  registerIfMissing(container, WEB_CONSOLE_SERVICE_NAMES.userConfigStore, () => composition.userConfigStore);
  registerIfMissing(
    container,
    WEB_CONSOLE_SERVICE_NAMES.securityInvalidationReadiness,
    () => composition.securityInvalidationReadiness,
  );
  if (composition.securityInvalidationProcessor) {
    registerIfMissing(
      container,
      WEB_CONSOLE_SERVICE_NAMES.securityInvalidationProcessor,
      () => composition.securityInvalidationProcessor,
    );
  }
  if (composition.portfolioSyncWorker) {
    registerIfMissing(
      container,
      WEB_CONSOLE_SERVICE_NAMES.portfolioSyncWorker,
      () => composition.portfolioSyncWorker,
    );
  }
  if (composition.apiV1Mount) {
    container.register(WEB_CONSOLE_SERVICE_NAMES.apiV1Mount, () => composition.apiV1Mount);
  }
  if (composition.cleanupScheduler) {
    container.register(WEB_CONSOLE_SERVICE_NAMES.cleanupScheduler, () => composition.cleanupScheduler);
  }
  if (composition.billingCleanupScheduler) {
    container.register(
      WEB_CONSOLE_SERVICE_NAMES.billingCleanupScheduler,
      () => composition.billingCleanupScheduler,
    );
  }
}

function createApiV1MountState(): Pick<WebConsoleApiV1Mount, 'mounted' | 'markMounted'> {
  let mounted = false;
  return {
    mounted: () => mounted,
    markMounted: () => {
      mounted = true;
    },
  };
}

function createApiV1Mount(options: {
  readonly memoryUpgradeLifecycle?: import('../lifecycle/MemoryUpgradeLifecycle.js').MemoryUpgradeLifecycle;
  readonly activationProfile: WebConsoleActivationProfile;
  readonly options: WebConsoleRegistrarOptions;
  readonly registry: ConsoleModuleRegistry;
  readonly sessionStore: IConsoleSessionStore;
  readonly identityResolver: IConsoleIdentityResolver;
  readonly opaqueValues: IConsoleOpaqueValueService;
  readonly integrationPublicBaseUrl: string | null;
  readonly adminAuditWriter: IAdminAuditWriter;
  readonly idempotencyStore: IIdempotencyStore;
  readonly runtimeStore: IRuntimeSessionControlStore;
  readonly authPolicyStore: IConsoleAuthPolicyStore;
  readonly protectedCorrelationRateLimiter: ConsoleProtectedCorrelationRateLimiter | null;
  readonly collectionFetchRateLimiter: ConsoleCollectionFetchRateLimiter | null;
  readonly entitlementEnforcement: ConsoleEntitlementEnforcementOptions | null;
  readonly portfolioExportRateLimiter: ConsolePortfolioExportRateLimiter;
  readonly apiV1MountState: Pick<WebConsoleApiV1Mount, 'mounted' | 'markMounted'>;
  readonly userContext: ReturnType<typeof resolveConsoleUserContext>;
}): WebConsoleApiV1Mount | null {
  if (options.options.enableApiV1Mount !== true) return null;
  if (options.activationProfile !== 'shared-hosted') {
    throw new Error('Web console /api/v1 mount requires shared-hosted activation profile');
  }
  const consoleOrigin = options.options.consoleOrigin ?? originFromPublicBaseUrl(options.integrationPublicBaseUrl);
  const router = assembleSecuredConsoleRouter(options.registry, {
    memoryUpgradeLifecycle: options.memoryUpgradeLifecycle,
    sessionStore: options.sessionStore,
    identityResolver: options.identityResolver,
    opaqueValues: options.opaqueValues,
    consoleOrigin,
    adminAuditWriter: options.adminAuditWriter,
    idempotencyStore: options.idempotencyStore,
    runtimeStore: options.runtimeStore,
    authPolicyStore: options.authPolicyStore,
    protectedCorrelationRateLimiter: options.protectedCorrelationRateLimiter,
    collectionFetchRateLimiter: options.collectionFetchRateLimiter,
    entitlementEnforcement: options.entitlementEnforcement,
    portfolioExportRateLimiter: options.portfolioExportRateLimiter,
    idleTimeoutMs: options.options.consoleSessionIdleTimeoutMs ?? 30 * 60 * 1000,
    now: options.options.now,
    reportInternalError: options.options.reportApiV1InternalError,
    userContext: options.userContext ?? undefined,
  });
  return {
    router,
    mounted: options.apiV1MountState.mounted,
    markMounted: options.apiV1MountState.markMounted,
  };
}

function originFromPublicBaseUrl(publicBaseUrl: string | null): string {
  if (!publicBaseUrl) {
    throw new Error('Web console /api/v1 mount requires publicBaseUrl or consoleOrigin');
  }
  return new URL(publicBaseUrl).origin;
}

async function resolveProductionReadinessForActivation(
  activationProfile: WebConsoleActivationProfile,
  securityInvalidationReadiness: IConsoleSecurityInvalidationReadiness,
  portfolioSyncWorker: IConsolePortfolioSyncWorker | null,
  options: WebConsoleRegistrarOptions,
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
): Promise<WebConsoleProductionReadinessOptions | undefined> {
  if (activationProfile !== 'shared-hosted') return options.productionReadiness;
  const databaseReadiness = await resolveProductionDatabaseReadiness(options, container, database).getReadiness();
  return {
    ...options.productionReadiness,
    databaseVerificationReady: options.productionReadiness?.databaseVerificationReady ?? databaseReadiness.ready,
    databaseVerificationDetail: options.productionReadiness?.databaseVerificationDetail ?? databaseReadiness.detail,
    securityInvalidationProcessorReady: (await securityInvalidationReadiness.getReadiness()).ready,
    portfolioSyncWorkerReady: options.productionReadiness?.portfolioSyncWorkerReady ?? portfolioSyncWorker?.isRunning() === true,
    accountAllowlistAuthorityCutoverComplete: options.productionReadiness?.accountAllowlistAuthorityCutoverComplete ??
      resolveAccountAllowlistAuthorityCutoverComplete(container),
  };
}

function resolveAccountAllowlistAuthorityCutoverComplete(container: DiContainerFacade): boolean {
  return container.hasRegistration('WebConsoleAccountAllowlistAuthorityCutoverComplete') &&
    container.resolve<boolean>('WebConsoleAccountAllowlistAuthorityCutoverComplete') === true;
}

function resolveProductionDatabaseReadiness(
  options: WebConsoleRegistrarOptions,
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
): IProductionDatabaseReadiness {
  if (options.productionDatabaseReadiness) return options.productionDatabaseReadiness;
  if (options.productionDatabaseVerification) {
    // Run the verifier over the APP connection ('DatabaseInstance'), not the
    // console's system/admin handle. expectedCurrentUser asserts the runtime
    // queries as the least-privilege NOBYPASSRLS role; checking it on the admin
    // connection would always observe the superuser and be meaningless.
    const verifierDb = container.hasRegistration('DatabaseInstance')
      ? container.resolve<DatabaseInstance>('DatabaseInstance')
      : database;
    if (verifierDb) {
      return createPostgresProductionDatabaseReadiness({
        db: verifierDb,
        ...options.productionDatabaseVerification,
      });
    }
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.productionDatabaseReadiness)) {
    return container.resolve<IProductionDatabaseReadiness>(WEB_CONSOLE_SERVICE_NAMES.productionDatabaseReadiness);
  }
  return productionDatabaseNotVerified();
}

interface ConsoleStoreSet {
  readonly sessionStore: IConsoleSessionStore;
  readonly loginTransactionStore: ILoginTransactionStore;
  readonly idempotencyStore: IIdempotencyStore;
  readonly factorStore: IConsoleFactorStore;
  readonly accountAdminStore: IConsoleAccountAdminStore;
  readonly accountAllowlistStore: IConsoleAccountAllowlistStore;
  readonly integrationStore: IUserIntegrationStore;
  readonly integrationDescriptorStore: IIntegrationDescriptorStore;
  readonly integrationOpenApiSpecStore: IIntegrationOpenApiSpecStore;
  readonly portfolioStore: IPortfolioElementStore;
  readonly portfolioSyncJobStore: IPortfolioSyncJobStore;
  readonly securityInvalidationStore: IConsoleSecurityInvalidationStore;
  readonly runtimeSessionControlStore: IRuntimeSessionControlStore;
  readonly identityResolver: IConsoleIdentityResolver;
}

type ConsoleSecurityInvalidationSnapshot = Awaited<ReturnType<IConsoleSecurityInvalidationReadiness['getReadiness']>>;

interface ConsoleHealthProbes {
  // Real liveness: actually reaches the database, so a wired-but-unreachable
  // backend reports degraded instead of a misleading green.
  readonly databaseAvailable: () => Promise<boolean>;
  // Presence probes. authServer is backed by the same Postgres in hosted mode, so
  // databaseAvailable already covers its reachability; runtime control + api mount
  // are in-process wiring where presence is liveness (no network hop to fail).
  readonly authServerAvailable: () => boolean;
  readonly runtimeControlAvailable: () => boolean;
  readonly apiV1Mounted: () => boolean;
  readonly securityInvalidationReadiness: () => Promise<ConsoleSecurityInvalidationSnapshot>;
  // Read-only comparison of this release's migrations with the applied ledger.
  // Null without a database: there is no ledger to compare.
  readonly databaseMigrations: (() => Promise<MigrationLedgerResult>) | null;
  // Read-only comparison of the earlier sign-in allowlist with the one sign-in
  // consults. Null unless the console's allowlist is the authority: otherwise
  // there is only one list.
  readonly allowlistParity: (() => Promise<AllowlistParityResult>) | null;
  // Read-only run of the audit and telemetry page queries, with the admin audit chain check.
  readonly auditTelemetry: () => Promise<AuditTelemetryResult>;
  // What the last canary run on this server found. Reading it never starts a
  // run. Null without a database: there are no per-session stores to exercise.
  readonly approvalExecutionProjection: (() => CanaryStatus) | null;
}

/** How long one reading of the setup status is reused. */
const SETUP_STATUS_TTL_MS = 10_000;

// Single source for the dependency probes shared by both the public readiness surface
// and the admin operations health surface, so a new or changed probe is defined once.
function createConsoleHealthProbes(options: {
  readonly database: DatabaseInstance | undefined;
  readonly stores: ConsoleStoreSet;
  readonly authStorage: IAuthStorageLayer | null;
  readonly securityInvalidationReadiness: IConsoleSecurityInvalidationReadiness;
  readonly routesMounted: () => boolean;
  readonly migrationLedgerMonitor: MigrationLedgerMonitor | null;
  readonly canaryMonitor: CanaryMonitor | null;
  readonly signInAllowlistAuthority: SignInAllowlistAuthority | null;
  readonly auditTelemetrySources: AuditTelemetrySources;
}): ConsoleHealthProbes {
  const canary = options.canaryMonitor;
  const monitor = options.migrationLedgerMonitor;
  const { authStorage, signInAllowlistAuthority: authority } = options;
  return {
    databaseAvailable: () => probeDatabaseLiveness(options.database),
    authServerAvailable: () => Boolean(options.authStorage),
    runtimeControlAvailable: () => Boolean(options.stores.runtimeSessionControlStore),
    apiV1Mounted: () => options.routesMounted(),
    securityInvalidationReadiness: () => options.securityInvalidationReadiness.getReadiness(),
    databaseMigrations: monitor ? () => monitor.current() : null,
    allowlistParity: authStorage && authority
      ? () => probeAllowlistParity({
        listEarlier: () => authStorage.allowlistList(),
        listAuthority: () => authority.listEntries(),
      })
      : null,
    auditTelemetry: cacheProbe(() => probeAuditTelemetry(options.auditTelemetrySources), AUDIT_TELEMETRY_PROBE_TTL_MS),
    approvalExecutionProjection: canary ? () => canary.status() : null,
  };
}

/** The allowlist sign-in consults, when it is not the earlier one. Registered by the auth registrar. */
function resolveSignInAllowlistAuthority(container: DiContainerFacade): SignInAllowlistAuthority | null {
  return container.hasRegistration('SignInAllowlistAuthority')
    ? container.resolve<SignInAllowlistAuthority>('SignInAllowlistAuthority')
    : null;
}

/**
 * The approvals and executions canary, over the stores the console itself
 * reads. Built only with a database. Building it runs nothing except one
 * sweep for records an earlier server left behind; a run happens when an admin
 * asks, or on the schedule if one is configured.
 */
function createCanaryMonitor(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
  database: DatabaseInstance | undefined,
  stores: Pick<DatabaseCanaryMonitorOptions, 'runtimeStore' | 'approvalStore' | 'executionReader' | 'gatekeeperReader'>,
): CanaryMonitor | null {
  const intervalMs = options.canaryIntervalMs ?? 0;
  // An approval request cannot be made without the audit key, and a database deployment always has one.
  if (!database || !container.hasRegistration('AuditHmacResolver')) {
    if (intervalMs > 0) {
      logger.warn('[WebConsoleCanary] A schedule for the canary synthetic check is configured, but there is no database for it to check. It will not run.');
    }
    return null;
  }
  const monitor = createDatabaseCanaryMonitor({
    ...stores,
    database,
    auditHmacResolver: container.resolve<DatabaseCanaryMonitorOptions['auditHmacResolver']>('AuditHmacResolver'),
    replicaId: resolveTelemetryReplicaId(container),
    log: {
      info: message => logger.info(message),
      warn: message => logger.warn(message),
    },
    now: options.now,
  });
  void monitor.sweepLeftovers();
  if (intervalMs > 0) {
    if (!container.hasRegistration('LifecycleService')) {
      throw new Error('Web console canary schedule registration requires LifecycleService');
    }
    monitor.register(container.resolve('LifecycleService'), intervalMs);
  }
  return monitor;
}

/** An injected monitor wins; otherwise one is built over the console database, if there is one. */
function resolveMigrationLedgerMonitor(
  options: WebConsoleRegistrarOptions,
  database: DatabaseInstance | undefined,
): MigrationLedgerMonitor | null {
  if (options.migrationLedgerMonitor) return options.migrationLedgerMonitor;
  return database ? createMigrationLedgerMonitor(database) : null;
}

function serveSafetyCheck(monitor: MigrationLedgerMonitor | null): (() => Promise<boolean>) | null {
  return monitor ? () => monitor.isSafeToServe() : null;
}

/**
 * Builds the monitor and runs it once straight away, without waiting on it,
 * so the outcome is in the start-up log even if nothing polls readiness. An
 * unverifiable ledger fails nothing, and that log line is how it gets noticed.
 */
function createMigrationLedgerMonitor(database: DatabaseInstance): MigrationLedgerMonitor {
  const monitor = createReleaseMigrationLedgerMonitor({
    database,
    loadRelease: loadReleaseMigrations,
    log: {
      info: message => logger.info(message),
      warn: message => logger.warn(message),
      error: message => logger.error(message),
    },
  });
  void monitor.current();
  return monitor;
}

/** True only if a trivial `SELECT 1` round-trips — not merely that a DB handle is wired. */
async function probeDatabaseLiveness(database: DatabaseInstance | undefined): Promise<boolean> {
  if (!database) return false;
  try {
    await database.execute(sql`SELECT 1`);
    return true;
  } catch {
    return false;
  }
}

function createHealthReadinessInputs(
  probes: ConsoleHealthProbes,
  stores: ConsoleStoreSet,
): HealthReadinessChecks {
  return {
    sessionStorageAvailable: () => Boolean(stores.sessionStore),
    identityResolutionAvailable: () => Boolean(stores.identityResolver),
    securityInvalidationReady: async () => (await probes.securityInvalidationReadiness()).ready,
    runtimeControlAvailable: probes.runtimeControlAvailable,
    databaseAvailable: probes.databaseAvailable,
    authServerAvailable: probes.authServerAvailable,
    apiV1Mounted: probes.apiV1Mounted,
  };
}

function createOperationHealthChecks(
  probes: ConsoleHealthProbes,
  container: DiContainerFacade,
): OperationsHealthChecks {
  return {
    database: probes.databaseAvailable,
    authServer: probes.authServerAvailable,
    gatekeeper: () => container.hasRegistration('gatekeeper'),
    runtimeControl: probes.runtimeControlAvailable,
    securityInvalidation: async () => operationHealthFromInvalidationReadiness(
      await probes.securityInvalidationReadiness(),
    ),
    ...(probes.databaseMigrations
      ? { databaseMigrations: async () => operationHealthFromMigrationLedger(await probes.databaseMigrations!()) }
      : {}),
    ...(probes.allowlistParity
      ? { allowlistParity: async () => operationHealthFromAllowlistParity(await probes.allowlistParity!()) }
      : {}),
    auditTelemetry: async () => operationHealthFromAuditTelemetry(await probes.auditTelemetry()),
    ...(probes.approvalExecutionProjection
      ? { approvalExecutionProjection: () => operationHealthFromCanary(probes.approvalExecutionProjection!()) }
      : {}),
    apiMount: () => probes.apiV1Mounted()
      ? {
        component: 'api_mount',
        status: 'ok',
        checked_at: new Date().toISOString(),
        failure_codes: [],
      }
      : {
        component: 'api_mount',
        status: 'not_ready',
        checked_at: new Date(0).toISOString(),
        failure_codes: ['api_v1_not_mounted'],
      },
  };
}

/**
 * A database behind this release is not ready. A ledger that cannot be read,
 * or that does not match this release entry for entry, is reported as degraded:
 * the schema is unverified, and the replica keeps serving.
 */
function operationHealthFromMigrationLedger(result: MigrationLedgerResult) {
  let status: 'ok' | 'not_ready' | 'degraded' = 'degraded';
  if (result.state === 'passed') status = 'ok';
  else if (isDatabaseBehindRelease(result)) status = 'not_ready';
  return {
    component: 'database_migrations' as const,
    status,
    checked_at: new Date().toISOString(),
    failure_codes: result.state === 'passed' ? [] : [result.code],
  };
}

/** A gap between the allowlists affects some sign-ins, not whether this replica can serve. */
function operationHealthFromAllowlistParity(result: AllowlistParityResult) {
  return {
    component: 'allowlist_parity' as const,
    status: ({ passed: 'ok', failed: 'degraded', pending: 'degraded' } as const)[result.state],
    checked_at: new Date().toISOString(),
    failure_codes: result.state === 'passed' ? [] : [result.code],
  };
}

/** An audit or telemetry page that cannot display is a console fault, not a reason to drain the replica. */
function operationHealthFromAuditTelemetry(result: AuditTelemetryResult) {
  return {
    component: 'audit_telemetry' as const,
    status: ({ passed: 'ok', failed: 'degraded', pending: 'degraded' } as const)[result.state],
    checked_at: new Date().toISOString(),
    failure_codes: result.state === 'passed' ? [] : [result.code],
  };
}

/**
 * The canary only runs when asked, so having no current result is not a fault
 * and does not lower the overall status. A run that found a fault, or that
 * could not finish, does.
 */
function operationHealthFromCanary(status: CanaryStatus) {
  let health: 'ok' | 'not_run' | 'degraded' = 'degraded';
  if (status.state === 'passed') health = 'ok';
  else if (hasNoCurrentCanaryResult(status)) health = 'not_run';
  return {
    component: 'approval_execution_projection' as const,
    status: health,
    checked_at: new Date().toISOString(),
    failure_codes: health === 'degraded' ? [status.code] : [],
  };
}

function operationHealthFromInvalidationReadiness(snapshot: ConsoleSecurityInvalidationSnapshot) {
  return {
    component: 'security_invalidation' as const,
    status: snapshot.status,
    checked_at: snapshot.checkedAt.toISOString(),
    failure_codes: snapshot.failureCodes,
  };
}

// Console stores support exactly two backend families: Postgres-backed (durable,
// per-user, RLS-enforced) when a database is configured, and in-memory otherwise.
// In-memory is development/loopback only — it loses all session, approval, and audit
// state on restart — so there is deliberately no file-backed durable family (a file
// store for security-relevant state would lack RLS, transactional CAS, and tamper
// evidence). Shared-hosted production activation fails loud on a memory backend (see
// WebConsoleProductionActivation's database_required check), so a no-DB production
// deployment is refused rather than left silently volatile.
async function createConsoleStores(database: DatabaseInstance | undefined, memoryDeletionBoundary?: DatabaseMemoryAccountDeletionBoundary): Promise<ConsoleStoreSet> {
  if (database) {
    const [
      { PostgresConsoleSessionStore },
      { PostgresLoginTransactionStore },
      { PostgresIdempotencyStore },
      { PostgresConsoleFactorStore },
      { PostgresConsoleAccountAdminStore },
      { PostgresConsoleAccountAllowlistStore },
      { PostgresUserIntegrationStore },
      { PostgresIntegrationDescriptorStore },
      { PostgresIntegrationOpenApiSpecStore },
      { PostgresPortfolioSyncJobStore },
      { PostgresConsoleSecurityInvalidationStore },
      { PostgresRuntimeSessionControlStore },
      { PostgresConsoleIdentityResolver },
    ] = await Promise.all([
      import('./stores/PostgresConsoleSessionStore.js'),
      import('./stores/PostgresLoginTransactionStore.js'),
      import('./stores/PostgresIdempotencyStore.js'),
      import('./stores/PostgresConsoleFactorStore.js'),
      import('./stores/PostgresConsoleAccountAdminStore.js'),
      import('./stores/PostgresConsoleAccountAllowlistStore.js'),
      import('./stores/PostgresUserIntegrationStore.js'),
      import('./stores/PostgresIntegrationDescriptorStore.js'),
      import('./stores/PostgresIntegrationOpenApiSpecStore.js'),
      import('./stores/PostgresPortfolioSyncJobStore.js'),
      import('./services/invalidation/PostgresConsoleSecurityInvalidationStore.js'),
      import('./services/runtime/PostgresRuntimeSessionControlStore.js'),
      import('./identity/PostgresConsoleIdentityResolver.js'),
    ]);
    return {
      sessionStore: markProductionAdapter(new PostgresConsoleSessionStore(database), 'PostgresConsoleSessionStore'),
      loginTransactionStore: markProductionAdapter(new PostgresLoginTransactionStore(database), 'PostgresLoginTransactionStore'),
      idempotencyStore: markProductionAdapter(new PostgresIdempotencyStore(database), 'PostgresIdempotencyStore'),
      factorStore: markProductionAdapter(new PostgresConsoleFactorStore(database), 'PostgresConsoleFactorStore'),
      accountAdminStore: markProductionAdapter(new PostgresConsoleAccountAdminStore(database, memoryDeletionBoundary), 'PostgresConsoleAccountAdminStore'),
      accountAllowlistStore: markProductionAdapter(
        new PostgresConsoleAccountAllowlistStore(database),
        'PostgresConsoleAccountAllowlistStore',
      ),
      integrationStore: markProductionAdapter(new PostgresUserIntegrationStore(database), 'PostgresUserIntegrationStore'),
      integrationDescriptorStore: markProductionAdapter(
        new PostgresIntegrationDescriptorStore(database),
        'PostgresIntegrationDescriptorStore',
      ),
      integrationOpenApiSpecStore: markProductionAdapter(
        new PostgresIntegrationOpenApiSpecStore(database),
        'PostgresIntegrationOpenApiSpecStore',
      ),
      portfolioStore: new InMemoryPortfolioElementStore(),
      portfolioSyncJobStore: markProductionAdapter(
        new PostgresPortfolioSyncJobStore(database),
        'PostgresPortfolioSyncJobStore',
      ),
      securityInvalidationStore: markProductionAdapter(
        new PostgresConsoleSecurityInvalidationStore(database),
        'PostgresConsoleSecurityInvalidationStore',
      ),
      runtimeSessionControlStore: markProductionAdapter(
        new PostgresRuntimeSessionControlStore(database),
        'PostgresRuntimeSessionControlStore',
      ),
      identityResolver: markProductionAdapter(new PostgresConsoleIdentityResolver(database), 'PostgresConsoleIdentityResolver'),
    };
  }
  const { InMemoryConsoleFactorStore } = await import('./stores/InMemoryConsoleFactorStore.js');
  const loginTransactionStore = new InMemoryLoginTransactionStore();
  const integrationMutationCoordinator = new InMemoryIntegrationMutationCoordinator();
  let integrationStore!: InMemoryUserIntegrationStore;
  const integrationDescriptorStore = new InMemoryIntegrationDescriptorStore([], {
    mutationCoordinator: integrationMutationCoordinator,
    hasBlockingCredentialMaterialByDescriptor: descriptorId =>
      integrationStore.hasBlockingCredentialMaterialByDescriptor(descriptorId),
    invalidateCallbacksByDescriptor: async descriptorId => {
      await loginTransactionStore.deleteByIntegrationDescriptor(descriptorId);
    },
    invalidateDescriptorBindings: async (descriptorId, revokedAt) => {
      await integrationStore.retireCredentialFreeBindingsByDescriptor(descriptorId, revokedAt);
    },
  });
  integrationStore = new InMemoryUserIntegrationStore(
    [],
    descriptorId => integrationDescriptorStore.routingFingerprint(descriptorId),
    {
      mutationCoordinator: integrationMutationCoordinator,
      loginTransactionStore,
    },
  );
  return {
    sessionStore: new InMemoryConsoleSessionStore(),
    loginTransactionStore,
    idempotencyStore: new InMemoryIdempotencyStore(),
    factorStore: new InMemoryConsoleFactorStore(),
    accountAdminStore: new InMemoryConsoleAccountAdminStore(),
    accountAllowlistStore: new InMemoryConsoleAccountAllowlistStore(),
    integrationStore,
    integrationDescriptorStore,
    integrationOpenApiSpecStore: new InMemoryIntegrationOpenApiSpecStore(),
    portfolioStore: new InMemoryPortfolioElementStore(),
    portfolioSyncJobStore: new InMemoryPortfolioSyncJobStore(),
    securityInvalidationStore: new InMemoryConsoleSecurityInvalidationStore(),
    runtimeSessionControlStore: new InMemoryRuntimeSessionControlStore(),
    identityResolver: new InMemoryConsoleIdentityResolver(),
  };
}

function resolveConsoleDatabase(container: DiContainerFacade): DatabaseInstance | undefined {
  if (container.hasRegistration('SystemDatabaseInstance')) {
    return container.resolve<DatabaseInstance>('SystemDatabaseInstance');
  }
  if (container.hasRegistration('DatabaseInstance')) {
    return container.resolve<DatabaseInstance>('DatabaseInstance');
  }
  return undefined;
}

function resolveAdminAuditWriter(
  database: DatabaseInstance | undefined,
  container: DiContainerFacade,
): IAdminAuditWriter {
  if (!database) return new InMemoryAdminAuditWriter();
  if (!container.hasRegistration('AuditHmacResolver')) {
    throw new Error('Web console PostgreSQL admin audit requires AuditHmacResolver');
  }
  return markProductionAdapter(
    new PostgresAdminAuditWriter(database, container.resolve<AdminAuditHmacKeyResolver>('AuditHmacResolver')),
    'PostgresAdminAuditWriter',
  );
}

function resolveAdminAuditQuery(
  database: DatabaseInstance | undefined,
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): IAdminAuditQuery {
  if (options.adminAuditQuery !== undefined) return options.adminAuditQuery ?? new InMemoryAdminAuditQuery();
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.adminAuditQuery)) {
    return container.resolve<IAdminAuditQuery>(WEB_CONSOLE_SERVICE_NAMES.adminAuditQuery);
  }
  if (database) {
    if (!container.hasRegistration('AuditHmacResolver')) {
      throw new Error('Web console PostgreSQL admin audit query requires AuditHmacResolver');
    }
    return markProductionAdapter(
      new PostgresAdminAuditQuery(database, container.resolve<AdminAuditHmacKeyResolver>('AuditHmacResolver')),
      'PostgresAdminAuditQuery',
    );
  }
  return new InMemoryAdminAuditQuery();
}

function resolveApprovalAuditQuery(
  database: DatabaseInstance | undefined,
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): IApprovalAuditQuery {
  if (options.approvalAuditQuery !== undefined) {
    return options.approvalAuditQuery ?? new InMemoryApprovalAuditQuery();
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.approvalAuditQuery)) {
    return container.resolve<IApprovalAuditQuery>(WEB_CONSOLE_SERVICE_NAMES.approvalAuditQuery);
  }
  if (database) return markProductionAdapter(new PostgresApprovalAuditQuery(database), 'PostgresApprovalAuditQuery');
  return new InMemoryApprovalAuditQuery();
}

function resolveAuthenticationAuditQuery(
  database: DatabaseInstance | undefined,
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): IAuthenticationAuditQuery {
  if (options.authenticationAuditQuery !== undefined) {
    return options.authenticationAuditQuery ?? new InMemoryAuthenticationAuditQuery();
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.authenticationAuditQuery)) {
    return container.resolve<IAuthenticationAuditQuery>(WEB_CONSOLE_SERVICE_NAMES.authenticationAuditQuery);
  }
  if (database) return markProductionAdapter(new PostgresAuthenticationAuditQuery(database), 'PostgresAuthenticationAuditQuery');
  return new InMemoryAuthenticationAuditQuery();
}

function resolveAccountAdminMutationTransactionRunner(options: {
  readonly database: DatabaseInstance | undefined;
  readonly container: DiContainerFacade;
  readonly accountAdminStore: IConsoleAccountAdminStore;
  readonly accountAllowlistStore: IConsoleAccountAllowlistStore;
  readonly securityInvalidationStore: IConsoleSecurityInvalidationStore;
  readonly adminAuditWriter: IAdminAuditWriter;
  readonly memoryDeletionBoundary?: DatabaseMemoryAccountDeletionBoundary;
}): IAccountAdminMutationTransactionRunner {
  if (options.database) {
    if (!options.container.hasRegistration('AuditHmacResolver')) {
      throw new Error('Web console PostgreSQL account-admin mutation transactions require AuditHmacResolver');
    }
    return markProductionAdapter(new PostgresAccountAdminMutationTransactionRunner({
      db: options.database,
      hmacKeyResolver: options.container.resolve<AdminAuditHmacKeyResolver>('AuditHmacResolver'),
      memoryDeletionBoundary: options.memoryDeletionBoundary,
    }), 'PostgresAccountAdminMutationTransactionRunner');
  }
  return new InMemoryAccountAdminMutationTransactionRunner({
    accountAdminStore: options.accountAdminStore,
    accountAllowlistStore: options.accountAllowlistStore,
    securityInvalidationStore: options.securityInvalidationStore,
    adminAuditWriter: options.adminAuditWriter,
  });
}

function resolveOpaqueValueHmacKey(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): Buffer {
  if (options.opaqueValueHmacKey) return Buffer.from(options.opaqueValueHmacKey);
  if (container.hasRegistration('WebConsoleOpaqueValueHmacKey')) {
    return Buffer.from(container.resolve<Buffer>('WebConsoleOpaqueValueHmacKey'));
  }
  throw new Error('Web console composition requires a WebConsoleOpaqueValueHmacKey registration or opaqueValueHmacKey option');
}

function resolveSecretEncryption(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): ISecretEncryptionService | null {
  const key = options.secretEncryptionKey ??
    (container.hasRegistration('WebConsoleSecretEncryptionKey')
      ? container.resolve<AeadSecretKey>('WebConsoleSecretEncryptionKey')
      : null);
  if (!key) return null;
  return markProductionAdapter(
    new AeadSecretEncryptionService(key, options.retainedSecretEncryptionKeys ?? []),
    'AeadSecretEncryptionService',
  );
}

function resolveProtectedCorrelationRateLimiter(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): ConsoleProtectedCorrelationRateLimiter | null {
  const key = options.protectedCorrelationSelectorHmacKey ??
    (container.hasRegistration('WebConsoleProtectedCorrelationSelectorHmacKey')
      ? container.resolve<Buffer>('WebConsoleProtectedCorrelationSelectorHmacKey')
      : null);
  if (!key) return null;
  if (!container.hasRegistration('RateLimitStore')) {
    throw new Error('Web console protected correlation rate limiting requires RateLimitStore');
  }
  return markProductionAdapter(new ConsoleProtectedCorrelationRateLimiter({
    store: container.resolve<IRateLimitStore>('RateLimitStore'),
    selectorHmacKey: Buffer.from(key),
    now: options.now,
  }), 'ConsoleProtectedCorrelationRateLimiter');
}

/**
 * Collection-fetch limiter for the catalog routes. Reuses the protected
 * correlation selector HMAC key (the limiter derives its own selectors under a
 * distinct prefix) so enabling the collection surface needs no extra key
 * material; the shared RateLimitStore keeps the budget replica-wide.
 */
/** Deterministic per-deployment selector key: identical on every replica sharing the console HMAC key. */
export function derivePortfolioExportRateLimitKey(consoleHmacKey: Buffer): Buffer {
  return createHmac('sha256', consoleHmacKey).update(PORTFOLIO_EXPORT_RATE_LIMIT_KEY_LABEL).digest();
}

const PORTFOLIO_EXPORT_RATE_LIMIT_KEY_LABEL = 'dollhouse:console:portfolio-export-rate-limit:v1';

/**
 * The portfolio export route is always registered, so its per-user limiter is always built.
 * Uses the shared `RateLimitStore` when one is registered (multi-replica safe with the postgres
 * backend); otherwise falls back to a process-local store so the route is never left unlimited.
 * The selector key is derived deterministically from the configured console HMAC key (never random),
 * so every replica computes the same per-user bucket instead of multiplying the budget by replica count.
 */
function resolvePortfolioExportRateLimiter(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
  consoleHmacKey: Buffer,
): ConsolePortfolioExportRateLimiter {
  const store = container.hasRegistration('RateLimitStore')
    ? container.resolve<IRateLimitStore>('RateLimitStore')
    : new InMemoryRateLimitStore();
  return markProductionAdapter(new ConsolePortfolioExportRateLimiter({
    store,
    selectorHmacKey: derivePortfolioExportRateLimitKey(consoleHmacKey),
    now: options.now,
  }), 'ConsolePortfolioExportRateLimiter');
}

function resolveCollectionFetchRateLimiter(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): ConsoleCollectionFetchRateLimiter | null {
  const key = options.protectedCorrelationSelectorHmacKey ??
    (container.hasRegistration('WebConsoleProtectedCorrelationSelectorHmacKey')
      ? container.resolve<Buffer>('WebConsoleProtectedCorrelationSelectorHmacKey')
      : null);
  if (!key) return null;
  if (!container.hasRegistration('RateLimitStore')) {
    throw new Error('Web console collection routes require RateLimitStore');
  }
  return markProductionAdapter(new ConsoleCollectionFetchRateLimiter({
    store: container.resolve<IRateLimitStore>('RateLimitStore'),
    selectorHmacKey: Buffer.from(key),
    now: options.now,
  }), 'ConsoleCollectionFetchRateLimiter');
}

/**
 * The collection engine services live in the main DI container (registered by
 * CollectionServiceRegistrar during server bootstrap). Resolve with a clear
 * failure when a partial container enables the collection routes without them.
 */
function resolveCollectionEngineService<T>(container: DiContainerFacade, name: string): T {
  if (!container.hasRegistration(name)) {
    throw new Error(`Web console collection routes require the "${name}" collection engine service`);
  }
  return container.resolve<T>(name);
}

function resolveRateLimitStore(container: DiContainerFacade): IRateLimitStore | null {
  if (!container.hasRegistration('RateLimitStore')) return null;
  return markResolvedProductionAdapter(
    container.resolve<IRateLimitStore>('RateLimitStore'),
    'RateLimitStore',
  );
}

const ACTIVATION_MANAGER_NAMES = {
  personas: 'PersonaManager', skills: 'SkillManager', agents: 'AgentManager',
  memories: 'MemoryManager', ensembles: 'EnsembleManager',
} as const;

function resolveSessionActivationStateAdapter(
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
  options: WebConsoleRegistrarOptions,
): ISessionActivationStateAdapter {
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.sessionActivationStateAdapter)) {
    return container.resolve<ISessionActivationStateAdapter>(
      WEB_CONSOLE_SERVICE_NAMES.sessionActivationStateAdapter,
    );
  }
  if (database) {
    return markProductionAdapter(
      new PostgresSessionActivationStateAdapter(database, options.now),
      'PostgresSessionActivationStateAdapter',
    );
  }
  if (container.hasRegistration('SessionActivationRegistry')) {
    return new RegistrySessionActivationStateAdapter(
      container.resolve<SessionActivationRegistry>('SessionActivationRegistry'),
      type => {
        const managerName = ACTIVATION_MANAGER_NAMES[type];
        return container.hasRegistration(managerName)
          ? container.resolve<BaseElementManager<IElement>>(managerName) : undefined;
      },
    );
  }
  return new InMemorySessionActivationStateAdapter();
}

function resolveSessionActivationEventSink(
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
): ISessionActivationEventSink {
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.sessionActivationEventSink)) {
    return container.resolve<ISessionActivationEventSink>(
      WEB_CONSOLE_SERVICE_NAMES.sessionActivationEventSink,
    );
  }
  if (database) return markProductionAdapter(new PostgresSessionActivationEventSink(database), 'PostgresSessionActivationEventSink');
  return new InMemorySessionActivationEventSink();
}

function resolveSessionApprovalStore(
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
  options: WebConsoleRegistrarOptions,
): SessionApprovalStore {
  if (options.approvalStore !== undefined) return options.approvalStore ?? new InMemorySessionApprovalStore();
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.sessionApprovalStore)) {
    return container.resolve<SessionApprovalStore>(WEB_CONSOLE_SERVICE_NAMES.sessionApprovalStore);
  }
  if (database) {
    return markProductionAdapter(new ConfirmationSessionApprovalStore(({ userId, sessionId }) => {
      const auditResolver = container.hasRegistration('AuditHmacResolver')
        ? container.resolve<AdminAuditHmacKeyResolver>('AuditHmacResolver')
        : undefined;
      return new DatabaseConfirmationStore(database, userId, sessionId, auditResolver);
    }), 'ConfirmationSessionApprovalStore');
  }
  if (container.hasRegistration('gatekeeper')) {
    return new GatekeeperSessionApprovalStore(container.resolve<Gatekeeper>('gatekeeper'));
  }
  return new InMemorySessionApprovalStore();
}

function resolveSessionApprovalEventSink(
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
  options: WebConsoleRegistrarOptions,
): ISessionApprovalEventSink {
  if (options.approvalEventSink !== undefined) {
    return options.approvalEventSink ?? new InMemorySessionApprovalEventSink();
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.sessionApprovalEventSink)) {
    return container.resolve<ISessionApprovalEventSink>(WEB_CONSOLE_SERVICE_NAMES.sessionApprovalEventSink);
  }
  if (database) return markProductionAdapter(new PostgresSessionApprovalEventSink(database), 'PostgresSessionApprovalEventSink');
  return new InMemorySessionApprovalEventSink();
}

function resolvePortfolioActivityEventSink(
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
  options: WebConsoleRegistrarOptions,
): IPortfolioActivityEventSink {
  if (options.portfolioActivityEventSink !== undefined) {
    return options.portfolioActivityEventSink ?? new InMemoryPortfolioActivityEventSink();
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.portfolioActivityEventSink)) {
    return container.resolve<IPortfolioActivityEventSink>(WEB_CONSOLE_SERVICE_NAMES.portfolioActivityEventSink);
  }
  if (database) {
    return markProductionAdapter(new PostgresPortfolioActivityEventSink(database), 'PostgresPortfolioActivityEventSink');
  }
  return new InMemoryPortfolioActivityEventSink();
}

function resolveSessionExecutionReader(
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
  options: WebConsoleRegistrarOptions,
): SessionExecutionReader {
  if (options.executionReader !== undefined) {
    return options.executionReader ?? new InMemorySessionExecutionReader();
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.sessionExecutionReader)) {
    return container.resolve<SessionExecutionReader>(WEB_CONSOLE_SERVICE_NAMES.sessionExecutionReader);
  }
  if (database) return markProductionAdapter(new PostgresSessionExecutionReader(database), 'PostgresSessionExecutionReader');
  return new InMemorySessionExecutionReader();
}

function resolveSessionGatekeeperReader(
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
  options: WebConsoleRegistrarOptions,
): SessionGatekeeperReader {
  if (options.gatekeeperReader !== undefined) {
    return options.gatekeeperReader ?? new EmptySessionGatekeeperReader();
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.sessionGatekeeperReader)) {
    return container.resolve<SessionGatekeeperReader>(WEB_CONSOLE_SERVICE_NAMES.sessionGatekeeperReader);
  }
  if (database) return markProductionAdapter(new PostgresSessionGatekeeperReader(database), 'PostgresSessionGatekeeperReader');
  if (container.hasRegistration('gatekeeper')) {
    return new GatekeeperSessionStateReader(container.resolve<Gatekeeper>('gatekeeper'));
  }
  return new EmptySessionGatekeeperReader();
}

function resolveTelemetryQuery(
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
  options: WebConsoleRegistrarOptions,
): IConsoleTelemetryQuery {
  if (options.telemetryQuery !== undefined) {
    return options.telemetryQuery ?? new InMemoryConsoleTelemetryQuery();
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.telemetryQuery)) {
    return container.resolve<IConsoleTelemetryQuery>(WEB_CONSOLE_SERVICE_NAMES.telemetryQuery);
  }
  if (database) {
    return markProductionAdapter(new PostgresConsoleTelemetryQuery(database, {
      replicaId: resolveTelemetryReplicaId(container),
      now: options.now,
    }), 'PostgresConsoleTelemetryQuery');
  }
  return new InMemoryConsoleTelemetryQuery();
}

function resolveOwnedActivityQuery(
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
  options: WebConsoleRegistrarOptions,
): IOwnedActivityQuery {
  if (options.ownedActivityQuery !== undefined) {
    return options.ownedActivityQuery ?? new InMemoryOwnedActivityQuery();
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.ownedActivityQuery)) {
    return container.resolve<IOwnedActivityQuery>(WEB_CONSOLE_SERVICE_NAMES.ownedActivityQuery);
  }
  if (database) return markProductionAdapter(new PostgresOwnedActivityQuery(database), 'PostgresOwnedActivityQuery');
  return new InMemoryOwnedActivityQuery();
}

function resolveConsoleLogSource(container: DiContainerFacade): IConsoleLogSource {
  // Resolve the in-memory sink LAZILY (first query) rather than at registration:
  // ObservabilityServiceRegistrar registers 'MemoryLogSink' on the root container,
  // and resolving it eagerly here can race that registration. If it's genuinely
  // absent (e.g. minimal/test composition) serve an empty feed instead of failing.
  let source: IConsoleLogSource | undefined;
  return {
    queryUserLogs(options) {
      if (!source) {
        try {
          source = createMemoryConsoleLogSource(
            container.resolve<Parameters<typeof createMemoryConsoleLogSource>[0]>('MemoryLogSink'),
          );
        } catch {
          return { entries: [], total: 0, has_more: false };
        }
      }
      return source.queryUserLogs(options);
    },
  };
}

function resolveOwnedMetricQuery(
  container: DiContainerFacade,
  database: DatabaseInstance | undefined,
  options: WebConsoleRegistrarOptions,
): IOwnedMetricQuery {
  if (options.ownedMetricQuery !== undefined) {
    return options.ownedMetricQuery ?? new InMemoryOwnedMetricQuery({ now: options.now });
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.ownedMetricQuery)) {
    return container.resolve<IOwnedMetricQuery>(WEB_CONSOLE_SERVICE_NAMES.ownedMetricQuery);
  }
  if (database) return markProductionAdapter(new PostgresOwnedMetricQuery(database, { now: options.now }), 'PostgresOwnedMetricQuery');
  return new InMemoryOwnedMetricQuery({ now: options.now });
}

// The in-process System A metrics sink (MemoryMetricsSink), registered in the
// container by ObservabilityServiceRegistrar only when metrics collection is
// enabled. Absent → the operations module degrades the system-metrics route to
// an empty result.
const SYSTEM_METRICS_SINK_SERVICE_NAME = 'MemoryMetricsSink';

function resolveSystemMetricsSource(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): ISystemMetricsSource | undefined {
  if (options.systemMetricsSource !== undefined) return options.systemMetricsSource ?? undefined;
  if (container.hasRegistration(SYSTEM_METRICS_SINK_SERVICE_NAME)) {
    return container.resolve<ISystemMetricsSource>(SYSTEM_METRICS_SINK_SERVICE_NAME);
  }
  return undefined;
}

function resolveTelemetryReplicaId(container: DiContainerFacade): string {
  if (container.hasRegistration('WebConsoleReplicaId')) {
    return container.resolve<string>('WebConsoleReplicaId');
  }
  return resolveWebConsoleReplicaId();
}

function resolveUserConfigStore(
  database: DatabaseInstance | undefined,
  container: DiContainerFacade,
): IUserConfigStore {
  if (container.hasRegistration('UserConfigStore')) {
    return markResolvedProductionAdapter(
      container.resolve<IUserConfigStore>('UserConfigStore'),
      'UserConfigStore',
    );
  }
  if (database) {
    throw new Error('Web console PostgreSQL self-service settings require UserConfigStore');
  }
  return new InMemoryUserConfigStore();
}

function resolveOperatorConfigStore(
  database: DatabaseInstance | undefined,
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): IOperatorConfigStore {
  if (options.operatorConfigStore !== undefined) return options.operatorConfigStore ?? new InMemoryOperatorConfigStore();
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.operatorConfigStore)) {
    return markResolvedProductionAdapter(
      container.resolve<IOperatorConfigStore>(WEB_CONSOLE_SERVICE_NAMES.operatorConfigStore),
      'OperatorConfigStore',
    );
  }
  if (container.hasRegistration('OperatorConfigStore')) {
    return markResolvedProductionAdapter(
      container.resolve<IOperatorConfigStore>('OperatorConfigStore'),
      'OperatorConfigStore',
    );
  }
  return database
    ? markProductionAdapter(new PostgresOperatorConfigStore({ db: database }), 'PostgresOperatorConfigStore')
    : new InMemoryOperatorConfigStore();
}

function resolveSigningKeyStore(
  database: DatabaseInstance | undefined,
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): ISigningKeyStore {
  if (options.signingKeyStore !== undefined) {
    return options.signingKeyStore
      ? markResolvedProductionAdapter(options.signingKeyStore, 'SigningKeyStore')
      : new InMemorySigningKeyStore();
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.signingKeyStore)) {
    return markResolvedProductionAdapter(
      container.resolve<ISigningKeyStore>(WEB_CONSOLE_SERVICE_NAMES.signingKeyStore),
      'SigningKeyStore',
    );
  }
  if (container.hasRegistration('SigningKeyStore')) {
    return markResolvedProductionAdapter(
      container.resolve<ISigningKeyStore>('SigningKeyStore'),
      'SigningKeyStore',
    );
  }
  if (database) {
    throw new Error('Web console PostgreSQL security-admin signing keys require SigningKeyStore');
  }
  return new InMemorySigningKeyStore();
}

async function resolveAuthPolicyStore(
  database: DatabaseInstance | undefined,
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): Promise<IConsoleAuthPolicyStore> {
  if (options.authPolicyStore !== undefined) return options.authPolicyStore ?? new InMemoryConsoleAuthPolicyStore();
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.authPolicyStore)) {
    return container.resolve<IConsoleAuthPolicyStore>(WEB_CONSOLE_SERVICE_NAMES.authPolicyStore);
  }
  if (database) {
    const { PostgresConsoleAuthPolicyStore } = await import('./stores/PostgresConsoleAuthPolicyStore.js');
    return markProductionAdapter(new PostgresConsoleAuthPolicyStore(database), 'PostgresConsoleAuthPolicyStore');
  }
  return new InMemoryConsoleAuthPolicyStore();
}

async function resolveSecurityInvalidationRuntime(options: {
  readonly activationProfile: WebConsoleActivationProfile;
  readonly container: DiContainerFacade;
  readonly options: WebConsoleRegistrarOptions;
  readonly stores: ConsoleStoreSet;
  readonly storageBackend: 'memory' | 'postgres';
}): Promise<{
  readonly readiness: IConsoleSecurityInvalidationReadiness;
  readonly processor: IConsoleSecurityInvalidationProcessor | null;
}> {
  if (options.options.securityInvalidationReadiness !== undefined) {
    return {
      readiness: options.options.securityInvalidationReadiness ??
        new StaticConsoleSecurityInvalidationReadiness(false, options.options.now),
      processor: null,
    };
  }
  if (options.container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.securityInvalidationReadiness)) {
    return {
      readiness: options.container.resolve<IConsoleSecurityInvalidationReadiness>(
        WEB_CONSOLE_SERVICE_NAMES.securityInvalidationReadiness,
      ),
      processor: null,
    };
  }
  if (options.activationProfile !== 'shared-hosted' || options.storageBackend !== 'postgres') {
    return {
      readiness: new StaticConsoleSecurityInvalidationReadiness(false, options.options.now),
      processor: null,
    };
  }
  const replicaId = resolveSecurityInvalidationReplicaId(options.container, options.options);
  if (!options.container.hasRegistration('LifecycleService')) {
    throw new Error('Hosted/shared security invalidation processor registration requires LifecycleService');
  }
  const processor = new ConsoleSecurityInvalidationProcessor({
    store: options.stores.securityInvalidationStore,
    sessionStore: options.stores.sessionStore,
    replicaId,
    intervalMs: options.options.securityInvalidationProcessorIntervalMs,
    leaseDurationMs: options.options.securityInvalidationProcessorLeaseDurationMs,
    batchSize: options.options.securityInvalidationProcessorBatchSize,
    now: options.options.now,
    reportError: options.options.reportSecurityInvalidationProcessorError,
  });
  processor.register(options.container.resolve('LifecycleService'));
  await processor.runUntilDrained(options.options.securityInvalidationInitialDrainMaxEvents);
  return {
    readiness: new StoreBackedConsoleSecurityInvalidationReadiness({
      store: options.stores.securityInvalidationStore,
      replicaId,
      processorReady: () => processor.isRunning(),
      now: options.options.now,
    }),
    processor,
  };
}

function resolveSecurityInvalidationReplicaId(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): string {
  if (options.securityInvalidationReplicaId) return options.securityInvalidationReplicaId;
  if (container.hasRegistration('WebConsoleSecurityInvalidationReplicaId')) {
    return container.resolve<string>('WebConsoleSecurityInvalidationReplicaId');
  }
  if (container.hasRegistration('WebConsoleReplicaId')) {
    return container.resolve<string>('WebConsoleReplicaId');
  }
  return resolveStableWebConsoleReplicaId();
}

function resolvePortfolioSyncWorker(options: {
  readonly activationProfile: WebConsoleActivationProfile;
  readonly container: DiContainerFacade;
  readonly options: WebConsoleRegistrarOptions;
  readonly stores: ConsoleStoreSet;
  readonly secretEncryption: ISecretEncryptionService | null;
  readonly storageBackend: 'memory' | 'postgres';
}): IConsolePortfolioSyncWorker | null {
  if (options.options.portfolioSyncWorker !== undefined) {
    return options.options.portfolioSyncWorker;
  }
  if (options.container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.portfolioSyncWorker)) {
    return options.container.resolve<IConsolePortfolioSyncWorker>(WEB_CONSOLE_SERVICE_NAMES.portfolioSyncWorker);
  }
  if (options.activationProfile !== 'shared-hosted' || options.storageBackend !== 'postgres') {
    return null;
  }
  if (!options.container.hasRegistration('LifecycleService')) {
    throw new Error('Hosted/shared portfolio sync worker registration requires LifecycleService');
  }
  const executor = options.options.portfolioSyncJobExecutor ??
    resolvePortfolioSyncJobExecutor(
      options.container,
      options.stores,
      options.secretEncryption,
      options.options.portfolioSyncRepositoryName,
    );
  const worker = new ConsolePortfolioSyncWorker({
    store: options.stores.portfolioSyncJobStore,
    workerId: resolvePortfolioSyncWorkerId(options.container, options.options),
    executor,
    intervalMs: options.options.portfolioSyncWorkerIntervalMs,
    leaseDurationMs: options.options.portfolioSyncWorkerLeaseDurationMs,
    batchSize: options.options.portfolioSyncWorkerBatchSize,
    now: options.options.now,
    reportError: options.options.reportPortfolioSyncWorkerError,
  });
  worker.register(options.container.resolve('LifecycleService'));
  return worker;
}

function resolvePortfolioSyncJobExecutor(
  container: DiContainerFacade,
  stores: ConsoleStoreSet,
  secretEncryption: ISecretEncryptionService | null,
  repositoryName?: string,
): IPortfolioSyncJobExecutor | undefined {
  if (!secretEncryption) return undefined;
  return markProductionAdapter(
    new ConsolePortfolioSyncExecutor({
      integrationStore: stores.integrationStore,
      portfolioStore: stores.portfolioStore,
      secretEncryption,
      repositoryName,
      ...resolveConsolePortfolioSyncContext(container),
    }),
    'ConsolePortfolioSyncExecutor',
  );
}

function resolveConsolePortfolioSyncContext(container: DiContainerFacade) {
  const userContext = resolveConsoleUserContext(container);
  if (!userContext) return {};
  return {
    contextTracker: userContext.contextTracker,
    sessionActivationRegistry: userContext.sessionActivationRegistry,
  };
}

function resolvePortfolioSyncWorkerId(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): string {
  if (options.portfolioSyncWorkerId) return options.portfolioSyncWorkerId;
  if (container.hasRegistration('WebConsolePortfolioSyncWorkerId')) {
    return container.resolve<string>('WebConsolePortfolioSyncWorkerId');
  }
  if (container.hasRegistration('WebConsoleReplicaId')) {
    return container.resolve<string>('WebConsoleReplicaId');
  }
  return resolveStableWebConsoleReplicaId();
}

function resolveOAuthGrantRevocationService(options: {
  readonly container: DiContainerFacade;
  readonly options: WebConsoleRegistrarOptions;
  readonly database: DatabaseInstance | undefined;
  readonly authStorage: IAuthStorageLayer | null;
},
): IOAuthGrantRevocationService | null {
  if (options.options.oauthGrantRevocationService !== undefined) return options.options.oauthGrantRevocationService;
  if (options.container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.oauthGrantRevocationService)) {
    return options.container.resolve<IOAuthGrantRevocationService>(WEB_CONSOLE_SERVICE_NAMES.oauthGrantRevocationService);
  }
  if (options.database && options.authStorage) {
    return markProductionAdapter(new ConsoleOAuthGrantRevocationService(
      new PostgresConsoleOAuthSubjectResolver(options.database),
      options.authStorage,
    ), 'ConsoleOAuthGrantRevocationService');
  }
  return null;
}

function resolveConsoleOAuthClient(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): IConsoleOAuthClient | null {
  if (options.consoleOAuthClient !== undefined) return options.consoleOAuthClient;
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.consoleOAuthClient)) {
    return container.resolve<IConsoleOAuthClient>(WEB_CONSOLE_SERVICE_NAMES.consoleOAuthClient);
  }
  if (options.publicBaseUrl) {
    return markProductionAdapter(new EmbeddedAsConsoleOAuthClient({
      publicBaseUrl: options.publicBaseUrl,
    }), 'EmbeddedAsConsoleOAuthClient');
  }
  return null;
}

function resolveAuthStorage(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): IAuthStorageLayer | null {
  if (options.authStorage !== undefined) {
    return options.authStorage
      ? markResolvedProductionAdapter(options.authStorage, 'AuthStorage')
      : null;
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.authStorage)) {
    return markResolvedProductionAdapter(
      container.resolve<IAuthStorageLayer>(WEB_CONSOLE_SERVICE_NAMES.authStorage),
      'AuthStorage',
    );
  }
  // Transitional bridge for the embedded AS bootstrap wiring, which still
  // publishes its storage under the legacy container key.
  if (container.hasRegistration('AuthStorage')) {
    return markResolvedProductionAdapter(
      container.resolve<IAuthStorageLayer>('AuthStorage'),
      'AuthStorage',
    );
  }
  return null;
}

function resolveAccountInviteIssuer(input: {
  readonly container: DiContainerFacade;
  readonly options: WebConsoleRegistrarOptions;
  readonly database: DatabaseInstance | undefined;
  readonly signingKeyStore: ISigningKeyStore;
  readonly publicBaseUrl: string | null;
}): IConsoleAccountInviteIssuer | null {
  const { container, options } = input;
  if (options.accountInviteIssuer !== undefined) return options.accountInviteIssuer;
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.accountInviteIssuer)) {
    return container.resolve<IConsoleAccountInviteIssuer>(WEB_CONSOLE_SERVICE_NAMES.accountInviteIssuer);
  }
  if (input.database && input.publicBaseUrl) {
    return markProductionAdapter(new PostgresConsoleAccountInviteIssuer({
      db: input.database,
      signingKeyStore: input.signingKeyStore,
      publicBaseUrl: input.publicBaseUrl,
    }), 'PostgresConsoleAccountInviteIssuer');
  }
  return null;
}

function resolveGitHubIntegrationProvider(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): IGitHubIntegrationProvider | null {
  if (options.githubIntegrationProvider !== undefined) return options.githubIntegrationProvider;
  const config = resolveGitHubIntegrationProviderConfig(options);
  if (config) {
    return markProductionAdapter(new GitHubAppIntegrationProvider(config), 'GitHubAppIntegrationProvider');
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.githubIntegrationProvider)) {
    return container.resolve<IGitHubIntegrationProvider>(WEB_CONSOLE_SERVICE_NAMES.githubIntegrationProvider);
  }
  return null;
}

function resolveGitHubIntegrationProviderConfig(
  options: WebConsoleRegistrarOptions,
): GitHubAppIntegrationProviderConfig | null {
  if (options.githubIntegrationProviderConfig !== undefined) {
    return options.githubIntegrationProviderConfig;
  }
  if (!env.DOLLHOUSE_INTEGRATION_GITHUB_CLIENT_ID || !env.DOLLHOUSE_INTEGRATION_GITHUB_CLIENT_SECRET) {
    return null;
  }
  return {
    clientId: env.DOLLHOUSE_INTEGRATION_GITHUB_CLIENT_ID,
    clientSecret: env.DOLLHOUSE_INTEGRATION_GITHUB_CLIENT_SECRET,
  };
}

function resolveConfiguredIntegrationProviders(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
): readonly IIntegrationProvider[] {
  if (options.configuredIntegrationProviders !== undefined) {
    return options.configuredIntegrationProviders;
  }
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.configuredIntegrationProviders)) {
    return container.resolve<readonly IIntegrationProvider[]>(
      WEB_CONSOLE_SERVICE_NAMES.configuredIntegrationProviders,
    );
  }
  return [];
}

const MANAGER_BACKED_PORTFOLIO_REQUIRED_SERVICES = [
  'UserIdResolver',
  'PersonaManager',
  'SkillManager',
  'TemplateManager',
  'AgentManager',
  'MemoryManager',
  'EnsembleManager',
] as const;

function missingPortfolioManagerServices(container: DiContainerFacade): string[] {
  return MANAGER_BACKED_PORTFOLIO_REQUIRED_SERVICES.filter(
    serviceName => !container.hasRegistration(serviceName),
  );
}

function resolvePortfolioElementStore(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
  fallback: IPortfolioElementStore,
  database: DatabaseInstance | undefined,
  memoryProvider?: TenantMemoryOperationProvider,
): IPortfolioElementStore {
  const requireConfiguredStore = (store: IPortfolioElementStore): IPortfolioElementStore => {
    if (memoryProvider) {
      if (!(store instanceof ManagerBackedPortfolioElementStore)) throw new Error('Configured console requires an actual tenant-bound portfolio store');
      store.requireMemoryProvider(memoryProvider);
    }
    return store;
  };
  if (options.portfolioStore !== undefined) return requireConfiguredStore(options.portfolioStore ?? fallback);
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.portfolioStore)) {
    return requireConfiguredStore(container.resolve<IPortfolioElementStore>(WEB_CONSOLE_SERVICE_NAMES.portfolioStore));
  }
  if (options.enableManagerBackedPortfolioStore !== false) {
    const store = createManagerBackedPortfolioElementStore(container, memoryProvider);
    if (store) return markProductionAdapter(store, 'ManagerBackedPortfolioElementStore');
  }
  if (database) {
    // Fail closed: with a database configured every persistent store must be
    // durable. Silently degrading the portfolio to the in-memory fallback would
    // lose user data on restart while every sibling store persists.
    const cause = options.enableManagerBackedPortfolioStore === false
      ? 'the manager-backed portfolio store is disabled (enableManagerBackedPortfolioStore=false)'
      : `missing container registrations: ${missingPortfolioManagerServices(container).join(', ')}`;
    throw new Error(
      `Database-backed web-console composition requires a durable portfolio store; ${cause}. ` +
      'Register the element managers (or supply options.portfolioStore) before bootstrapping.',
    );
  }
  return fallback;
}

function resolveConsoleMemoryProvider(container: DiContainerFacade): TenantMemoryOperationProvider | undefined {
  if (!container.hasRegistration('DatabaseTenantMemoryRegistry')) return undefined;
  const registry = container.resolve<DatabaseTenantMemoryRegistry>('DatabaseTenantMemoryRegistry');
  if (!(registry instanceof DatabaseTenantMemoryRegistry) ||
      !registry.matchesDatabase(container.resolve<DatabaseInstance>('DatabaseInstance'))) {
    throw new Error('Console memory registry requires the actual application database');
  }
  return new TenantMemoryOperationProvider(registry, container.resolve<ContextTracker>('ContextTracker'));
}

function createManagerBackedPortfolioElementStore(
  container: DiContainerFacade,
  memoryProvider?: TenantMemoryOperationProvider,
): ManagerBackedPortfolioElementStore | null {
  if (missingPortfolioManagerServices(container).length > 0) return null;
  const managers: Omit<ManagerBackedPortfolioManagers, 'memories'> = {
    personas: container.resolve<BaseElementManager<IElement>>('PersonaManager'),
    skills: container.resolve<BaseElementManager<IElement>>('SkillManager'),
    templates: container.resolve<BaseElementManager<IElement>>('TemplateManager'),
    agents: container.resolve<BaseElementManager<IElement>>('AgentManager'),
    ensembles: container.resolve<BaseElementManager<IElement>>('EnsembleManager'),
  };
  const getCurrentUserId = container.resolve<UserIdResolver>('UserIdResolver');
  if (memoryProvider) {
    return new ManagerBackedPortfolioElementStore({ managers, getCurrentUserId, memoryProvider,
      contextTracker: container.resolve<ContextTracker>('ContextTracker') });
  }
  return new ManagerBackedPortfolioElementStore({
    managers: { ...managers, memories: container.resolve<BaseElementManager<IElement>>('MemoryManager') }, getCurrentUserId,
  });
}

export function resolveSelfSignupUserContext(container: DiContainerFacade, now: () => Date) {
  if (!container.hasRegistration('ContextTracker')) return undefined;
  const tracker = container.resolve<ContextTracker>('ContextTracker');
  const sessionActivationRegistry = container.hasRegistration('SessionActivationRegistry')
    ? container.resolve<SessionActivationRegistry>('SessionActivationRegistry')
    : null;
  return async <T>(userId: string, work: () => Promise<T>): Promise<T> => {
    const sessionId = 'self-signup-' + randomUUID();
    if (sessionActivationRegistry) {
      const activationState = sessionActivationRegistry.getOrCreate(sessionId);
      activationState.dbUserId = userId;
    }
    try {
      return await tracker.runAsync(
        tracker.createSessionContext('llm-request', {
          userId,
          sessionId,
          tenantId: userId,
          transport: 'http',
          createdAt: now().getTime(),
          roles: [],
        }, { source: 'self-signup' }),
        work,
      );
    } finally {
      sessionActivationRegistry?.dispose(sessionId);
    }
  };
}

function resolveConsoleUserContext(container: DiContainerFacade) {
  if (!container.hasRegistration('ContextTracker') || !container.hasRegistration('SessionActivationRegistry')) {
    return null;
  }
  return {
    contextTracker: container.resolve<ContextTracker>('ContextTracker'),
    sessionActivationRegistry: container.resolve<SessionActivationRegistry>('SessionActivationRegistry'),
  };
}

function resolvePortfolioSyncJobStore(
  container: DiContainerFacade,
  options: WebConsoleRegistrarOptions,
  fallback: IPortfolioSyncJobStore,
): IPortfolioSyncJobStore {
  if (options.portfolioSyncJobStore !== undefined) return options.portfolioSyncJobStore ?? fallback;
  if (container.hasRegistration(WEB_CONSOLE_SERVICE_NAMES.portfolioSyncJobStore)) {
    return container.resolve<IPortfolioSyncJobStore>(WEB_CONSOLE_SERVICE_NAMES.portfolioSyncJobStore);
  }
  return fallback;
}

function resolveIntegrationPublicBaseUrl(
  options: WebConsoleRegistrarOptions,
  githubIntegrationProvider: IGitHubIntegrationProvider | null,
  configuredIntegrationProviders: readonly IIntegrationProvider[],
): string | null {
  if (options.publicBaseUrl) return options.publicBaseUrl;
  if (githubIntegrationProvider) {
    throw new Error('Web console GitHub integration provider requires publicBaseUrl');
  }
  if (configuredIntegrationProviders.some(
    provider => provider.credentialStrategy === 'oauth2_authorization_code',
  )) {
    throw new Error('Web console configured OAuth integration providers require publicBaseUrl');
  }
  return null;
}

function assertIntegrationCredentialEncryptionConfigured(
  secretEncryption: ISecretEncryptionService | null,
  githubIntegrationProvider: IGitHubIntegrationProvider | null,
  configuredIntegrationProviders: readonly IIntegrationProvider[],
): void {
  if (secretEncryption || (!githubIntegrationProvider && configuredIntegrationProviders.length === 0)) return;
  throw new Error(
    'Web console integration providers require secretEncryptionKey or WebConsoleSecretEncryptionKey',
  );
}

function markProductionAdapter<T extends object>(
  adapter: T,
  adapterName: string,
): T {
  return markWebConsoleProductionAdapter(adapter, {
    productionReady: true,
    adapterName,
  });
}

function markResolvedProductionAdapter<T extends object>(
  adapter: T,
  adapterName: string,
): T {
  if (hasKnownUnsafeAdapterName(adapter)) return adapter;
  return markProductionAdapter(adapter, adapterName);
}

function resolveOptionalAuditHmacResolver(
  container: DiContainerFacade,
): AdminAuditHmacKeyResolver | undefined {
  return container.hasRegistration('AuditHmacResolver')
    ? container.resolve<AdminAuditHmacKeyResolver>('AuditHmacResolver')
    : undefined;
}

function hasKnownUnsafeAdapterName(value: object): boolean {
  const prototype = Object.getPrototypeOf(value) as { readonly constructor?: { readonly name?: unknown } } | null;
  const constructorName = typeof prototype?.constructor?.name === 'string'
    ? prototype.constructor.name
    : 'unknown';
  return constructorName === 'unknown' ||
    constructorName.startsWith('InMemory') ||
    constructorName.startsWith('Empty') ||
    constructorName === 'GatekeeperSessionApprovalStore' ||
    constructorName === 'GatekeeperSessionStateReader';
}

function createAccountLinks(
  container: DiContainerFacade, db: DatabaseInstance | undefined, storage: IAuthStorageLayer | null,
  opaque: HmacConsoleOpaqueValueService, sessions: IConsoleSessionStore, selfSignup: boolean,
): AccountLinkService | undefined {
  // The embedded PostgreSQL registrar publishes this authority only after cutover.
  if (!db || !storage || !resolveSignInAllowlistAuthority(container) || !container.hasRegistration('AuthProvider')) return;
  const registry = container.resolve<{ accountLinks?: AccountLinkRegistry }>('AuthProvider').accountLinks;
  if (!registry?.methods.length) return;
  const providers = new Map(registry.methods.map(method => [loginProvider(method), {
    id: method.id, displayName: method.displayName, kind: method.accountLink!.kind,
  }]));
  return new AccountLinkService({
    registry, storage, opaque, sessions, rates: new PostgresRateLimitStore(db),
    store: new PostgresAccountLinkStore(db, { providers, required: env.DOLLHOUSE_AUTH_ALLOWLIST_REQUIRED, selfSignup }),
  });
}
