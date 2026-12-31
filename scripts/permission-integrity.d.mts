export interface IntegritySummary {
  model: string | null;
  effort: string | null;
  reqs: number;
  atis: string | null;
  zero_think_pct: number | null;
  med_tt: number | null;
  tps: number | null;
  warm_ttft: number | null;
  parallel_pct: number | null;
  anomalies: string[];
}
export function auditTranscript(path: string): Promise<IntegritySummary | null>;
export function latestCompactBoundary(path: string, sessionId: string): Promise<string | null>;
export function collectIntegrity(platform: string, context: unknown, stateDir?: string,
  deliver?: { expired: boolean; send(report: unknown): void }): Promise<{
  provider: 'anthropic' | 'openai' | 'unknown';
  reqs: number;
  anomalies: string[];
} | null>;
