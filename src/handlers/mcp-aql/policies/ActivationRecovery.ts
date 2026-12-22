import { getMcpAqlReadTool } from '../../../config/env.js';
import { getDollhouseMcpServerNames } from '../../../config/mcpServerNames.js';
import type { IElementMetadata } from '../../../types/elements/IElement.js';
import { matchesPattern } from '../../../utils/patternMatcher.js';
import type { ActiveElement } from './ElementPolicies.js';
import { blocksDeactivation } from './RecoveryRequest.js';
import { evaluateCliToolPolicy } from './ToolClassification.js';

export class ActivationRecoveryError extends Error {
  override readonly name = 'ActivationRecoveryError';
}

/**
 * Check the resolved policy before publishing an activation or restoring it.
 * A confirmation is a viable human recovery path. A deny is not. Never add
 * the shared READ endpoint to an element's allowlist.
 */
export function assertActivationRecovery(type: string, metadata: Pick<IElementMetadata, 'name' | 'gatekeeper'>): void {
  const { name, gatekeeper } = metadata;
  if (!gatekeeper) return;
  assertSnapshotRecovery({ type, name }, [{ type, name, metadata: { name, gatekeeper } }]);
}

// Limit migration checks to the retired tool surface. A new operation may
// share a name with an unrelated CLI tool and must not invalidate its rules.
const DISCRETE_TOOLS = [
  'import_persona', 'list_elements', 'activate_element', 'get_active_elements',
  'deactivate_element', 'get_element_details', 'reload_elements', 'render_template',
  'execute_agent', 'create_element', 'edit_element', 'validate_element', 'delete_element',
  'record_agent_step', 'complete_agent_goal', 'get_agent_state', 'continue_agent_execution',
  'browse_collection', 'search_collection', 'search_collection_enhanced', 'get_collection_content',
  'install_collection_content', 'submit_collection_content', 'get_collection_cache_health',
  'portfolio_status', 'init_portfolio', 'portfolio_config', 'sync_portfolio', 'search_portfolio',
  'search_all', 'setup_github_auth', 'check_github_auth', 'clear_github_auth', 'configure_oauth',
  'oauth_helper_status', 'dollhouse_config', 'portfolio_element_manager', 'find_similar_elements',
  'get_element_relationships', 'search_by_verb', 'get_relationship_stats', 'get_build_info',
  'integration_request', 'list_operations', 'describe_operation', 'ingest_openapi_spec',
  'regenerate_integration_skill',
];

function isDiscreteRestriction(pattern: string): boolean {
  const [tool] = pattern.toLowerCase().split(':', 1);
  if (!tool.startsWith('mcp__')) {
    // The inner integration request and its scoped targets are still enforced.
    return tool !== 'integration_request' && DISCRETE_TOOLS.includes(tool);
  }
  const separator = tool.lastIndexOf('__');
  if (separator <= 3) return false;
  const server = tool.slice(5, separator);
  const name = tool.slice(separator + 2);
  // Broad server patterns still apply to shared tools. Check narrow globs
  // such as mcp__*__delete_* as well as exact removed names.
  if (matchesPattern('mcp_aql', name) || !getDollhouseMcpServerNames().some(id => matchesPattern(id, server))) return false;
  return DISCRETE_TOOLS.some(retired => matchesPattern(retired, name));
}

function checkToolRestrictions(element: ActiveElement): void {
  const external = element.metadata.gatekeeper?.externalRestrictions;
  if (!external) return;
  for (const key of ['allowPatterns', 'denyPatterns', 'confirmPatterns'] as const) {
    if (external[key]?.some(isDiscreteRestriction)) {
      throw new ActivationRecoveryError(
        `Cannot activate ${element.type} '${element.name}'. externalRestrictions.${key} names a removed discrete tool. Review docs/guides/migration-from-legacy-tools.md`,
      );
    }
  }
}

/** A member's own removal cannot release policy retained by its owning ensemble. */
export function assertSnapshotRecovery({ type, name }: Pick<ActiveElement, 'type' | 'name'>, proposed: ActiveElement[]): void {
  proposed.forEach(checkToolRestrictions);
  const reject = (operation: string): never => {
    throw new ActivationRecoveryError(`Cannot activate ${type} '${name}'. Gatekeeper policy blocks recovery via ${operation}. Review operation, scope and external deny rules.`);
  };
  if (proposed.some(element => element.metadata.gatekeeper?.deny?.includes('get_active_elements'))) reject('get_active_elements');
  if (proposed.some(element => blocksDeactivation(element.metadata.gatekeeper, type))) reject('deactivate_element');
  if (!proposed.some(element => element.metadata.gatekeeper?.externalRestrictions)) return;

  const removal = { operation: 'deactivate_element', element_type: type, params: { element_name: name } };
  const summary = { operation: 'get_active_elements' };
  const endpoint = getMcpAqlReadTool();
  for (const server of getDollhouseMcpServerNames()) {
    const tool = `mcp__${server}__${endpoint}`;
    for (const request of [removal, summary]) {
      if (evaluateCliToolPolicy(tool, request, proposed).behavior === 'deny') reject(request.operation);
    }
  }
}
