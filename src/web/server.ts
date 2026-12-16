/**
 * DollhouseMCP Web UI Server
 *
 * Lightweight Express server for browsing portfolio elements in a browser.
 * Bound to 127.0.0.1 only (localhost). Read-only for V1.
 *
 * Can be started standalone (`--web` flag) or from within the MCP server
 * process via `openPortfolioBrowser()`.
 *
 * @see https://github.com/DollhouseMCP/mcp-server-v2-refactor/issues/704
 * @see https://github.com/DollhouseMCP/mcp-server-v2-refactor/issues/774
 */

import express from 'express';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { admitLegacyConsoleStart } from './legacyConsoleAvailability.js';
import { join, dirname, extname } from 'node:path';
import { PackageResourceLocator } from '../paths/PackageResourceLocator.js';
import { execFile } from 'node:child_process';
import { platform } from 'node:os';
import { mkdir, readdir, readFile as readFileFs } from 'node:fs/promises';
import { createApiRoutes, createGatewayApiRoutes } from './routes.js';
import { createLogRoutes, type LogRoutesResult } from './routes/logRoutes.js';
import { createMetricsRoutes, type MetricsRoutesResult } from './routes/metricsRoutes.js';
import { createHealthRoutes } from './routes/healthRoutes.js';
import { createSetupRoutes, repairNvmLauncherOnStartup } from './routes/setupRoutes.js';
import { repairPermissionHooksOnStartup } from '../utils/permissionHooks.js';
import { createTotpRoutes } from './routes/totpRoutes.js';
import { createTokenRoutes } from './routes/tokenRoutes.js';
import { logger } from '../utils/logger.js';
import { standaloneWebStateDir } from '../config/standaloneWebPaths.js';
import { env } from '../config/env.js';
import type { MCPAQLHandler } from '../handlers/mcp-aql/MCPAQLHandler.js';
import type { MemoryLogSink } from '../logging/sinks/MemoryLogSink.js';
import type { MemoryMetricsSink } from '../metrics/sinks/MemoryMetricsSink.js';
import type { ConsoleTokenStore } from './console/consoleToken.js';
import { createAuthMiddleware } from './middleware/authMiddleware.js';
import { withJwtFallthrough } from '../auth/authMiddleware.js';
import { PACKAGE_VERSION } from '../generated/version.js';
import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { ContextTracker } from '../security/encryption/ContextTracker.js';
import type { SessionContext } from '../context/SessionContext.js';

/**
 * Public path prefixes that never require authentication (#1780).
 * These endpoints return safe metadata or act as health probes — requiring
 * tokens on them would break monitoring and client detection without adding
 * real security value.
 */
const PUBLIC_PATH_PREFIXES = [
  '/api/health',
  '/api/setup/version',
  '/api/setup/mcpb',
  '/api/setup/detect',
  '/api/setup/license',
];

/** Placeholder in index.html that is replaced with the current console token. */
const TOKEN_META_PLACEHOLDER = '{{CONSOLE_TOKEN}}';
/** Placeholder in index.html that is replaced with the running server version. */
const VERSION_META_PLACEHOLDER = '{{DOLLHOUSE_VERSION}}';
/** Placeholder in index.html that is replaced with the stable Dollhouse session ID. */
const SESSION_ID_META_PLACEHOLDER = '{{DOLLHOUSE_SESSION_ID}}';
/** Placeholder in index.html that is replaced with the runtime session ID. */
const RUNTIME_SESSION_ID_META_PLACEHOLDER = '{{DOLLHOUSE_RUNTIME_SESSION_ID}}';
/** Placeholder in index.html that is replaced with the asset cache-busting version. */
const ASSET_VERSION_META_PLACEHOLDER = '{{DOLLHOUSE_ASSET_VERSION}}';

const _packageLocator = new PackageResourceLocator();
/**
 * Default port for standalone `startWebServer` calls. Reads from the
 * `DOLLHOUSE_WEB_CONSOLE_PORT` env var so there is a single source of
 * truth (see `src/config/env.ts`). Callers passing an explicit `port` in
 * `WebServerOptions` override this default.
 */
const DEFAULT_PORT = env.DOLLHOUSE_WEB_CONSOLE_PORT;
const CONSOLE_HOST = 'dollhouse.localhost';
const ALLOWED_CONSOLE_HOSTS = [CONSOLE_HOST, 'localhost', '127.0.0.1'];
const ALLOWED_PAGE_EXTENSIONS = new Set(['.html', '.htm']);
/** Max JSON body for setup routes (install/open-config). Ingest routes use their own 1mb limit. */
const SETUP_BODY_LIMIT = '1kb';

