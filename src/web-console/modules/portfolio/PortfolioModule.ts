import type {
  ConsoleHandlerResult,
  ConsoleModuleDescriptor,
  ConsoleRequest,
} from '../../platform/ConsolePlatformTypes.js';
import type { IPortfolioElementStore } from '../../stores/IPortfolioElementStore.js';
import type { IUserIntegrationStore } from '../../stores/IUserIntegrationStore.js';
import type { IPortfolioSyncJobStore } from '../../stores/IPortfolioSyncJobStore.js';
import type { IPortfolioActivityEventSink } from './PortfolioActivityEvents.js';
import {
  projectPortfolioElementDelete,
  projectPortfolioElementDetail,
  projectPortfolioElementList,
  projectPortfolioElementRender,
  projectPortfolioElementValidation,
  projectPortfolioExport,
  projectPortfolioSyncJob,
  projectPortfolioSummary,
} from './PortfolioPrivacyProjectors.js';
import { DEFAULT_PORTFOLIO_EXPORT_LIMITS, type PortfolioExportLimits } from './PortfolioExportReader.js';
import { PORTFOLIO_IMPORT_MAX_BYTES, PORTFOLIO_IMPORT_PATH, isPortfolioImportCommit } from './PortfolioImportRequest.js';
import type { ReadPortfolioImportQuota } from './PortfolioImportQuota.js';
import type { PortfolioImportAcknowledgments } from './PortfolioImportAcknowledgment.js';
import type { PortfolioImportQuarantine } from './PortfolioImportQuarantine.js';
import { PortfolioService } from './PortfolioService.js';

const SELF_CAPABILITY = 'console:self';
const PORTFOLIO_IMPORT_MAX_NODES = 60_000;

export interface PortfolioModuleOptions {
  readonly portfolioStore: IPortfolioElementStore;
  readonly integrationStore: IUserIntegrationStore;
  readonly syncJobStore: IPortfolioSyncJobStore;
  readonly enablePortfolioWriteRoutes?: boolean;
  readonly readImportQuota?: ReadPortfolioImportQuota;
  readonly importReview?: {
    readonly acknowledgments: PortfolioImportAcknowledgments;
    readonly quarantine: PortfolioImportQuarantine;
  };
  readonly now?: () => Date;
  readonly activityEventSink?: IPortfolioActivityEventSink | null;
  /** Overrides the export size cap / read concurrency (tests only; defaults are production values). */
  readonly exportLimits?: Partial<PortfolioExportLimits>;
}

export function createPortfolioModule(options: PortfolioModuleOptions): ConsoleModuleDescriptor {
  const service = new PortfolioService(
    options.portfolioStore,
    options.integrationStore,
    options.syncJobStore,
    options.now,
    options.activityEventSink ?? null,
    { ...DEFAULT_PORTFOLIO_EXPORT_LIMITS, ...options.exportLimits },
    options.readImportQuota,
    options.importReview,
  );
  const routes: ConsoleModuleDescriptor['routes'] = [
    ...(options.enablePortfolioWriteRoutes === true ? writeRoutes(service) : []),
    ...(options.enablePortfolioWriteRoutes === true && options.importReview ? quarantineRoutes(service) : []),
    {
      method: 'GET',
      path: '/api/v1/me/portfolio/sync/:job_id',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'not_applicable',
      entitlement: { module: 'dollhouse', operation: 'read' },
      privacyProjector: projectPortfolioSyncJob,
      handler: req => withJobIdParam(req, jobId => service.getSyncJob(req, jobId)),
    },
    {
      method: 'GET',
      path: '/api/v1/me/portfolio',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'not_applicable',
      entitlement: { module: 'dollhouse', operation: 'read' },
      privacyProjector: projectPortfolioSummary,
      handler: req => service.getSummary(req),
    },
    {
      method: 'GET',
      path: '/api/v1/me/portfolio/export',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'not_applicable',
      // Full-portfolio reads are expensive: per-user budget (see ConsolePortfolioExportRateLimiter).
      rateLimit: 'portfolio_export',
      privacyProjector: projectPortfolioExport,
      handler: req => service.exportPortfolio(req),
    },
    {
      method: 'GET',
      path: '/api/v1/me/portfolio/elements',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'not_applicable',
      entitlement: { module: 'dollhouse', operation: 'read' },
      privacyProjector: projectPortfolioElementList,
      queryParamValueNormalization: { tag: 'nfc' },
      handler: req => service.listElements(req),
    },
    {
      method: 'GET',
      path: '/api/v1/me/portfolio/elements/:type/:name',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'not_applicable',
      entitlement: { module: 'dollhouse', operation: 'read' },
      privacyProjector: projectPortfolioElementDetail,
      pathParamValueNormalization: { name: 'nfc' },
      handler: req => withElementParams(req, (type, name) => service.getElement(req, type, name)),
    },
  ];
  return {
    id: 'portfolio',
    apiVersion: 'v1',
    capabilities: [SELF_CAPABILITY],
    events: [],
    routes,
  };
}

