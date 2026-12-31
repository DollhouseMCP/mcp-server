import { Router, json, type ErrorRequestHandler } from 'express';
import { normalizeIp } from '../../../auth/embedded-as/rateLimit.js';
import { isLoopbackHost } from '../../../auth/oauth/url.js';
import type { HookStore } from './HookTypes.js';
import { HostedHookService, outage } from './HostedHookService.js';
import type { HookEvaluationInput } from '../../../utils/permissionHookSessions.js';
import { parseModelIntegrity } from '../../../utils/modelIntegrity.js';
import { contextEnvelope } from '../../../security/contextEnvelope.js';

export function createHostedHookRouter(store: HookStore, service: HostedHookService): Router {
  const router = Router();
  router.post('/hooks/v1/evaluate', json({ limit: '256kb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      // req.secure honors only StreamableHttpServer's explicitly trusted proxy
      // chain. An arbitrary Internet X-Forwarded-Proto header grants no TLS.
      const loopback = isLoopbackHost(req.hostname) && isLoopbackHost(normalizeIp(req.ip ?? req.socket.remoteAddress ?? ''));
      if (!req.secure && !loopback) { const r = outage('https_required', 400); res.status(r.status).json(r.body); return; }
      const credential = await store.verify(req.headers.authorization);
      if (!credential || Object.hasOwn(req.query, 'session_id') || Object.hasOwn(req.query, 'sessionId') ||
          ['session_id', 'session-id', 'x-session-id', 'x-dollhouse-session-id', 'mcp-session-id'].some(k => Object.hasOwn(req.headers, k))) {
        const r = outage(); res.status(r.status).json(r.body); return;
      }
      const parsed = parseHostedHookInput(req.body, credential.hostPlatform);
      if (!parsed) { const r = outage('invalid_request', 400); res.status(r.status).json(r.body); return; }
      const report = credential.hostPlatform === 'claude_code' ? parseModelIntegrity(req.body.model_integrity) : undefined;
      const result = await service.evaluate(credential, parsed.input, parsed.native, report);
      res.status(result.status).json(result.body);
    } catch { const r = outage(); res.status(r.status).json(r.body); }
  });
  const errors: ErrorRequestHandler = (_error, _req, res, _next) => {
    const r = outage('invalid_request', 400); res.status(r.status).json(r.body);
  };
  router.use('/hooks/v1/evaluate', errors);
  return router;
}

export function parseHostedHookInput(raw: unknown, platform: string): { native: boolean; input: HookEvaluationInput } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const b = raw as Record<string, unknown>;
  const native = b.hook_event_name === 'PreToolUse' && Object.hasOwn(b, 'tool_input');
  // Native Claude's session_id is unverified host context and is ignored.
  if (native ? platform !== 'claude_code' : Object.hasOwn(b, 'session_id') || Object.hasOwn(b, 'sessionId')) return null;
  if (b.platform !== undefined && b.platform !== platform) return null;
  const tool = b.tool_name, input = native ? b.tool_input : b.input;
  if (typeof tool !== 'string' || !tool.trim() || tool.length > 200 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(tool) ||
      !input || typeof input !== 'object' || Array.isArray(input)) return null;
  const context = contextEnvelope.optional().safeParse(b.context);
  if (!context.success) return null;
  return { native, input: {
    tool_name: tool.normalize('NFC'), input: input as Record<string, unknown>,
    ...(context.data && { context: context.data }),
  } };
}