/** Track whether the web server is already running in-process. */
let serverRunning = false;
let serverPort = DEFAULT_PORT;
/** Active HTTP server instance — tracked so _resetServerState can close it. */
let activeHttpServer: import('node:http').Server | null = null;
/** Cached token store for openPortfolioBrowser — prevents duplicate instances on the same file. */
let cachedTokenStore: ConsoleTokenStore | null = null;

export function isWebServerListeningOn(port: number): boolean {
  const address = activeHttpServer?.address();
  return Boolean(activeHttpServer?.listening && address && typeof address !== 'string' && address.port === port);
}

/** Check whether the web server has been started in this process. */
export function isWebServerRunning(): boolean {
  return serverRunning;
}

/**
 * Reset module-level server state. Exported for testing only —
 * allows tests to exercise startWebServer/bindAndListen without
 * interference from prior runs in the same process.
 * @internal
 */
export function _resetServerState(): void {
  if (activeHttpServer) {
    activeHttpServer.close();
    activeHttpServer = null;
  }
  serverRunning = false;
  serverPort = DEFAULT_PORT;
  cachedTokenStore = null;
}

/**
 * Gracefully shut down the HTTP server (#1856).
 * Closes the active server and resets module state so the port is freed
 * immediately rather than lingering until process exit.
 */
export function shutdownWebServer(): void {
  if (activeHttpServer) {
    activeHttpServer.close();
    activeHttpServer = null;
    serverRunning = false;
    logger.info(`[WebUI] HTTP server closed on port ${serverPort}`);
  }
}

/**
 * Options for starting the web server.
 */
export interface WebServerOptions {
  /** Port to bind to (defaults to `DOLLHOUSE_WEB_CONSOLE_PORT`, see `src/config/env.ts`) */
  port?: number;
  /** Path to the portfolio directory (e.g., ~/.dollhouse/portfolio) */
  portfolioDir: string;
  /** Open the browser automatically after starting (default: false) */
  openBrowser?: boolean;
  /**
   * MCPAQLHandler for routing through the MCP-AQL pipeline.
   * When provided, API routes use the gateway (validated, cached, gatekeeper-checked).
   * When absent, falls back to direct filesystem access (legacy behavior).
   * Issue #796: Web MCP-AQL Gateway.
   */
  mcpAqlHandler?: MCPAQLHandler;
  /** MemoryLogSink for log routes (optional — logs tab disabled if not provided) */
  memorySink?: MemoryLogSink;
  /** MemoryMetricsSink for metrics routes (optional — metrics tab disabled if not provided) */
  metricsSink?: MemoryMetricsSink;
  /** Additional routers to mount before the SPA fallback (e.g., ingest routes) */
  additionalRouters?: import('express').Router[];
  /**
   * Console token store (#1780). When provided, the server will:
   *   1. Mount Bearer token auth middleware before protected routers.
   *   2. Inject the primary token into index.html so the browser client
   *      can attach it to fetch calls and EventSource URLs.
   *   3. Append the token file location to the startup banner.
   * Auth enforcement is still gated on DOLLHOUSE_WEB_AUTH_ENABLED — the
   * middleware is a pass-through when the flag is false (the Phase 1 default).
   */
  tokenStore?: ConsoleTokenStore;
  /** Unified JWT auth middleware (from src/auth). When provided, mounted on /api before console token auth. */
  unifiedAuthMiddleware?: import('express').RequestHandler;
  /**
   * ContextTracker for wrapping each authenticated /api request in a
   * per-session ContextTracker.runAsync() scope so downstream DB operations
   * satisfy UserContext.assertHasContext(). Mirrors what ServerSetup does for
   * MCP request handlers. When absent, /api handlers run outside any session
   * scope and any DB op they trigger will throw "No session context is active".
   */
  contextTracker?: ContextTracker;
  /** Stable Dollhouse session identity shown in the web console UI. */
  sessionId?: string;
  /** Runtime-unique session identity for diagnostics. */
  runtimeSessionId?: string;
}

/**
 * Result of attempting to bind the HTTP server to a port.
 */
export interface BindResult {
  success: boolean;
  error?: 'EADDRINUSE' | 'OTHER';
  detail?: string;
}

/**
 * Result of starting the web server, including hooks for DI wiring.
 */
