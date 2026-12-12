import { execFile } from 'node:child_process';
import { request } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { stderr } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { validateHookProfile, validateRemoteHookEndpoint } from '../../scripts/permission-hook-profile.mjs';
import { type HookPlatform } from './hookPlatforms.js';

export const DEFAULT_HOOK_ORIGIN = 'https://mcp.dollhousemcp.com';
const USER_CODE = /^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/u;
const DEVICE_CODE = /^[A-Za-z0-9_-]{43}$/u;

export class HookCliError extends Error {}

export function getSetupOrigin(raw: string) {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.username && !url.password && url.href === url.origin + '/') return url.origin;
  } catch { /* URL parser errors can include the submitted string. */ }
  throw new HookCliError('Use an HTTPS origin for --endpoint, for example https://mcp.dollhousemcp.com.');
}

interface DeviceResponse {
  status: number;
  retryAfter?: string;
  body?: unknown;
}

function post(origin: string, route: 'start' | 'poll', body: object) {
  const encoded = JSON.stringify(body);
  return new Promise<DeviceResponse>((resolve, reject) => {
    const req = request(origin + '/api/v1/hooks/device/' + route, {
      method: 'POST', agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(12_000),
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded), Accept: 'application/json' },
    }, response => { void readDeviceResponse(response).then(resolve, reject); });
    req.once('error', reject);
    req.end(encoded);
  }).catch(() => {
    throw new HookCliError('Could not reach the Hook Setup API over verified HTTPS. Check the endpoint and try again.');
  });
}

async function readDeviceResponse(response: IncomingMessage): Promise<DeviceResponse> {
  const status = response.statusCode ?? 0;
  const retryAfter = response.headers['retry-after'];
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > 32_768) throw new Error('Hook setup response exceeds its size limit');
    if (status === 200 || status === 201) chunks.push(chunk);
  }
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown : undefined;
  return { status, retryAfter, body };
}

interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresIn: number;
  interval: number;
}

function safeStart(value: DeviceStart, origin: string): DeviceStart {
  if (!value || typeof value.deviceCode !== 'string' || typeof value.userCode !== 'string' ||
      !DEVICE_CODE.test(value.deviceCode) || value.deviceCode.length !== 43 ||
      !USER_CODE.test(value.userCode) || value.userCode.length !== 9 ||
      value.verificationUrl !== origin + '/ui?hook_device=' + value.userCode ||
      !Number.isInteger(value.expiresIn) || value.expiresIn < 1 || value.expiresIn > 600 ||
      !Number.isInteger(value.interval) || value.interval < 1 || value.interval > 60) {
    throw new HookCliError('The server returned an invalid hook setup request.');
  }
  return value;
}

function openVerificationUrl(url: string) {
  const [command, args] = process.platform === 'win32'
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  execFile(command, args, { timeout: 10_000, windowsHide: true }, error => {
    if (error) stderr.write('\nOpen the verification URL above in your browser.\n');
  });
}

interface HandoffEntry {
  platform: HookPlatform;
  installationId: string;
  endpoint: string;
  token: string;
  expiresAt: string;
  highRiskOnly: boolean;
}
interface SetupRequest {
  platforms: HookPlatform[];
  deviceLabel: string;
  highRiskOnly: boolean;
}

function readInstallations(raw: unknown, origin: string, options: SetupRequest) {
  if (!raw || typeof raw !== 'object' || !('status' in raw) || raw.status !== 'approved' ||
      !('installations' in raw) || !Array.isArray(raw.installations) || raw.installations.length !== options.platforms.length) {
    throw new HookCliError('The server returned an incomplete hook setup response.');
  }
  const expected = new Set(options.platforms);
  const installationIds = new Set<string>();
  return (raw.installations as HandoffEntry[]).map(entry => {
    const profile = validateHookProfile({ version: 1, mode: 'remote', endpoint: entry?.endpoint,
      token: entry?.token, installationId: entry?.installationId });
    const expiresAt = Date.parse(entry.expiresAt);
    if (!expected.delete(entry.platform) || entry.highRiskOnly !== options.highRiskOnly ||
        installationIds.has(profile.installationId.toLowerCase()) ||
        validateRemoteHookEndpoint(entry.endpoint) !== origin + '/hooks/v1/evaluate' ||
        Number.isNaN(expiresAt) || expiresAt <= Date.now()) {
      throw new HookCliError('The server returned an invalid hook installation.');
    }
    installationIds.add(profile.installationId.toLowerCase());
    return { platform: entry.platform, profile, highRiskOnly: entry.highRiskOnly };
  });
}

async function pollDevice(origin: string, start: DeviceStart) {
  const deadline = Date.now() + start.expiresIn * 1_000;
  let interval = start.interval;
  while (Date.now() + interval * 1_000 < deadline) {
    await delay(interval * 1_000);
    const response = await post(origin, 'poll', { deviceCode: start.deviceCode }).catch(() => null);
    if (!response || response.status === 503) {
      interval = Math.min(30, interval * 2);
      continue;
    }
    if (response.status === 200) return response.body;
    if (response.status === 403) throw new HookCliError('Authorization was denied in the browser.');
    if (response.status === 410) break;
    if (response.status === 429) interval = nextPollInterval(response, interval);
    else if (response.status !== 202) throw new HookCliError('Hook setup is temporarily unavailable. Run setup again.');
  }
  throw new HookCliError('This setup request expired or was already claimed. Run setup again.');
}

function nextPollInterval(response: DeviceResponse, interval: number) {
  const retry = Number(response.retryAfter);
  return Math.min(60, Math.max(interval + 3, Number.isFinite(retry) ? retry : 0));
}

export async function authorizeHookDevice(origin: string, options: SetupRequest, openBrowser: boolean) {
  const response = await post(origin, 'start', options);
  if (response.status !== 201) throw new HookCliError('Could not start hook setup. Check the endpoint and try again.');
  const start = safeStart(response.body as DeviceStart, origin);
  stderr.write(`Setup code  ${start.userCode}\nOpen        ${start.verificationUrl}\nWaiting for browser approval…\n`);
  if (openBrowser) openVerificationUrl(start.verificationUrl);
  const frames = ['⠋', '⠙', '⠹', '⠸'];
  let frame = 0;
  const spinner = stderr.isTTY ? setInterval(() => {
    stderr.write(`\r${frames[frame++ % frames.length]} Waiting for browser approval…`);
  }, 100) : undefined;
  try {
    return readInstallations(await pollDevice(origin, start), origin, options);
  } finally {
    clearInterval(spinner);
    if (stderr.isTTY) stderr.write('\r\x1b[2K');
  }
}
