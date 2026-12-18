import { ConnectError } from './errors.js';
/** Bounded same-origin HTTPS transport. Responses and credentials never enter errors. */
export function connectOrigin(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ConnectError('Use a valid HTTPS server URL.'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/' || /[\s\\'"<>]/u.test(raw)) throw new ConnectError('Use an HTTPS origin without credentials, path, query or fragment.');
  return url.origin;
}

export function sameOriginUrl(raw: unknown, origin: string): string {
  if (typeof raw !== 'string') throw new ConnectError('The server did not provide valid OAuth metadata.');
  const url = new URL(raw);
  if (url.origin !== origin || url.username || url.password || url.hash || url.search) throw new ConnectError('OAuth metadata must stay on the selected server origin.');
  return url.href;
}

export async function connectJson(url: string, init: RequestInit = {}, fetchFn: typeof fetch = fetch): Promise<Record<string, unknown>> {
  const response = await fetchFn(url, { ...init, redirect: 'error', signal: init.signal ?? AbortSignal.timeout(10_000) });
  if (!response.ok) throw new ConnectError('The server refused the setup request.');
  return readConnectResponse(response);
}
export async function readConnectResponse(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new ConnectError('The server returned an empty setup response.');
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    const readNext = async (): Promise<void> => {
      const part = await reader.read(); if (part.done) return;
      size += part.value.length;
      if (size > 65_536) throw new ConnectError('The setup response exceeded its size limit.');
      chunks.push(part.value);
      await readNext();
    };
    await readNext();
  } finally { await reader.cancel().catch(() => {}); }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ConnectError('The server returned malformed setup data.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ConnectError('The server returned invalid setup data.');
  return body as Record<string, unknown>;
}
