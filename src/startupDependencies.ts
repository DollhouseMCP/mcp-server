// Load .env.local and .env before evaluating any other runtime module.
export { env } from './config/env.js';
export { resolveDataDirectory } from './paths/resolveDataDirectory.js';
export { hasExplicitWebPortfolio, standaloneWebStateDir } from './config/standaloneWebPaths.js';
export { getProcessRunMode } from './config/transport.js';
export { FlatLayoutUnavailableError } from './server/RuntimeAdmission.js';
export { admitHttpRuntime, legacyConsoleRefusal, LegacyConsoleUnavailableError } from './web/legacyConsoleAvailability.js';
export { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
export { ErrorHandler } from './utils/ErrorHandler.js';
export { logger } from './utils/logger.js';
export { resolveSessionIdentity } from './services/sessionIdentity.js';
export { DollhouseContainer } from './di/Container.js';
export {
  createStreamableHttpRuntime,
  getStreamableHttpRuntimeOptions,
} from './server/StreamableHttpServer.js';
export { createHttpSession } from './context/HttpSession.js';
export { ElementType } from './portfolio/PortfolioManager.js';
export { joinUrl } from './auth/oauth/url.js';
export { BILLING_SERVICE_NAMES } from './billing/BillingServiceNames.js';
export { ConfigManager } from './config/ConfigManager.js';
export { validateUserId } from './paths/validateUserId.js';
export { validateUserId as validateDatabaseUserId } from './state/db-persistence-utils.js';
export { LifecycleService } from './lifecycle/LifecycleService.js';
export { installStdioShutdown } from './lifecycle/StdioShutdown.js';
export { MemoryUpgradeOperator } from './lifecycle/MemoryUpgradeOperator.js';
