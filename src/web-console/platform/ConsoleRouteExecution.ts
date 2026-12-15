import { randomBytes } from 'node:crypto';
import type { Response } from 'express';

import type {
  ConsoleHandlerResult,
  ConsoleRequest,
  ConsoleResponseHeaders,
  ConsoleRouteDefinition,
  ConsoleSseEvent,
} from './ConsolePlatformTypes.js';
import { serializeConsoleCookie, validateConsoleCookieDirectives } from '../middleware/ConsoleCookies.js';
import { sendConsoleSseStream } from './ConsoleSseStream.js';
import { problemInputFromHandlerBody, sendProblemResponse } from './ProblemResponses.js';
import { renderAuthErrorPage, requestPrefersHtml } from '../../auth/embedded-as/browserErrorPage.js';
import { buildContentSecurityPolicy } from '../../auth/embedded-as/securityHeaders.js';

const ALLOWED_HANDLER_HEADERS = new Set<keyof ConsoleResponseHeaders>([
  'ETag',
  'Cache-Control',
  'Vary',
  'Last-Modified',
]);

export async function executeConsoleRoute(
  route: ConsoleRouteDefinition,
  req: ConsoleRequest,
): Promise<ConsoleHandlerResult> {
  const result = await route.handler(req);
  validateResult(result);
  if (route.audience === 'self') return attachSelfRoutePolicy(result, route);
  if (route.audience === 'public') return attachStreamPolicy(result, route);
  if (!route.privacyProjector) {
    throw new Error('Validated administrative route is missing its privacy projector');
  }
  if (result.stream) {
    return attachStreamPolicy(result, route, route.privacyProjector);
  }
  // A null/absent body (e.g. 204 No Content from a delete) has nothing to
  // project — running the projector on it throws (it expects an entity).
  if (result.body === undefined || result.body === null || !isSuccessStatus(result.status)) return result;
  return {
    ...result,
    body: route.privacyProjector(result.body),
  };
}

function attachSelfRoutePolicy(
  result: ConsoleHandlerResult,
  route: ConsoleRouteDefinition,
): ConsoleHandlerResult {
  if (!result.stream) {
    if (!route.privacyProjector || result.body === undefined || result.body === null || !isSuccessStatus(result.status)) return result;
    return {
      ...result,
      body: route.privacyProjector(result.body),
    };
  }
  return attachStreamPolicy(result, route, route.privacyProjector);
}

