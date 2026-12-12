import { DETERMINISTIC_GATEKEEPER, type Module } from './model.js';
import type { EntitlementDenyDecision, QuotaResource } from './EntitlementEnforcer.js';

/**
 * Typed hosted entitlement / quota denial.
 *
 * Thrown by the element write admission port (and route-level entitlement
 * checks) before any side effect is committed. Transports map it to their own
 * wire format: the web console responds with HTTP 402/403/503 and the
 * Streamable HTTP MCP runtime responds with a JSON-RPC error carrying the same
 * structured payload. It lives in `src/billing` so no transport has to import
 * another transport's middleware to recognise it.
 */
export class EntitlementDeniedError extends Error {
  constructor(readonly decision: EntitlementDenyDecision) {
    super(decision.payload.error.message);
    this.name = 'EntitlementDeniedError';
  }
}

export function isEntitlementDeniedError(error: unknown): error is EntitlementDeniedError {
  return error instanceof EntitlementDeniedError;
}

/** Fail-closed denial for when billing state or usage cannot be verified. */
export function createEntitlementUnavailableError(
  portalUrl: string,
  module: Module,
  resource: QuotaResource,
  message: string,
): EntitlementDeniedError {
  return new EntitlementDeniedError({
    allowed: false,
    status: 503,
    payload: {
      error: {
        code: 'ENTITLEMENT_UNAVAILABLE',
        module,
        resource,
        limit: null,
        current: null,
        portalUrl,
        message,
      },
    },
    gatekeeper: DETERMINISTIC_GATEKEEPER,
  });
}
