import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, request, type IncomingMessage } from 'node:http';
import type { HookEvaluationInput, HookPolicyResult } from './permissionHookSessions.js';

const MAX_BYTES = 256 * 1024;
const HANDSHAKE_TIMEOUT_MS = 2000;
// The bridge supports a total network budget up to 20s (15s by default).
// Framing stays short, but policy may perform an uncached ownership lookup;
// do not turn an otherwise timely policy decision into an early HTTP outage.
const POLICY_TIMEOUT_MS = 20000;
function signature(key: string, nonce: string, body: string): string {
  return createHmac('sha256', key).update(nonce).update('\n').update(body).digest('base64url');
}
function validSignature(key: string, nonce: string, body: string, supplied: unknown): boolean {
  if (typeof supplied !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(supplied)) return false;
  return timingSafeEqual(Buffer.from(signature(key, nonce, body)), Buffer.from(supplied));
}
async function readBody(message: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of message) {
    const buffer = Buffer.from(chunk as Uint8Array); bytes += buffer.length;
    if (bytes > MAX_BYTES) throw new Error('Oversized hook peer message');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
export async function startHookPeer(key: string, evaluate: (input: HookEvaluationInput) => Promise<HookPolicyResult>) {
  let active = true;
  const used = new Map<string, number>();
  const server = createServer(async (req, res) => {
    try {
      const nonce = req.headers['x-hook-nonce'];
      const body = await readBody(req);
      if (!active || req.method !== 'POST' || req.url !== '/evaluate' || typeof nonce !== 'string' ||
          !/^\d{13}\.[a-f0-9-]{36}$/u.test(nonce) || Math.abs(Date.now() - Number(nonce.split('.')[0])) > HANDSHAKE_TIMEOUT_MS * 2 ||
          used.has(nonce) || !validSignature(key, nonce, body, req.headers['x-hook-signature'])) {
        res.writeHead(401); res.end(); return;
      }
      for (const [entry, timestamp] of used) if (timestamp < Date.now() - 10000) used.delete(entry);
      if (used.size >= 512) { res.writeHead(429); res.end(); return; }
      used.set(nonce, Date.now());
      const payload: unknown = JSON.parse(body);
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
          typeof (payload as HookEvaluationInput).tool_name !== 'string') throw new Error('Invalid hook peer input');
      const response = JSON.stringify(await evaluate(payload as HookEvaluationInput));
      if (!active || res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Hook-Signature': signature(key, nonce, response) });
      res.end(response);
    } catch { if (!res.destroyed) { res.writeHead(503); res.end(); } }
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
  const body = JSON.stringify(input); const nonce = `${Date.now()}.${randomUUID()}`;
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, method: 'POST', path: '/evaluate', signal,
      headers: { 'Content-Type': 'application/json', 'X-Hook-Nonce': nonce, 'X-Hook-Signature': signature(key, nonce, body) } }, async res => {
      try {
        const response = await readBody(res);
        if (res.statusCode !== 200 || !validSignature(key, nonce, response, res.headers['x-hook-signature'])) throw new Error('Unverified hook peer response');
        const result: unknown = JSON.parse(response);
        if (!isHookPolicyResult(result)) throw new Error('Invalid hook peer result');
        resolve(result);
      } catch { reject(new Error('Hook peer evaluation unavailable')); }
    });
    const deadline = setTimeout(() => req.destroy(new Error('Hook peer deadline exceeded')), POLICY_TIMEOUT_MS);
    req.once('close', () => clearTimeout(deadline));
    req.once('error', () => reject(new Error('Hook peer evaluation unavailable')));
    req.end(body);
  });
}
