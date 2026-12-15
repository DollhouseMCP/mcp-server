/** Existing loader spellings only. Unknown metadata is not a runtime alias. */
export const AGENT_FIELDS = {
  metadata: [
    'name', 'description', 'author', 'version', 'tags', 'created', 'modified', 'gatekeeper',
    'constraints', 'capabilities', 'triggers', 'state', 'actions', 'skills',
    'decisionFramework', 'learningEnabled', 'maxConcurrentGoals', 'ruleEngineConfig',
    'specializations', 'activates', 'tools', 'content', 'instructions', 'successCriteria',
  ],
  aliases: {
    goalRoot: {source: '', target: '', keys: {goals: 'goal'}},
    systemPrompt: {source: '', target: '', keys: {system_prompt: 'systemPrompt'}},
    rootAutonomy: {source: '', target: 'autonomy', keys: {
      riskTolerance: 'riskTolerance', risk_tolerance: 'riskTolerance',
      maxAutonomousSteps: 'maxAutonomousSteps', max_autonomous_steps: 'maxAutonomousSteps', maxSteps: 'maxAutonomousSteps',
    }},
    autonomy: {source: 'autonomy', target: 'autonomy', keys: {
      risk_tolerance: 'riskTolerance', max_autonomous_steps: 'maxAutonomousSteps', maxSteps: 'maxAutonomousSteps',
      requires_approval: 'requiresApproval', auto_approve: 'autoApprove',
    }},
    resilience: {source: 'resilience', target: 'resilience', keys: {
      on_step_limit_reached: 'onStepLimitReached', on_execution_failure: 'onExecutionFailure',
      max_retries: 'maxRetries', max_continuations: 'maxContinuations', retry_backoff: 'retryBackoff', preserve_state: 'preserveState',
    }},
    goal: {source: 'goal', target: 'goal', keys: {success_criteria: 'successCriteria'}},
  },
} as const;

/** Dotted request paths are derived from the same groups used by loader promotion. */
export const AGENT_FIELD_ALIASES: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(
  Object.values(AGENT_FIELDS.aliases).flatMap(group => Object.entries(group.keys).map(([alias, canonical]) => [
    group.source ? `${group.source}.${alias}` : alias,
    group.target ? `${group.target}.${canonical}` : canonical,
  ])),
));

export const AGENT_KNOWN_METADATA_FIELDS: ReadonlySet<string> = new Set([
  ...AGENT_FIELDS.metadata,
  ...Object.entries(AGENT_FIELD_ALIASES).flatMap(([alias, canonical]) => [alias.split('.')[0], canonical.split('.')[0]]),
]);

/** Promote aliases without overwriting an explicitly supplied canonical value. */
function promoteAliasKeys(source: Record<string, unknown>, target: Record<string, unknown>, keys: Readonly<Record<string, string>>): boolean {
  let promoted = false;
  for (const [alias, canonical] of Object.entries(keys)) {
    if (Object.hasOwn(source, alias) && source[alias] !== undefined && target[canonical] === undefined) {
      target[canonical] = source[alias];
      promoted = true;
    }
    delete source[alias];
  }
  return promoted;
}

function isAliasBlock(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type AgentAliasGroup = (typeof AGENT_FIELDS.aliases)[keyof typeof AGENT_FIELDS.aliases];

function normalizeAgentAliasGroup(metadata: Record<string, unknown>, group: AgentAliasGroup): boolean {
  const sourceValue = group.source ? metadata[group.source] : metadata;
  if (!isAliasBlock(sourceValue)) return false;
  const source = group.source ? {...sourceValue} : metadata;
  if (group.source) metadata[group.source] = source;
  if (!Object.keys(group.keys).some(key => Object.hasOwn(source, key) && source[key] !== undefined)) return false;
  let target = source;
  if (group.target !== group.source) {
    const targetValue = metadata[group.target];
    if (targetValue != null && !isAliasBlock(targetValue)) return false;
    target = {...targetValue as Record<string, unknown> | undefined};
    metadata[group.target] = target;
  }
  return promoteAliasKeys(source, target, group.keys);
}

/**
 * Normalize every group in loader order. Call on the incoming patch before merging
 * stored values. Copy nested blocks so raw request validation still sees all spellings.
 * Returns the groups that promoted a value, for loader migration diagnostics.
 */
export function normalizeAgentAliases(metadata: Record<string, unknown>): string[] {
  const promoted: string[] = [];
  for (const [name, group] of Object.entries(AGENT_FIELDS.aliases)) {
    if (normalizeAgentAliasGroup(metadata, group)) promoted.push(name);
  }
  return promoted;
}
