import { lookup } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { isPublicIpAddress } from '../../../security/ipAddressClassifier.js';

const MAX_BYTES = 512 * 1024;
const DEADLINE_MS = 5000;

export class GatewayError extends Error {
  constructor(readonly status: 409 | 502 = 502) {
    super(status === 409 ? 'confirmation_not_pending' : 'gateway_unavailable');
  }
}

// Only operator-configured origins are accepted. Allow plaintext development
// traffic to explicit loopback literals, never to a DNS alias for loopback.
export function gatewayOrigin(input: string): string {
  if (!/^https?:\/\/[^/?#@\\\s]+\/?$/u.test(input)) throw new GatewayError();
  const url = new URL(input);
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  const local = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  if (!local && (url.protocol !== 'https:' || (isIP(host) ? !isPublicIpAddress(host) : !host.includes('.')))) {
    throw new GatewayError();
  }
  return url.origin;
}

// Validate the exact addresses supplied to the socket. No second DNS lookup,
// ambient proxy, redirects or connection reuse across accounts.
export const gatewayLookup: LookupFunction = (host, options, callback) => {
  lookup(host, { all: true }, (error, addresses) => {
    if (error || !addresses.length || addresses.some(({ address }) =>
      host === 'localhost' ? !['127.0.0.1', '::1'].includes(address) : !isPublicIpAddress(address))) {
      callback(new GatewayError(), '', 0);
    } else if (options.all) {
      callback(null, addresses);
    } else {
      callback(null, addresses[0].address, addresses[0].family);
    }
  });
};

export function requestGateway(url: URL, headers: Record<string, string>, body?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const fail = () => reject(new GatewayError());
    const req = request(url, {
      method: body ? 'POST' : 'GET', headers, lookup: gatewayLookup, agent: false,
      signal: AbortSignal.timeout(DEADLINE_MS),
    }, response => {
      response.on('error', fail);
      if (response.statusCode !== 200 && response.statusCode !== 201) {
        reject(new GatewayError(response.statusCode === 409 ? 409 : 502));
        response.destroy();
        return;
      }
      let length = 0;
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > MAX_BYTES) {
          fail();
          response.destroy();
        } else chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', fail);
    req.end(body);
  });
}
