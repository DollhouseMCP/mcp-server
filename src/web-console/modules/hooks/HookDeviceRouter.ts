import { Router, json, type ErrorRequestHandler, type Request, type Response } from 'express';
import { normalizeIp } from '../../../auth/embedded-as/rateLimit.js';
import type { IRateLimitStore } from '../../../auth/embedded-as/storage/IRateLimitStore.js';
import { isLoopbackHost } from '../../../auth/oauth/url.js';
import { logger } from '../../../utils/logger.js';
import {
  HOOK_DEVICE_INTERVAL, HOOK_DEVICE_TTL, hashHookDeviceCode, newHookDeviceCode,
  parseHookDeviceOptions, takeHookDeviceQuota, type HookDevicePollResult, type HookDeviceStore,
} from './HookDeviceProtocol.js';

const PREFIX = '/api/v1/hooks/device';
const noCache = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

export function createHookDeviceRouter(store: HookDeviceStore, limits: Pick<IRateLimitStore, 'update'>, origin: string) {
  const router = Router();
  const parseJson = json({ limit: '4kb' });

  router.post(PREFIX + '/start', parseJson, deviceRequest('start', limits, async (req, res) => {
    let options;
    try { options = parseHookDeviceOptions(req.body); }
    catch { res.status(400).json({ error: 'INVALID_REQUEST', message: 'Choose valid hook platforms and device options.' }); return; }
    const deviceCode = newHookDeviceCode();
    const hash = hashHookDeviceCode(deviceCode);
    if (!hash) throw new Error('Device code creation failed');
    const userCode = await store.start(hash, { ...options, deviceLabel: options.deviceLabel?.normalize('NFC') ?? null });
    const url = new URL('/ui', origin);
    url.searchParams.set('hook_device', userCode);
    res.status(201).json({ deviceCode, userCode, verificationUrl: url.href, expiresIn: HOOK_DEVICE_TTL, interval: HOOK_DEVICE_INTERVAL });
  }));

  router.post(PREFIX + '/poll', parseJson, deviceRequest('poll', limits, async (req, res) => {
    const hash = hashHookDeviceCode(req.body?.deviceCode);
    const outcome = hash ? await store.poll(hash) : { status: 'expired' as const };
    sendPollResult(res, outcome);
  }));

  const errors: ErrorRequestHandler = (_error, _req, res, _next) => {
    res.set(noCache).status(400).json({ error: 'INVALID_REQUEST', message: 'A valid setup request body is required.' });
  };
  router.use(PREFIX, errors);
  return router;
}

function deviceRequest(operation: 'start' | 'poll', limits: Pick<IRateLimitStore, 'update'>,
  run: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response) => {
    res.set(noCache);
    const ip = normalizeIp(req.ip ?? req.socket.remoteAddress ?? '');
    const loopback = isLoopbackHost(req.hostname) && isLoopbackHost(ip);
    if (!req.secure && !loopback) {
      res.status(400).json({ error: 'HTTPS_REQUIRED', message: 'Hook setup requires HTTPS.' });
      return;
    }
    try {
      const quota = await takeHookDeviceQuota(limits, operation, ip);
      if (!quota.result) {
        res.set('Retry-After', '60').status(429).json({ error: 'RATE_LIMITED', message: 'Too many setup requests.' });
        return;
      }
      await run(req, res);
    } catch {
      logger.error('Hook device request failed', { operation });
      res.status(503).json({ error: 'SETUP_UNAVAILABLE', message: 'Hook setup is temporarily unavailable.' });
    }
  };
}

function sendPollResult(res: Response, result: HookDevicePollResult): void {
  switch (result.status) {
    case 'pending':
      res.status(202).json({ status: 'pending', interval: HOOK_DEVICE_INTERVAL });
      break;
    case 'approved':
      res.status(200).json(result);
      break;
    case 'denied':
      res.status(403).json({ status: 'denied', message: 'Authorization was denied in the browser.' });
      break;
    case 'slow_down':
      res.set('Retry-After', String(HOOK_DEVICE_INTERVAL)).status(429).json({ status: 'slow_down', interval: HOOK_DEVICE_INTERVAL });
      break;
    case 'expired':
      res.status(410).json({ error: 'EXPIRED_OR_CONSUMED', message: 'This hook setup request has expired or already been claimed.' });
      break;
  }
}