function attachStreamPolicy(
  result: ConsoleHandlerResult,
  route: ConsoleRouteDefinition,
  projector?: ConsoleRouteDefinition['privacyProjector'],
): ConsoleHandlerResult {
  if (!result.stream) return result;
  if (!projector) {
    return {
      ...result,
      stream: {
        ...result.stream,
        policy: route.streamPolicy,
      },
    };
  }
  return {
    ...result,
    stream: {
      ...result.stream,
      policy: route.streamPolicy,
      projectEvent: projectStreamEvent(projector, route.streamEventProjectors),
    },
  };
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

export function sendConsoleHandlerResult(response: Response, result: ConsoleHandlerResult, request?: ConsoleRequest): void {
  validateResult(result);
  for (const [name, value] of Object.entries(result.headers ?? {})) {
    response.setHeader(name, value);
  }
  for (const cookie of result.cookies ?? []) {
    response.append('Set-Cookie', serializeConsoleCookie(cookie));
  }
  if (result.redirectTo) {
    response.location(result.redirectTo);
  }
  if (result.stream) {
    void sendConsoleSseStream(response, result.stream.events, result.stream.init, {
      request,
      policy: result.stream.policy,
      projectEvent: result.stream.projectEvent,
      revalidate: result.stream.revalidate,
      reportStreamError: result.stream.reportStreamError,
    })
      .catch(() => {
        if (!response.writableEnded) response.end();
      });
    return;
  }
  if (result.body === undefined) {
    response.status(result.status).end();
    return;
  }
  // A browser navigation that lands on an error (e.g. a stale /auth/step-up link)
  // gets a clean HTML page instead of raw problem JSON. XHR/SPA/API clients send
  // Accept: application/json (or */*) and keep the JSON body unchanged.
  if (result.status >= 400 && request && requestPrefersHtml(request)) {
    const problem = asProblemBody(result.body);
    if (problem) {
      const styleNonce = randomBytes(16).toString('base64url');
      response.setHeader('Content-Security-Policy', buildContentSecurityPolicy(styleNonce));
      response.status(result.status).type('text/html')
        .send(renderAuthErrorPage(result.status, problem.code, problem.detail, '/ui', styleNonce));
      return;
    }
  }
  // Handler-returned error bodies are lifted into RFC 9457 problem documents
  // here — one enforcement point for every module, present and future — so
  // API clients get the contract's `application/problem+json` with a typed
  // `type` URI and an `instance` correlation id, matching the middleware
  // errors. `code`/`title`/`detail` and extension members (e.g. `issues`)
  // pass through unchanged. Requires the request-context middleware for the
  // correlation id; without it (bare test harnesses) the body ships as-is.
  if (result.status >= 400) {
    const problem = problemInputFromHandlerBody(result.body, result.status);
    const correlationId = request?.consoleContext?.correlationId;
    if (problem && correlationId) {
      sendProblemResponse(response, problem, correlationId);
      return;
    }
  }
  response.status(result.status).json(result.body);
}

function asProblemBody(body: unknown): { code: string; detail: string } | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code : undefined;
  const detail = typeof record.detail === 'string' ? record.detail : undefined;
  return code ? { code, detail: detail ?? '' } : null;
}

function projectStreamEvent(
  projector: NonNullable<ConsoleRouteDefinition['privacyProjector']>,
  eventProjectors: ConsoleRouteDefinition['streamEventProjectors'] = {},
): (event: ConsoleSseEvent) => ConsoleSseEvent {
  return event => {
    if (event.data === undefined || event.event === 'error') return event;
    const selectedProjector = eventProjectors[event.event] ?? projector;
    return {
      ...event,
      data: selectedProjector(event.data),
    };
  };
}

function validateResult(result: ConsoleHandlerResult): void {
  if (!Number.isInteger(result.status) || result.status < 100 || result.status > 599) {
    throw new Error('Console route handler returned an invalid HTTP status');
  }
  if (result.cookies && !Array.isArray(result.cookies)) {
    throw new Error('Console route handler returned invalid cookie directives');
  }
  if (result.stream && (result.status !== 200 || result.body !== undefined || result.redirectTo !== undefined)) {
    throw new Error('Console route handler returned an invalid SSE result');
  }
  validateHeaders(result.headers);
  validateConsoleCookieDirectives(result.cookies);
  validateRedirect(result);
}

function validateHeaders(headers: ConsoleHandlerResult['headers']): void {
  if (headers === undefined) return;
  if (typeof headers !== 'object' || Array.isArray(headers)) {
    throw new TypeError('Console route handler returned invalid headers');
  }
  for (const [name, value] of Object.entries(headers)) {
    if (!ALLOWED_HANDLER_HEADERS.has(name as keyof ConsoleResponseHeaders) || !isPrintableAsciiHeaderValue(value)) {
      throw new Error('Console route handler returned invalid headers');
    }
  }
}

function isPrintableAsciiHeaderValue(value: string): boolean {
  return typeof value === 'string' && /^[\t\x20-\x7E]*$/.test(value);
}

function validateRedirect(result: ConsoleHandlerResult): void {
  if (result.redirectTo !== undefined) {
    if (typeof result.redirectTo !== 'string' || result.redirectTo.trim() === '') {
      throw new Error('Console route handler returned an invalid redirect target');
    }
    if (/[\r\n]/.test(result.redirectTo)) {
      throw new Error('Console route handler returned an invalid redirect target');
    }
    if (result.status < 300 || result.status > 399) {
      throw new Error('Console route handler returned a redirect target with a non-redirect status');
    }
  }
}
