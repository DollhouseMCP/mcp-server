export const anomalyKeys = [
  'cache_wipe', 'ttft_cliff', 'thinking_collapse', 'thinking_tps_shift',
  'metadata_drift.model', 'metadata_drift.requested', 'metadata_drift.arm', 'metadata_drift.route',
  'metadata_drift.betas', 'metadata_drift.epoch', 'metadata_drift.signature', 'metadata_drift.speed',
  'metadata_drift.tier', 'metadata_drift.geo', 'metadata_drift.fallback',
] as const;

export interface ModelIntegrity {
  provider: 'anthropic' | 'openai' | 'unknown';
  reqs: number;
  anomalies: (typeof anomalyKeys[number])[];
}

const allowed = new Set<string>(anomalyKeys);
function validKeys(keys: unknown): keys is ModelIntegrity['anomalies'] {
  return Array.isArray(keys) && keys.length > 0 && keys.length <= allowed.size &&
    keys.every(key => typeof key === 'string' && allowed.has(key)) && new Set(keys).size === keys.length;
}

// Allowlist before serialization: never descend into arbitrary nested input.
// Telemetry is untrusted context and must stay out of the policy evaluator.
export function parseModelIntegrity(value: unknown): ModelIntegrity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { provider, reqs, anomalies } = value as Record<string, unknown>;
  if (provider !== 'anthropic' && provider !== 'openai' && provider !== 'unknown') return undefined;
  if (typeof reqs !== 'number' || !Number.isSafeInteger(reqs) || reqs < 0 || reqs > 10_000_000) return undefined;
  if (!validKeys(anomalies) || Object.keys(value).length !== 3) return undefined;
  const report = { provider, reqs, anomalies: [...anomalies] } satisfies ModelIntegrity;
  return Buffer.byteLength(JSON.stringify(report)) <= 512 ? report : undefined;
}

export function integrityFields(value: unknown): { model_integrity?: ModelIntegrity } {
  const report = parseModelIntegrity(value);
  return report ? { model_integrity: report } : {};
}

export function integrityWarning(report?: ModelIntegrity) {
  return report ? { systemMessage: 'Model integrity warning — ' + report.anomalies.join(', ') + '. Permission policy unchanged.' } : {};
}
