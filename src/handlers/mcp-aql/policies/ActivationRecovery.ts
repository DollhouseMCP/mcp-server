import { getDollhouseMcpServerNames } from '../../../config/mcpServerNames.js';
import type { IElementMetadata } from '../../../types/elements/IElement.js';
import { blocksDeactivation } from './RecoveryRequest.js';
import { classifyTool, evaluateCliToolPolicy } from './ToolClassification.js';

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
  const reject = (operation: string): never => {
    throw new ActivationRecoveryError(`Cannot activate ${type} '${name}'. Gatekeeper policy blocks recovery via ${operation}. Review operation, scope and external deny rules.`);
  };
  if (gatekeeper.deny?.includes('get_active_elements')) reject('get_active_elements');
  if (blocksDeactivation(gatekeeper, type)) reject('deactivate_element');
  if (!gatekeeper.externalRestrictions) return;

  const proposed = [{ type, name, metadata: { name, gatekeeper } }];
  const removal = { operation: 'deactivate_element', element_type: type, params: { element_name: name } };
  for (const server of getDollhouseMcpServerNames()) {
    const tool = `mcp__${server}__mcp_aql_read`;
    if (!classifyTool(tool, { operation: 'get_active_elements' }).gatekeeperEssential) reject('get_active_elements');
    if (evaluateCliToolPolicy(tool, removal, proposed).behavior === 'deny') reject(removal.operation);
  }
}