export interface WebServerResult {
  /** Express app instance — for mounting additional routes (e.g., ingest routes) */
  app?: import('express').Express;
  /** Log broadcast function — call with each entry to push to SSE clients */
  logBroadcast?: (entry: import('../logging/types.js').UnifiedLogEntry) => void;
  /** Metrics snapshot function — call with each snapshot to push to SSE clients */
  metricsOnSnapshot?: (snapshot: import('../metrics/types.js').MetricSnapshot) => void;
  /** Result of the port binding attempt */
  bindResult?: BindResult;
}

/**
 * Result of attempting to open the browser.
 */
export interface BrowserOpenResult {
  /** The URL the server is running on */
  url: string;
  /** Whether the server was already running (true) or just started (false) */
  alreadyRunning: boolean;
  /** Whether the browser was successfully opened */
  browserOpened: boolean;
  /** Warning message if the browser could not be opened */
  warning?: string;
}

/**
 * Open a URL in the system's default browser.
 *
 * Platform-aware:
 * - macOS: `open`
 * - Linux: `xdg-open`
 * - Windows: `start`
 *
 * @param url - The URL to open
 * @returns Promise that resolves to true if the browser opened, false with error message if not
 */
function openInBrowser(url: string): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    const plat = platform();
    const unixCommand = plat === 'darwin' ? 'open' : 'xdg-open';
    const cmd = plat === 'win32' ? 'start' : unixCommand;

    // Security: use execFile with URL as argument array, not string interpolation
    const urlStr = String(url);
    // Accept localhost, 127.0.0.1, and *.localhost subdomains (RFC 6761)
    if (!/^https?:\/\/(localhost|127\.0\.0\.1|[\w-]+\.localhost)[:/]/.test(urlStr)) {
      resolve({ success: false, error: 'URL must be a localhost HTTP URL' });
      return;
    }
    execFile(cmd, [urlStr], (err) => {
      if (err) {
        logger.warn(`[WebUI] Could not auto-open browser: ${err.message}`);
        resolve({ success: false, error: err.message });
      } else {
        resolve({ success: true });
      }
    });
  });
}

/**
 * Start the portfolio web server.
 *
 * Binds to 127.0.0.1 only (localhost). Serves the portfolio browser
 * frontend and API routes for reading elements.
 *
 * Idempotent: if the server is already running, optionally opens the
 * browser without starting a second instance.
 *
 * @param options - Server configuration
 * @returns Hooks for DI wiring (log broadcast, metrics onSnapshot)
 */
