import { AsyncLocalStorage } from 'node:async_hooks';
import type { MCPResponse } from '../../strategies/ElementActivationStrategy.js';
import { logger } from '../../../utils/logger.js';
import { storedPolicyGuidance } from './RetiredTools.js';
import { getMcpAqlReadTool } from '../../../config/env.js';
import { getDollhouseMcpServerNames } from '../../../config/mcpServerNames.js';
import type { IElementMetadata } from '../../../types/elements/IElement.js';
import type { ActiveElement } from './ElementPolicies.js';
import { blocksDeactivation } from './RecoveryRequest.js';
import { classifyTool, evaluateCliToolPolicy } from './ToolClassification.js';

// One collection per request or restore. Nested ensembles and their member
// managers can preflight the same policy more than once before publication.
type NoticeScope = { lines?: Map<string, string> };
const notices = new AsyncLocalStorage<NoticeScope>();

async function runInNoticeScope<T>(run: () => Promise<T>, lines = new Map<string, string>()): Promise<T> {
  const scope: NoticeScope = { lines };
  try {
    return await notices.run(scope, run);
  } finally {
    // Detached callbacks inherit the scope object. Release its collection
    // even on failure so later activations start their own graph.
    delete scope.lines;
  }
}

export function inActivationGraph<T>(run: () => Promise<T>): Promise<T> {
  return notices.getStore()?.lines ? run() : runInNoticeScope(run);
}

export async function activateWithNotices(activate: () => Promise<MCPResponse>): Promise<MCPResponse> {
  const lines = new Map<string, string>();
  const result = await runInNoticeScope(activate, lines);
  // A published ensemble enforces its definition even if a member failed.
  if (!result.activationRecord || !lines.size) return result;
  try {
    const [first, ...rest] = result.content;
    const text = [first.text, ...lines.values()].join('\n');
    return { ...result, content: [{ ...first, text }, ...rest] };
  } catch {
    // A response that cannot be decorated still represents the same activation.
    return result;
  }
}

function operationListGuidance(policy: ActiveElement['metadata']['gatekeeper']): string[] {
  const entries: string[] = [];
  for (const list of ['allow', 'confirm', 'deny'] as const) {
    const names = policy?.[list];
    if (!Array.isArray(names)) continue;
    for (const name of new Set(names)) {
      if (typeof name === 'string' && /[*?]/u.test(name)) entries.push(`${list} ${JSON.stringify(name)}`);
    }
  }
  return entries.length ? [`Operation lists match exact names only. Review ${entries.join(', ')}.`] : [];
}

function flagStoredRules(proposed: ActiveElement[]): void {
  const lines = notices.getStore()?.lines ?? new Map<string, string>();
  for (const element of proposed) {
    try {
      const { type, metadata } = element;
      const name = metadata.name || element.name;
      const key = JSON.stringify([type, name]);
      if (lines.has(key)) continue;
      const guidance = [...storedPolicyGuidance(metadata), ...operationListGuidance(metadata.gatekeeper)];
      if (!guidance.length) continue;
      lines.set(key, type + ' ' + name + ' — ' + guidance.join('\n'));
      logger.warn('[Activation] Stored policy', { elementType: type, name, guidance });
    } catch {
      // Neither advisory formatting nor a failing log sink can veto recovery.
    }
  }
}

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

/** A member's own removal cannot release policy retained by its owning ensemble. */
export function assertSnapshotRecovery({ type, name }: Pick<ActiveElement, 'type' | 'name'>, proposed: ActiveElement[]): void {
  const reject = (operation: string): never => {
    throw new ActivationRecoveryError(`Cannot activate ${type} '${name}'. Gatekeeper policy blocks recovery via ${operation}. Review operation, scope and external deny rules.`);
  };
  if (proposed.some(element => element.metadata.gatekeeper?.deny?.includes('get_active_elements'))) reject('get_active_elements');
  if (proposed.some(element => blocksDeactivation(element.metadata.gatekeeper, type))) reject('deactivate_element');
  if (proposed.some(element => element.metadata.gatekeeper?.externalRestrictions)) {
    const removal = { operation: 'deactivate_element', element_type: type, params: { element_name: name } };
    const endpoint = getMcpAqlReadTool();
    for (const server of getDollhouseMcpServerNames()) {
      const tool = `mcp__${server}__${endpoint}`;
      if (!classifyTool(tool, { operation: 'get_active_elements' }).gatekeeperEssential) reject('get_active_elements');
      if (evaluateCliToolPolicy(tool, removal, proposed, 'activation').behavior === 'deny') reject(removal.operation);
    }
  }
  flagStoredRules(proposed);
}
