import { createServer } from 'node:http';
import { readBody, requestHookPeer, signature, validSignature } from '../../scripts/permission-hook-peer.mjs';
import type { HookEvaluationInput, HookPolicyResult } from './permissionHookSessions.js';

const HANDSHAKE_TIMEOUT_MS = 2000;
// The bridge supports a total network budget up to 20s (15s by default).
// Framing stays short, but policy may perform an uncached ownership lookup;
// do not turn an otherwise timely policy decision into an early HTTP outage.
const POLICY_TIMEOUT_MS = 20000;

export interface CompactRecovery {
  policyRevision: string;
  additionalContext: string;
}

type Evaluate = (input: HookEvaluationInput) => Promise<HookPolicyResult>;
type Recover = (session: string) => Promise<CompactRecovery>;

function dispatch(path: string, payload: unknown, evaluate: Evaluate, recover?: Recover) {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    if (path === '/evaluate' && 'tool_name' in payload && typeof payload.tool_name === 'string') {
      return evaluate(payload as HookEvaluationInput);
    }
    if (path === '/compact' && recover && Object.keys(payload).length === 1 &&
        'compactSession' in payload && typeof payload.compactSession === 'string') {
      return recover(payload.compactSession);
    }
  }
  throw new Error('Invalid hook peer input');
}

export async function startHookPeer(key: string, evaluate: Evaluate, recover?: Recover) {
  let active = true;
  const used = new Map<string, number>();
  const server = createServer(async (req, res) => {
    try {
      const nonce = req.headers['x-hook-nonce'];
      const body = await readBody(req);
      if (!active || req.method !== 'POST' || (req.url !== '/evaluate' && req.url !== '/compact') || typeof nonce !== 'string' ||
          !/^\d{13}\.[a-f0-9-]{36}$/u.test(nonce) || Math.abs(Date.now() - Number(nonce.split('.')[0])) > HANDSHAKE_TIMEOUT_MS * 2 ||
          used.has(nonce) || !validSignature(key, nonce, body, req.headers['x-hook-signature'])) {
        res.writeHead(401); res.end(); return;
      }
      for (const [entry, timestamp] of used) if (timestamp < Date.now() - 10000) used.delete(entry);
      if (used.size >= 512) { res.writeHead(429); res.end(); return; }
      used.set(nonce, Date.now());
      const response = JSON.stringify(await dispatch(req.url, JSON.parse(body), evaluate, recover));
      if (!active || res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Hook-Signature': signature(key, nonce, response) });
      res.end(response);
    } catch {
      if (!res.destroyed && !res.headersSent) { res.writeHead(503); res.end(); }
    }
  });
  server.requestTimeout = HANDSHAKE_TIMEOUT_MS;
  server.headersTimeout = HANDSHAKE_TIMEOUT_MS;
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  server.unref();
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Hook peer did not bind loopback');
  return { port: address.port, close: async () => {
    active = false; server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } };
}
function isHookPolicyResult(value: unknown): value is HookPolicyResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if ('decision' in value) return ['allow', 'deny', 'ask'].includes(String(value.decision)) &&
    (!('reason' in value) || typeof value.reason === 'string');
  return 'status' in value && value.status === 'outage' && 'code' in value &&
    typeof value.code === 'string' && /^[a-z_]{1,64}$/u.test(value.code);
}
export async function evaluateHookPeer(port: number, key: string, input: HookEvaluationInput, signal?: AbortSignal): Promise<HookPolicyResult> {
  const response = await requestHookPeer(port, key, '/evaluate', input, signal, POLICY_TIMEOUT_MS);
  if (!isHookPolicyResult(response)) throw new Error('Invalid hook peer result');
  return response;
}