export async function startWebServer(options: WebServerOptions): Promise<WebServerResult> {
  admitLegacyConsoleStart();
  const port = options.port || DEFAULT_PORT;
  const result: WebServerResult = {};

  if (serverRunning) {
    if (options.openBrowser) {
      void openInBrowser(`http://${CONSOLE_HOST}:${serverPort}`);
    }
    return result;
  }

  const app = express();
  app.use(hostHeaderValidation(ALLOWED_CONSOLE_HOSTS));
  result.app = app;
  app.disable('x-powered-by');
  // Hook credentials authorize only evaluation. This exact POST route runs
  // before console/JWT auth without granting access to any other API route.
  const hookEvaluationRouter = express.Router();

  // Security headers
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Access-Control-Allow-Origin', `http://${CONSOLE_HOST}:${port}`);
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self' cdn.jsdelivr.net cdnjs.cloudflare.com",
      "style-src 'self' 'unsafe-inline' cdnjs.cloudflare.com cdn.jsdelivr.net",
      "img-src 'self' data:",
      "connect-src 'self' raw.githubusercontent.com",
      "font-src 'self'",
    ].join('; '));
    next();
  });

  if (options.mcpAqlHandler) app.use('/api', hookEvaluationRouter);

  // Authentication middleware (#1780). Supports two auth modes:
  // 1. Unified JWT auth (DOLLHOUSE_AUTH_ENABLED=true) — validates JWTs from IAuthProvider
  // 2. Console token auth (DOLLHOUSE_WEB_AUTH_ENABLED=true) — validates shared hex tokens
  // Both can coexist: JWT tokens start with "eyJ", console tokens are 64 hex chars.
  // When neither flag is set, the middleware is a pass-through.
  //
  // The unified middleware is wrapped with `withJwtFallthrough` so that
  // requests with no Auth header OR a non-JWT-shaped Bearer (a 64-hex
  // console token) call next() instead of 401-ing immediately. Without
  // the wrapper, the unified middleware would reject the legitimate
  // console token the browser injects per `consoleAuth.js:67` before
  // the consoleAuthMiddleware ever ran. Forged JWTs (three-segment but
  // wrong sig) still go through the strict validator and 401 — the
  // wrapper only short-circuits on tokens that aren't JWT-shaped.
  if (options.unifiedAuthMiddleware) {
    app.use('/api', withJwtFallthrough(options.unifiedAuthMiddleware));
    logger.info('[WebUI] Unified JWT auth middleware mounted on /api (with non-JWT fallthrough)');
  }
  if (options.tokenStore) {
    // When unified auth is active, console token auth serves as fallback
    // for the web UI (which injects the console token via meta tag).
    const consoleAuthMiddleware = createAuthMiddleware({
      store: options.tokenStore,
      enabled: env.DOLLHOUSE_WEB_AUTH_ENABLED || !!options.unifiedAuthMiddleware,
      publicPathPrefixes: PUBLIC_PATH_PREFIXES,
      label: 'api',
      skipIfAlreadyAuthenticated: !!options.unifiedAuthMiddleware,
    });
    app.use('/api', consoleAuthMiddleware);
    logger.info(
      `[WebUI] Console auth middleware mounted ${(env.DOLLHOUSE_WEB_AUTH_ENABLED || !!options.unifiedAuthMiddleware) ? 'ENFORCING' : 'pass-through (flag off)'}`,
    );

    // Per-session ContextTracker scope. After auth resolves res.locals.authClaims,
    // wrap each /api request in a ContextTracker.runAsync() frame so downstream
    // DB operations satisfy UserContext.assertHasContext(). Mirrors the wrap
    // ServerSetup applies to MCP request handlers (src/server/ServerSetup.ts:90,135).
    //
    // Without this, every web-console /api handler that touches the DB throws
    // "No session context is active" — visible as "Failed to list elements
    // from database" log spew at the SPA's polling cadence. Discovered via
    // tunneled OAuth-gate testing where the SPA's /api/permissions/status poll
    // surfaced the gap.
    if (options.contextTracker) {
      const tracker = options.contextTracker;
      const sessionScope: RequestHandler = (req, res, next) => {
        const claims = res.locals.authClaims;
        if (!claims) {
          // No claims = unauthenticated path (e.g. PUBLIC_PATH_PREFIXES) OR
          // a request that the upstream middleware will 401 next. Either way
          // there's no identity to scope to, so just pass through.
          return next();
        }
        const sessionContext: SessionContext = {
          userId: claims.sub,
          sessionId: randomUUID(),
          tenantId: claims.tenantId ?? null,
          transport: 'http',
          createdAt: Date.now(),
          displayName: claims.displayName,
          email: claims.email,
          roles: claims.roles,
        };
        const ctx = tracker.createSessionContext('llm-request', sessionContext, {
          route: req.path,
          method: req.method,
        });
        // Use sync `run()` (not `runAsync()`): next() returns void, and
        // AsyncLocalStorage propagates the frame to any async work the
        // downstream handler chains off `next()` regardless.
        tracker.run(ctx, () => next());
      };
      app.use('/api', sessionScope);
      logger.info('[WebUI] Per-request session scope mounted on /api');
    }

    // TOTP enrollment routes (#1794). Mounted AFTER the /api auth middleware
    // because the router adds its own always-on auth guard — the global auth
    // middleware at /api is a pass-through during Phase 1 rollout, but the
    // TOTP router enforces regardless of DOLLHOUSE_WEB_AUTH_ENABLED so an
    // attacker with local port access cannot pre-enroll a second factor and
    // lock the legitimate user out.
    app.use('/api/console/totp', createTotpRoutes({ store: options.tokenStore }));
    logger.info('[WebUI] TOTP routes mounted at /api/console/totp (always-on auth)');

    // Token management routes (#1795). Mounted alongside the TOTP router with
    // the same always-on auth pattern. Currently hosts the rotation endpoint;
    // future token management operations (list, revoke) go here too.
    app.use('/api/console/token', createTokenRoutes({ store: options.tokenStore }));
    logger.info('[WebUI] Token routes mounted at /api/console/token (always-on auth)');
  }

  // Setup routes: auto-install DollhouseMCP to MCP clients (mount BEFORE API routes)
  // Body limit scoped to setup routes only — ingest routes need 1mb for follower log forwarding
  const setupJsonParser = express.json({ limit: SETUP_BODY_LIMIT, type: 'application/json' });
  const { installHandler, openConfigHandler, versionHandler, mcpbRedirectHandler, detectHandler, getLicenseHandler, setLicenseHandler, verifyLicenseHandler, resendVerificationHandler } = createSetupRoutes();
  app.post('/api/setup/install', setupJsonParser, installHandler);
  app.post('/api/setup/open-config', setupJsonParser, openConfigHandler);
  app.get('/api/setup/version', versionHandler);
  app.get('/api/setup/mcpb', mcpbRedirectHandler);
  app.get('/api/setup/detect', detectHandler);
  app.get('/api/setup/license', getLicenseHandler);
  app.post('/api/setup/license', setupJsonParser, setLicenseHandler);
  app.post('/api/setup/license/verify', setupJsonParser, verifyLicenseHandler);
  app.post('/api/setup/license/resend', setupJsonParser, resendVerificationHandler);
  logger.info('[WebUI] Setup routes mounted at /api/setup');

  // Fire-and-forget NVM launcher repair: recreates the wrapper if deleted and
  // patches any pre-existing configs that still use bare `npx`. No-ops when
  // NVM is absent or on Windows. Never delays server startup.
  repairNvmLauncherOnStartup().catch(err =>
    logger.warn(`[Setup] NVM startup repair threw unexpectedly: ${err instanceof Error ? err.message : String(err)}`)
  );

  // API routes — use MCP-AQL gateway when handler is available (Issue #796)
  if (options.mcpAqlHandler) {
    app.use('/api', createGatewayApiRoutes(options.mcpAqlHandler, options.portfolioDir));

    // Permission evaluation routes (POST /evaluate_permission, GET /permissions/status)
    const { registerPermissionRoutes } = await import('./routes/permissionRoutes.js');
    const permRouter = (await import('express')).Router();
    registerPermissionRoutes(permRouter, options.mcpAqlHandler, { evaluationRouter: hookEvaluationRouter });
    app.use('/api', permRouter);

    logger.info('[WebUI] API routes using MCP-AQL Gateway + permission routes');
  } else {
    app.use('/api', createApiRoutes(options.portfolioDir));
    logger.warn('[WebUI] API routes using direct filesystem access (no MCP-AQL handler available)');
  }

  // Console routes: logs, metrics, health — extracted to keep cognitive
  // complexity of startWebServer manageable.
  mountConsoleRoutes(app, options, result);

  // Keep generated pages inside the selected state root when one is configured.
  const stateDir = standaloneWebStateDir();
  const pagesDir = join(stateDir ?? dirname(options.portfolioDir), 'pages');
  mkdir(pagesDir, { recursive: true }).catch(err => {
    logger.warn(`[WebUI] Could not create pages directory: ${(err as Error).message}`);
  });
  app.use('/pages', express.static(pagesDir));

  /**
   * GET /api/pages
   * Lists available HTML pages in the console pages directory.
   * Returns page names and their URLs for the management console.
   */
  app.get('/api/pages', async (_req, res) => {
    try {
      const files = await readdir(pagesDir);
      const pages = files
        .filter(f => !f.startsWith('.') && ALLOWED_PAGE_EXTENSIONS.has(extname(f)))
        .map(f => ({ name: f, url: `/pages/${f}` }));
      res.json({ pages, directory: pagesDir });
    } catch {
      res.json({ pages: [], directory: pagesDir });
    }
  });

  // Additional routers (e.g., unified console ingest routes) — must mount before SPA fallback
  options.additionalRouters?.forEach(router => app.use(router));

  mountBrowserLibraries(app);

  // Static frontend files
  let publicDir: string;
  try {
    publicDir = _packageLocator.resolve('web/public');
  } catch (err) {
    logger.error('[WebServer] Failed to resolve web/public directory — static assets unavailable', { error: err });
    throw new Error('Web console static assets directory not found. Ensure the package is built (npm run build).');
  }
  // Serve static assets but skip index.html — the SPA fallback below
  // handles it with token injection (replaces {{CONSOLE_TOKEN}} in the
  // meta tag). Without this, express.static serves the raw template
  // and the browser never gets the auth token (#1780).
  // Cycle 19 / H3: route through env.X so typos fail at config parse.
  const isDebug = env.DOLLHOUSE_DEBUG || env.ENABLE_DEBUG;
  app.use(express.static(publicDir, {
    index: false,
    // In debug mode, disable caching on all static assets (JS, CSS) so
    // UI changes are picked up on normal reload without Cmd+Shift+R.
    ...(isDebug
      ? { etag: false, lastModified: false, maxAge: 0 }
      : { maxAge: '1y', immutable: true }),
  }));

  // SPA fallback with console token injection (#1780).
  // Reads index.html on first request, substitutes the {{CONSOLE_TOKEN}} placeholder
  // with the current token value, and caches the rendered string. The cache is
  // auto-invalidated when the primary token changes (rotation), so a page reload
  // after rotation picks up the new token without a server restart.
  let cachedIndexHtml: string | null = null;
  let cachedTokenValue: string | null = null;
  const indexHtmlPath = join(publicDir, 'index.html');

  const renderIndexHtml = async (): Promise<string> => {
    const tokenValue = options.tokenStore?.getPrimaryTokenValue() ?? '';
    // Auto-invalidate cache when the token changes (rotation).
    // In debug mode, always re-read from disk so UI changes are picked up on reload.
    if (!isDebug && cachedIndexHtml !== null && cachedTokenValue === tokenValue) {
      return cachedIndexHtml;
    }
    const template = await readFileFs(indexHtmlPath, 'utf8');
    // Defensive HTML attribute escape. Tokens are strict 64-char lowercase hex
    // today so no escaping is actually needed, but if the token format ever
    // changes this prevents an HTML-injection regression from landing silently.
    const escapedToken = tokenValue
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
    const escapedSessionId = (options.sessionId ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
    const escapedRuntimeSessionId = (options.runtimeSessionId ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
    cachedIndexHtml = template
      .replaceAll(TOKEN_META_PLACEHOLDER, escapedToken)
      .replaceAll('{{DOLLHOUSE_STATE_DIR}}', stateDir ? '$DOLLHOUSE_STATE_DIR' : '~/.dollhouse')
      .replaceAll(VERSION_META_PLACEHOLDER, PACKAGE_VERSION)
      .replaceAll(SESSION_ID_META_PLACEHOLDER, escapedSessionId)
      .replaceAll(RUNTIME_SESSION_ID_META_PLACEHOLDER, escapedRuntimeSessionId)
      .replaceAll(ASSET_VERSION_META_PLACEHOLDER, PACKAGE_VERSION);
    cachedTokenValue = tokenValue;
    return cachedIndexHtml;
  };

  app.get('/{*path}', async (req, res) => {
    const normalizedPath = req.path.normalize('NFC');
    if (normalizedPath.startsWith('/api/')) {
      res.status(404).json({ error: `API route not found: ${normalizedPath}` });
      return;
    }
    if (normalizedPath.startsWith('/pages/')) {
      res.status(404).json({ error: `Page not found: ${normalizedPath}` });
      return;
    }
    try {
      const html = await renderIndexHtml();
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      // The shell should always revalidate so a forced reload can pick up
      // a new leader/version immediately. Asset files themselves carry a
      // version query and can be cached aggressively.
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.send(html);
    } catch (err) {
      logger.error(`[WebUI] Failed to render index.html: ${(err as Error).message}`);
      res.status(500).send('Failed to load console');
    }
  });

  // Global error handler — catch Express errors and route to logger instead of terminal.
  // Without this, Express dumps stack traces to stderr (visible in --web terminal).
  // All errors still appear in the management console's Logs tab via MemoryLogSink.
  app.use((err: Error, _req: import('express').Request, res: import('express').Response, _next: import('express').NextFunction) => {
    const status = (err as any).status || (err as any).statusCode || 500;
    logger.warn(`[WebUI] ${err.name}: ${err.message}`);
    if (!res.headersSent) {
      res.status(status).json({ error: err.message });
    }
  });

  // Bind to localhost only — handle port conflicts gracefully.
  // Extracted to a helper to keep startWebServer's cognitive complexity manageable.
  result.bindResult = await bindAndListen(app, port, options);
  if (result.bindResult.success) void repairHooksAfterBind();
  return result;
}

async function repairHooksAfterBind(): Promise<void> {
  if (process.env.NODE_ENV === 'test') return;
  try {
    const summary = await repairPermissionHooksOnStartup();
    if (summary.needsRepairCount > 0) {
      logger.warn(
        `[Setup] Permission hook startup repair completed with ${summary.needsRepairCount} issue(s) ` +
        `across ${summary.hostResults.length} host(s)`,
      );
    }
  } catch (error) {
    logger.warn(`[Setup] Permission hook startup repair threw unexpectedly: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function mountBrowserLibraries(app: express.Express): void {
  // Reuse the pinned browser bundles. Standalone ships no source maps.
  for (const filename of ['js-yaml.min.js', 'purify.min.js']) {
    app.get(`/vendor/${filename}`, async (_req, res) => {
      const script = await readFileFs(_packageLocator.resolve(`web-console/ui/vendor/${filename}`), 'utf8');
      res.type('js').send(script.replace(`//# sourceMappingURL=${filename}.map`, ''));
    });
  }
}