function quarantineRoutes(service: PortfolioService): ConsoleModuleDescriptor['routes'] {
  const path = `${PORTFOLIO_IMPORT_PATH}/quarantine`;
  const self = {
    audience: 'self', requiredCapability: SELF_CAPABILITY, ownership: 'authenticated_user',
    elevation: 'none', privacyClass: 'self_private',
  } as const;
  return [
    { ...self, path, method: 'GET', idempotency: 'not_applicable', handler: req => service.reviewQuarantine(req) },
    { ...self, path: `${path}/:digest`, method: 'GET', idempotency: 'not_applicable',
      handler: req => service.handleQuarantinedItem(req, 'read') },
    { ...self, path: `${path}/:digest`, method: 'DELETE', idempotency: 'required',
      entitlement: { module: 'dollhouse', operation: 'delete' },
      handler: req => service.handleQuarantinedItem(req, 'discard') },
    { ...self, path: `${path}/:digest`, method: 'POST', idempotency: 'required',
      shouldClaimIdempotency: isPortfolioImportCommit, rateLimit: 'portfolio_import',
      jsonBodyLimit: PORTFOLIO_IMPORT_MAX_BYTES, jsonBodyMaxNodes: PORTFOLIO_IMPORT_MAX_NODES,
      entitlement: {
        module: 'dollhouse', operation: 'write', resource: 'elements',
        resolveOperation: req => isPortfolioImportCommit(req.body) ? 'write' : 'read',
      },
      handler: req => service.handleQuarantinedItem(req, 'promote') },
  ];
}

function writeRoutes(service: PortfolioService): ConsoleModuleDescriptor['routes'] {
  return [
    {
      method: 'POST',
      path: PORTFOLIO_IMPORT_PATH,
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'required',
      shouldClaimIdempotency: isPortfolioImportCommit,
      rateLimit: 'portfolio_import',
      jsonBodyLimit: PORTFOLIO_IMPORT_MAX_BYTES,
      jsonBodyMaxNodes: PORTFOLIO_IMPORT_MAX_NODES,
      entitlement: {
        module: 'dollhouse', operation: 'write', resource: 'elements',
        // Previews check write access in the quota reader before measuring usage.
        resolveOperation: req => isPortfolioImportCommit(req.body) ? 'write' : 'read',
      },
      handler: req => service.importPortfolio(req),
    },
    {
      method: 'POST',
      path: '/api/v1/me/portfolio/sync',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'required',
      privacyProjector: projectPortfolioSyncJob,
      handler: req => service.startSync(req),
    },
    {
      method: 'POST',
      path: '/api/v1/me/portfolio/elements/:type',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'required',
      privacyProjector: projectPortfolioElementDetail,
      handler: req => withTypeParam(req, type => service.createElement(req, type)),
    },
    {
      method: 'PATCH',
      path: '/api/v1/me/portfolio/elements/:type/:name',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'required',
      privacyProjector: projectPortfolioElementDetail,
      pathParamValueNormalization: { name: 'nfc' },
      handler: req => withElementParams(req, (type, name) => service.updateElement(req, type, name)),
    },
    {
      method: 'DELETE',
      path: '/api/v1/me/portfolio/elements/:type/:name',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      idempotency: 'required',
      entitlement: { module: 'dollhouse', operation: 'delete' },
      privacyProjector: projectPortfolioElementDelete,
      pathParamValueNormalization: { name: 'nfc' },
      handler: req => withElementParams(req, (type, name) => service.deleteElement(req, type, name)),
    },
    {
      method: 'POST',
      path: '/api/v1/me/portfolio/elements/:type/:name/validate',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      // The v1 checklist requires Idempotency-Key coverage for these side-effect-free POSTs.
      idempotency: 'required',
      entitlement: { module: 'dollhouse', operation: 'read' },
      privacyProjector: projectPortfolioElementValidation,
      pathParamValueNormalization: { name: 'nfc' },
      handler: req => withElementParams(req, (type, name) => service.validateElement(req, type, name)),
    },
    {
      method: 'POST',
      path: '/api/v1/me/portfolio/elements/:type/:name/render',
      audience: 'self',
      requiredCapability: SELF_CAPABILITY,
      ownership: 'authenticated_user',
      elevation: 'none',
      privacyClass: 'self_private',
      // The v1 checklist requires Idempotency-Key coverage for these side-effect-free POSTs.
      idempotency: 'required',
      entitlement: { module: 'dollhouse', operation: 'read' },
      privacyProjector: projectPortfolioElementRender,
      pathParamValueNormalization: { name: 'nfc' },
      handler: req => withElementParams(req, (type, name) => service.renderElement(req, type, name)),
    },
  ];
}

function withJobIdParam(
  req: ConsoleRequest,
  action: (jobId: string) => Promise<ConsoleHandlerResult>,
): Promise<ConsoleHandlerResult> | ConsoleHandlerResult {
  const jobId = req.params.job_id;
  if (typeof jobId !== 'string' || jobId.trim() === '') {
    return {
      status: 400,
      body: {
        type: 'about:blank',
        title: 'Invalid request',
        status: 400,
        code: 'invalid_request',
        detail: 'job_id path parameter is required.',
      },
    };
  }
  return action(jobId);
}

function withTypeParam(
  req: ConsoleRequest,
  action: (type: string) => Promise<ConsoleHandlerResult>,
): Promise<ConsoleHandlerResult> | ConsoleHandlerResult {
  const type = req.params.type;
  if (typeof type !== 'string' || type.trim() === '') {
    return {
      status: 400,
      body: {
        type: 'about:blank',
        title: 'Invalid request',
        status: 400,
        code: 'invalid_request',
        detail: 'type path parameter is required.',
      },
    };
  }
  return action(type);
}

function withElementParams(
  req: ConsoleRequest,
  action: (type: string, name: string) => Promise<ConsoleHandlerResult>,
): Promise<ConsoleHandlerResult> | ConsoleHandlerResult {
  const type = req.params.type;
  const name = req.params.name;
  if (typeof type !== 'string' || type.trim() === '' ||
      typeof name !== 'string' || name.trim() === '') {
    return {
      status: 400,
      body: {
        type: 'about:blank',
        title: 'Invalid request',
        status: 400,
        code: 'invalid_request',
        detail: 'type and name path parameters are required.',
      },
    };
  }
  return action(type, name);
}
