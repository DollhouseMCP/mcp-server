/** A compact reminder for clients that have lost active instructions to compaction. */
export interface ActiveElementSummary {
  type: string;
  name: string;
}

const RECOVERY_HINT = 'Recover instructions with { operation: "get_active_elements", params: { include_instructions: true } }.';
const DISCRETE_HINT = 'Recover instructions with get_active_elements({ include_instructions: true }).';
const MAX_SUMMARY = 190;
const MAX_NAME = 40;

function preview(name: string): string {
  return name.length > MAX_NAME ? name.slice(0, MAX_NAME - 1) + '…' : name;
}

function prioritizedNames(activeElements: ActiveElementSummary[]): Map<string, string[]> {
  const byType = new Map<string, string[]>([['ensemble', []], ['persona', []]]);
  for (const { type, name } of activeElements) {
    const names = byType.get(type) ?? [];
    if (names.length < 3) names.push(preview(name));
    byType.set(type, names);
  }
  return byType;
}

/** Reserve space for ensembles and personas even when a session has a long history. */
export function generatePrescriptiveDigest(
  activeElements: ActiveElementSummary[], mode: 'mcpaql' | 'discrete' = 'mcpaql',
): string {
  if (activeElements.length === 0) return '';
  let summary = '';
  let shown = 0;
  for (const [type, names] of prioritizedNames(activeElements)) {
    for (const [index, name] of names.entries()) {
      const separator = summary ? '; ' : '';
      const prefix = index > 0 ? ', ' : `${separator}${type}: `;
      if (summary.length + prefix.length + name.length > MAX_SUMMARY) break;
      summary += prefix + name;
      shown++;
    }
  }
  const omitted = activeElements.length - shown;
  const suffix = omitted ? `; +${omitted} more` : '';
  const hint = mode === 'discrete' ? DISCRETE_HINT : RECOVERY_HINT;
  return `[Active elements: ${summary}${suffix}. ${hint}]`;
}