/**
 * Mount the logs, metrics, and health routes. These are only mounted when the
 * corresponding sinks are provided (memory log sink for logs+health, metrics
 * sink for the metrics tab). Extracted from startWebServer to cap the main
 * function's cognitive complexity.
 */
function mountConsoleRoutes(
  app: import('express').Express,
  options: WebServerOptions,
  result: WebServerResult,
): void {
  let logRoutes: LogRoutesResult | undefined;
  let metricsRoutes: MetricsRoutesResult | undefined;

  if (options.memorySink) {
    logRoutes = createLogRoutes(options.memorySink);
    app.use('/api', logRoutes.router);
    result.logBroadcast = logRoutes.broadcast;
    logger.info('[WebUI] Log viewer routes mounted at /api/logs');
  }

  if (options.metricsSink) {
    metricsRoutes = createMetricsRoutes(options.metricsSink);
    app.use('/api', metricsRoutes.router);
    result.metricsOnSnapshot = metricsRoutes.onSnapshot;
    logger.info('[WebUI] Metrics routes mounted at /api/metrics');
  }

  if (options.memorySink) {
    const healthRouter = createHealthRoutes({
      memorySink: options.memorySink,
      metricsSink: options.metricsSink,
      logClientCount: logRoutes ? logRoutes.clientCount : () => 0,
      metricsClientCount: metricsRoutes ? metricsRoutes.clientCount : () => 0,
    });
    app.use('/api', healthRouter);
  }
}

