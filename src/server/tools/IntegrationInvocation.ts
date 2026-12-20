import { integrationEndpoint } from '../../handlers/mcp-aql/IntegrationManagementOperations.js';
import { defaultMcpAqlEntryPoint } from '../../security/IntegrationEntryPoint.js';
import { getMcpAqlEndpointMode } from '../../config/env.js';
import type { IntegrationOperationDetails, IntegrationOperationCatalogResult } from '../../web-console/modules/integrations/IntegrationOperationCatalog.js';

export type IntegrationInvocation = { readonly endpoint: 'mcp_aql_execute' | 'mcp_aql'; readonly operation: 'integration_request'; readonly params: Record<string, unknown> };

/** Decorate only the transient tool response; the catalog and stored skills stay mode-neutral. */
export function describeIntegrationInvocation(details: IntegrationOperationDetails): IntegrationOperationDetails & {
  readonly gatewayRequest: IntegrationOperationDetails['gatewayRequest'] & { readonly invocation: IntegrationInvocation };
} {
  const request = details.gatewayRequest;
  const params = { provider: request.provider, method: request.method, path: request.pathTemplate };
  const invocation: IntegrationInvocation = { endpoint: defaultMcpAqlEntryPoint(), operation: 'integration_request', params };
  return { ...details, gatewayRequest: { ...request, invocation } };
}

export function integrationCallGuidance(operation: string): string {
  const action = integrationEndpoint(operation).toLowerCase();
  const endpoint = getMcpAqlEndpointMode() === 'single' ? 'mcp_aql' : `mcp_aql_${action}`;
  return `${endpoint} / ${operation}`;
}

export function formatIntegrationGuidance(message: string): string {
  return message.replaceAll(/(?:mcp_aql_(?:read|create|update|execute) \/ )?\b(integration_request|(?:create|update)_integration_(?:skill|spec)|(?:list|describe)_integration_operations?|get_element)\b/gu,
    (_match, operation: string) => integrationCallGuidance(operation));
}


export function integrationDescribeToolDescription(): string {
  const prefix = 'Describe one OpenAPI-derived integration operation and call';
  const endpoint = defaultMcpAqlEntryPoint();
  return `${prefix} ${endpoint} with operation integration_request and params containing provider, method, path and optional query/body.`;
}

export function describeIntegrationSkillStatus(result: IntegrationOperationCatalogResult): IntegrationOperationCatalogResult {
  if (!result.skillStatus) return result;
  return { ...result, skillStatus: result.skillStatus.map(skill => {
    if (!skill.guidance) return skill;
    return { ...skill, guidance: formatIntegrationGuidance(skill.guidance) };
  }) };
}
