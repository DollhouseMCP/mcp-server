/** Attribution is server-owned metadata, never part of an approved request hash. */

import { getMcpAqlEndpointMode } from '../config/env.js';

export const INTEGRATION_ENTRY_POINTS = ['mcp_aql_execute', 'mcp_aql', 'promoted_tool', 'legacy_tool_args'] as const;
export type IntegrationEntryPoint = typeof INTEGRATION_ENTRY_POINTS[number];
export interface IntegrationInvocationContext {
  readonly entry_point: IntegrationEntryPoint;
}
export function isIntegrationEntryPoint(value: unknown): value is IntegrationEntryPoint {
  return typeof value === 'string' && (INTEGRATION_ENTRY_POINTS as readonly string[]).includes(value);
}

export function integrationInvocationContext(input: unknown, fallback: IntegrationEntryPoint): IntegrationInvocationContext {
  return { entry_point: input && typeof input === 'object' && 'tool' in input ? 'legacy_tool_args' : fallback };
}


export function defaultMcpAqlEntryPoint(): 'mcp_aql' | 'mcp_aql_execute' {
  return getMcpAqlEndpointMode() === 'single' ? 'mcp_aql' : 'mcp_aql_execute';
}

/** Retry attribution follows the originating endpoint. */
export function integrationRetryGuidance(entryPoint?: IntegrationEntryPoint): string {
  switch (entryPoint) {
    case 'promoted_tool': return 'Retry the original promoted tool with the same arguments.';
    case 'legacy_tool_args': return 'Retry the original endpoint with {tool: "integration_request", args: <same arguments>}.';
    case 'mcp_aql': return 'Retry mcp_aql with operation integration_request and the same params.';
    case 'mcp_aql_execute': return 'Retry mcp_aql_execute with operation integration_request and the same params.';
    default:
      return integrationRetryGuidance(defaultMcpAqlEntryPoint());
  }
}