/**
 * Print the startup banner to stderr.
 *
 * NOTE: Use stderr for terminal output, not stdout. In MCP stdio mode, stdout
 * is reserved for JSON-RPC messages — any non-JSON output corrupts the protocol.
 * stderr is safe for human-readable messages in both MCP and standalone modes.
 */
function printStartupBanner(port: number, tokenStore: ConsoleTokenStore | undefined): void {
  const url = `http://${CONSOLE_HOST}:${port}`;
  const fallbackUrl = `http://127.0.0.1:${port}`;
  logger.info(`[WebUI] Management console running at ${url}`);
  console.error(`\n  DollhouseMCP Management Console\n  ${url}\n  ${fallbackUrl} (fallback)\n`);
  if (tokenStore) {
    console.error(`  Session token: ${tokenStore.getFilePath()}\n`);
  }
  console.error(`  Type "q" or "quit" to exit.\n`);
}

// Stale process recovery — extracted to StaleProcessRecovery.ts for independent testing (#1850).
import { recoverStalePort } from './console/StaleProcessRecovery.js';
export { findPidOnPort, killStaleProcess, recoverStalePort } from './console/StaleProcessRecovery.js';

/**
 * Attempt a single port bind. Returns a BindResult without any recovery logic.
 */
function attemptBind(
  app: import('express').Express,
  port: number,
  options: WebServerOptions,
): Promise<BindResult> {
  return new Promise<BindResult>((resolve) => {
    const httpServer = app.listen(port, '127.0.0.1', () => {
      serverRunning = true;
      serverPort = port;
      activeHttpServer = httpServer;
      printStartupBanner(port, options.tokenStore);
      if (options.openBrowser) {
        void openInBrowser(`http://${CONSOLE_HOST}:${port}`);
      }
      resolve({ success: true });
    });
    httpServer.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        resolve({ success: false, error: 'EADDRINUSE', detail: `Port ${port} already in use` });
      } else {
        logger.error(`[WebUI] Failed to bind port ${port}: ${err.message}`);
        resolve({ success: false, error: 'OTHER', detail: err.message });
      }
    });
  });
}

