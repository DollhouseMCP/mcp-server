import { createHash } from 'node:crypto';
import { compactHeader, COMPACT_TEXT, MAX_COMPACT_BYTES, validCompactIdentity } from '../../scripts/permission-hook-peer.mjs';
import { getMcpAqlReadTool } from '../config/env.js';
import { getDollhouseMcpServerNames } from '../config/mcpServerNames.js';
import type { RecoveryManifest } from '../handlers/strategies/InstructionRecovery.js';
import { canonicalJSON, containsSecretValue } from '../security/toolRedaction.js';
import type { CompactRecovery } from '../utils/permissionHookPeer.js';
import type { ElementMetadataWithPolicy } from '../handlers/mcp-aql/policies/ElementPolicies.js';
import { evaluateCliToolPolicy } from '../handlers/mcp-aql/policies/ToolClassification.js';
import { ElementMessages } from '../utils/elementMessages.js';

/** A compact reminder for clients that have lost active instructions to compaction. */
export interface ActiveElementSummary {
  type: string;
  name: string;
  metadata?: Partial<ElementMetadataWithPolicy>;
}

const MAX_SUMMARY = 190;
const MAX_DIGEST = 330;
const MAX_NAME = 40;

function recoveryHint(elements: ActiveElementSummary[], restricted = ElementMessages.allowlistRecovery()): string {
  // The report has all policy contributors, including members omitted from the preview.
  const policies = elements.flatMap(({ type, name, metadata }) => {
    const gatekeeper = metadata?.gatekeeper;
    return gatekeeper?.externalRestrictions ? [{ type, name, metadata: { name, gatekeeper } }] : [];
  });
  if (policies.length) {
    const tool = getMcpAqlReadTool();
    const input = { operation: 'get_active_elements', params: { include_instructions: true } };
    // The server cannot tell which host alias was used. Only recommend the
    // instruction read when the CLI policy permits it across known aliases.
    if (getDollhouseMcpServerNames().some(server =>
      evaluateCliToolPolicy(`mcp__${server}__${tool}`, input, policies).behavior === 'deny')) {
      return restricted;
    }
  }
  return COMPACT_TEXT.instructions;
}

function preview(name: string, space: number): string {
  const limit = Math.min(MAX_NAME, space);
  return name.length > limit ? name.slice(0, limit - 1) + '…' : name;
}

// Reserve bytes for Claude's JSON envelope and escaping of the 64 lines.
const MAX_COMPACT_CONTEXT = MAX_COMPACT_BYTES - 256;
const OMITTED = '\n' + COMPACT_TEXT.omitted;

function identityLine({ type, id, version }: RecoveryManifest['elements'][number]): string {
  if (typeof type !== 'string' || typeof id !== 'string' || typeof version !== 'string') {
    throw new TypeError('Unsafe recovery identity');
  }
  const line = `- ${type} id=${id} version=${version}`;
  if (!validCompactIdentity(line) || containsSecretValue(id) || containsSecretValue(version)) {
    throw new Error('Unsafe recovery identity');
  }
  return '\n' + line;
}

/** Policy contributors include inactive members and executing agents. Only
 * the validated active traversal can supply identities to the prompt. */
export function generateCompactRecovery(
  manifest: RecoveryManifest, policies: ActiveElementSummary[],
): CompactRecovery {
  const directive = recoveryHint(policies, COMPACT_TEXT.restricted);
  const rules = policies.map(({ type, name, metadata }) => ({ type, name, gatekeeper: metadata?.gatekeeper }));
  const policyRevision = createHash('sha256').update(canonicalJSON({ rules, manifest, directive })).digest('hex');
  const header = compactHeader(policyRevision);
  let additionalContext = header + directive;
  let truncated = manifest.truncated;
  for (const element of manifest.elements) {
    const line = identityLine(element);
    if (Buffer.byteLength(additionalContext + line + OMITTED) > MAX_COMPACT_CONTEXT) {
      truncated = true;
      break;
    }
    additionalContext += line;
  }
  if (truncated) additionalContext += OMITTED;
  else if (!manifest.elements.length) additionalContext = header + COMPACT_TEXT.empty;
  return { additionalContext, policyRevision };
}

function prioritizedNames(activeElements: ActiveElementSummary[], summaryLimit: number): Map<string, string[]> {
  const byType = new Map<string, string[]>([['ensemble', []], ['persona', []]]);
  for (const { type, name } of activeElements) {
    const names = byType.get(type) ?? [];
    if (names.length < 3) names.push(preview(name, summaryLimit - type.length - 2));
    byType.set(type, names);
  }
  return byType;
}

function summarizeNames(activeElements: ActiveElementSummary[], summaryLimit: number, restricted: boolean) {
  let summary = '';
  let shown = 0;
  const groups = prioritizedNames(activeElements, summaryLimit);
  const persona = groups.get('persona')?.[0];
  const personaSpace = restricted && persona ? '; persona: '.length + persona.length : 0;
  for (const [type, names] of groups) {
    const groupLimit = type === 'ensemble' ? summaryLimit - personaSpace : summaryLimit;
    let label = (summary ? '; ' : '') + type + ': ';
    for (const name of names) {
      if (summary.length + label.length + name.length > groupLimit) break;
      summary += label + name;
      label = ', ';
      shown++;
    }
  }
  return { summary, shown };
}

/** Reserve space for ensembles and personas even when a session has a long history. */
export function generatePrescriptiveDigest(
  activeElements: ActiveElementSummary[],
): string {
  if (activeElements.length === 0) return '';
  const hint = recoveryHint(activeElements);
  const prefix = '[Active elements: ';
  const ending = `. ${hint}]`;
  const reserve = activeElements.length > 1 ? `; +${activeElements.length} more`.length : 0;
  const summaryLimit = Math.min(MAX_SUMMARY, MAX_DIGEST - prefix.length - ending.length - reserve);
  const { summary, shown } = summarizeNames(activeElements, summaryLimit, hint !== COMPACT_TEXT.instructions);
  const omitted = activeElements.length - shown;
  const suffix = omitted ? `; +${omitted} more` : '';
  return prefix + summary + suffix + ending;
}
