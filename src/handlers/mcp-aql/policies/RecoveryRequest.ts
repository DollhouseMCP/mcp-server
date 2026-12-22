import { getMcpAqlReadTool } from '../../../config/env.js';
import { normalizeMcpToolName } from '../../../security/IntegrationRequestEnvelope.js';
import { ElementType, normalizeMCPAQLElementType } from '../types.js';
import type { ElementGatekeeperPolicy } from '../GatekeeperTypes.js';
import { blocksElementType, type ActiveElement } from './ElementPolicies.js';

const types = new Set<string>(Object.values(ElementType));
const envelopeKeys = ['operation', 'element_type', 'params'];

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function hasOnlyKeys(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every(key => allowed.includes(key));
}

/** A batch takes precedence at dispatch, even if it also claims a top-level operation. */
export function isSingleOperation(input: Record<string, unknown>): boolean {
  return hasOnlyKeys(input, envelopeKeys) && Object.hasOwn(input, 'operation')
    && (!Object.hasOwn(input, 'params') || isRecord(input.params));
}

/** Only the summary is essential. Instruction reads stay subject to #3479. */
export function isActiveSummary(endpoint: string, input: Record<string, unknown>): boolean {
  if (endpoint !== getMcpAqlReadTool() || input.operation !== 'get_active_elements' || !isSingleOperation(input)) return false;
  const params = input.params ?? {};
  if (!hasOnlyKeys(params, ['element_type', 'include_instructions'])) return false;
  if (Object.hasOwn(params, 'include_instructions') && params.include_instructions !== false) return false;
  return validType(input, params, true);
}

function validType(input: Record<string, unknown>, params: Record<string, unknown>, optional: boolean): boolean {
  if (Object.hasOwn(input, 'element_type') && Object.hasOwn(params, 'element_type')) return false;
  const type = Object.hasOwn(input, 'element_type') ? input.element_type : params.element_type;
  return (optional && type === undefined) || (typeof type === 'string' && types.has(type));
}

export function blocksDeactivation(policy: ElementGatekeeperPolicy | undefined, type: string): boolean {
  return Boolean(policy && (policy.deny?.includes('deactivate_element') || blocksElementType(policy, type)));
}

function hasAllowlist(element: ActiveElement): boolean {
  return !element.executionIdentity && Boolean(element.metadata.gatekeeper?.externalRestrictions?.allowPatterns?.length);
}

/** Match a definition reference to a resolved contributor in this same policy snapshot. */
function ownsMemberAllowlist(owner: ActiveElement, elements: ActiveElement[]): boolean {
  const members = owner.metadata.elements;
  if (owner.type !== 'ensemble' || !Array.isArray(members)) return false;
  return members.some(member => {
    if (typeof member?.element_type !== 'string' || typeof member?.element_name !== 'string') return false;
    const type = normalizeMCPAQLElementType(member.element_type);
    const name = member.element_name.normalize('NFC').trim();
    return elements.some(element => element.type === type && element.name === name && hasAllowlist(element));
  });
}

function isActiveRestrictor(input: Record<string, unknown>, elements: ActiveElement[]): boolean {
  const params = input.params;
  if (!hasOnlyKeys(params, ['element_type', 'element_name']) || !validType(input, params, false)) return false;
  const name = params.element_name;
  const type = input.element_type ?? params.element_type;
  if (typeof type !== 'string' || typeof name !== 'string' || name.length === 0 || name !== name.trim()) return false;
  if (elements.some(element => blocksDeactivation(element.metadata.gatekeeper, type))) return false;
  return elements.some(element => element.type === type && element.name === name &&
    (hasAllowlist(element) || ownsMemberAllowlist(element, elements)));
}

/**
 * A missing external allow is recoverable only for the current session. Never
 * export these as unconditional essentials or override explicit denies, human
 * approval, ownership, or the server's independent operation authorization.
 */
export function isAllowlistRecovery(tool: string, input: Record<string, unknown>, elements: ActiveElement[]): boolean {
  const endpoint = normalizeMcpToolName(tool);
  if (!tool.startsWith('mcp__') || endpoint !== getMcpAqlReadTool() || !isSingleOperation(input)) return false;
  switch (input.operation) {
    case 'get_active_elements': return isActiveSummary(endpoint, input);
    case 'get_permission_authority':
    case 'get_effective_cli_policies':
      return !Object.hasOwn(input, 'element_type') && hasOnlyKeys(input.params ?? {}, []);
    case 'deactivate_element': return isActiveRestrictor(input, elements);
    default: return false;
  }
}