/**
 * Bind the Express app to 127.0.0.1:port. On EADDRINUSE, attempt to find
 * and kill the stale DollhouseMCP process holding the port, then retry once.
 */
async function bindAndListen(
  app: import('express').Express,
  port: number,
  options: WebServerOptions,
): Promise<BindResult> {
  const result = await attemptBind(app, port, options);
  if (result.success || result.error !== 'EADDRINUSE') return result;

  // Port occupied — attempt stale process recovery and retry
  if (await recoverStalePort(port)) {
    const retryResult = await attemptBind(app, port, options);
    if (retryResult.success) return retryResult;
  }

  // Still can't bind — fall through with warning
  logger.warn(`[WebUI] Port ${port} already in use — another process holds this port`);
  console.error(`\n  DollhouseMCP Management Console (existing instance)\n  http://${CONSOLE_HOST}:${port}\n`);
  if (options.openBrowser) {
    void openInBrowser(`http://${CONSOLE_HOST}:${port}`);
  }
  return result;
}

/**
 * Open the portfolio browser from within the MCP server process.
 *
 * Starts the web server if not already running, then opens the system
 * browser to the portfolio UI. Returns a result object indicating
 * whether the server started and the browser opened successfully.
 *
 * Called by the `open_portfolio_browser` MCP-AQL operation (Issue #774).
 *
 * @param portfolioDir - Path to the portfolio directory (e.g., ~/.dollhouse/portfolio)
 * @param port - Port to bind to (defaults to `DOLLHOUSE_WEB_CONSOLE_PORT`)
 * @returns Result with URL, server status, and browser open status
 */
