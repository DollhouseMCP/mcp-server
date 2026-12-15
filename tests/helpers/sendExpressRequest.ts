import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { Express } from 'express';

interface TestExpressRequest {
  readonly method?: string;
  readonly headers?: HeadersInit;
  readonly body?: string | URLSearchParams;
  readonly ip?: string;
}

/** Dispatch a request through Express, including its body parsers, without opening a listener. */
export function sendExpressRequest(app: Express, url: string, options: TestExpressRequest = {}): Promise<Response> {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: options.ip ?? '127.0.0.1' });
  const request = new IncomingMessage(socket);
  request.method = options.method ?? 'GET';
  request.url = url;
  request.complete = true;
  const headers = new Headers(options.headers);
  if (!headers.has('host')) headers.set('host', '127.0.0.1');
  if (options.body !== undefined) {
    const body = Buffer.from(options.body.toString(), 'utf8');
    headers.set('content-length', String(body.length));
    request.push(body);
  }
  request.push(null);
  request.headers = Object.fromEntries(headers);

  return new Promise(resolve => {
    const response = new ServerResponse(request);
    Object.defineProperty(response, 'end', {
      value: (body?: string | Buffer) => {
        const resultHeaders = new Headers();
        for (const [name, value] of Object.entries(response.getHeaders())) {
          if (Array.isArray(value)) {
            value.forEach(item => resultHeaders.append(name, item));
          } else if (typeof value === 'string') {
            resultHeaders.set(name, value);
          } else if (typeof value === 'number') {
            resultHeaders.set(name, value.toString());
          }
        }
        const content = Buffer.isBuffer(body) ? new Uint8Array(body) : body;
        resolve(new Response(content, { status: response.statusCode, headers: resultHeaders }));
        socket.destroy();
        return response;
      },
    });
    app(request, response);
  });
}