/**
 * Options for opening the portfolio browser.
 */
export interface OpenBrowserOptions {
  portfolioDir: string;
  port?: number;
  mcpAqlHandler?: MCPAQLHandler;
  tab?: string;
  urlParams?: Record<string, string>;
  memorySink?: MemoryLogSink;
  metricsSink?: MemoryMetricsSink;
}

/**
 * Self-provision sinks, token store, and ingest routes, then start the web
 * server. Extracted from openPortfolioBrowser to keep cognitive complexity
 * manageable (SonarCloud S3776).
 */
async function startFallbackServer(options: OpenBrowserOptions, port: number): Promise<void> {
  let memorySink = options.memorySink;
  let metricsSink = options.metricsSink;

  if (!memorySink) {
    const { MemoryLogSink: LogSink } = await import('../logging/sinks/MemoryLogSink.js');
    memorySink = new LogSink({ appCapacity: 10000, securityCapacity: 5000, perfCapacity: 2000, telemetryCapacity: 1000 });
  }
  if (!metricsSink) {
    const { MemoryMetricsSink: MetricsSink } = await import('../metrics/sinks/MemoryMetricsSink.js');
    metricsSink = new MetricsSink(240);
  }

  // Reuse cached token store — two instances on the same file can race on writes.
  if (!cachedTokenStore) {
    const { ConsoleTokenStore: TokenStore } = await import('./console/consoleToken.js');
    const { pickRandomTokenName } = await import('./console/SessionNames.js');
    cachedTokenStore = new TokenStore(env.DOLLHOUSE_CONSOLE_TOKEN_FILE);
    try { await cachedTokenStore.ensureInitialized(pickRandomTokenName()); }
    catch (err) { logger.warn('[WebUI] Failed to init token store for browser open', err); }
  }

  // logBroadcast is deferred — wired after startWebServer returns the real broadcast fn.
  let liveBroadcast: ((entry: import('../logging/types.js').UnifiedLogEntry) => void) | undefined;
  const { createIngestRoutes } = await import('./console/IngestRoutes.js');
  const ingestResult = createIngestRoutes({
    logBroadcast: (entry) => liveBroadcast?.(entry),
    storeMetricsSnapshot: (snapshot) => metricsSink?.onSnapshot(snapshot),
  });
  ingestResult.registerConsoleSession();

  const webResult = await startWebServer({
    portfolioDir: options.portfolioDir,
    port,
    openBrowser: false,
    mcpAqlHandler: options.mcpAqlHandler,
    memorySink,
    metricsSink,
    tokenStore: cachedTokenStore,
    additionalRouters: [ingestResult.router],
  });

  liveBroadcast = webResult.logBroadcast;
}

export async function openPortfolioBrowser(options: OpenBrowserOptions): Promise<BrowserOpenResult> {
  admitLegacyConsoleStart();
  const targetPort = options.port || DEFAULT_PORT;
  const baseUrl = `http://${CONSOLE_HOST}:${targetPort}`;

  // Build URL with optional tab hash and query parameters
  let url = baseUrl;
  if (options.tab) {
    const qs = options.urlParams ? new URLSearchParams(options.urlParams).toString() : '';
    url = `${baseUrl}/#${options.tab}${qs ? '?' + qs : ''}`;
  } else if (options.urlParams && Object.keys(options.urlParams).length > 0) {
    const qs = new URLSearchParams(options.urlParams).toString();
    url = `${baseUrl}/#portfolio?${qs}`;
  }

  const alreadyRunning = serverRunning;

  if (!serverRunning) {
    await startFallbackServer(options, targetPort);
  }

  const browserResult = await openInBrowser(url);

  return {
    url,
    alreadyRunning,
    browserOpened: browserResult.success,
    ...(browserResult.error ? { warning: `Browser could not be opened automatically: ${browserResult.error}. Open ${url} manually.` } : {}),
  };
}
