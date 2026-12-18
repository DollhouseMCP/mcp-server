import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import express from 'express';
import {
  createHttpOrHttpsServer,
  isLoopbackHost,
} from '../../../src/server/createHttpOrHttpsServer.js';
import { TlsConfig } from '../../../src/server/TlsConfig.js';

type Protocol = 'TLSv1.2' | 'TLSv1.3';

function connectWithVersion(port: number, ca: Buffer, version: Protocol): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const socket = connect({
      host: '127.0.0.1', port, servername: 'fixture.local', ca, minVersion: version, maxVersion: version,
    });
    socket.setTimeout(3000, () => socket.destroy(new Error('TLS handshake timed out')));
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      resolve(socket.getProtocol());
      socket.destroy();
    });
  });
}

function createFixture(directory: string) {
  const certPath = join(directory, 'server.pem');
  const keyPath = join(directory, 'server.key');
  const caPath = join(directory, 'ca.pem');
  const caKey = join(directory, 'ca.key');
  const args = ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1'];
  execFileSync('openssl', [...args, '-subj', '/CN=Test CA', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-out', caPath, '-keyout', caKey], { stdio: 'pipe' });
  execFileSync('openssl', [...args, '-subj', '/CN=fixture.local', '-addext', 'subjectAltName=DNS:fixture.local',
    '-CA', caPath, '-CAkey', caKey, '-out', certPath, '-keyout', keyPath], { stdio: 'pipe' });
  return { certPath, keyPath, ca: readFileSync(caPath) };
}

async function getFreePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to allocate test port')));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

describe('createHttpOrHttpsServer bind guard', () => {
  let app: express.Express;

  beforeEach(() => {
    app = express();
    app.get('/healthz', (_req, res) => res.json({ ok: true }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('starts an HTTP server on loopback without TLS', async () => {
    const port = await getFreePort('127.0.0.1');
    const { server, isHttps } = await createHttpOrHttpsServer(app, {
      host: '127.0.0.1',
      port,
      tlsConfig: new TlsConfig({}),
      allowUnsafeNonLoopback: false,
    });

    try {
      expect(isHttps).toBe(false);
      expect(server.listening).toBe(true);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each([undefined, 'TLSv1.3'] as const)('enforces minimum %p on authenticated loopback handshakes', async minVersion => {
    const directory = mkdtempSync(join(tmpdir(), 'dh-bind-'));
    try {
      const { certPath, keyPath, ca } = createFixture(directory);
      const tlsConfig = new TlsConfig({ certPath, keyPath, minVersion });
      const { server, isHttps } = await createHttpOrHttpsServer(app, { host: '127.0.0.1', port: 0, tlsConfig });
      try {
        expect(isHttps).toBe(true);
        expect(tlsConfig.toServerOptions()?.minVersion).toBe(minVersion ?? 'TLSv1.2');
        const { port } = server.address() as net.AddressInfo;
        await expect(connectWithVersion(port, ca, 'TLSv1.3')).resolves.toBe('TLSv1.3');
        const tls12 = connectWithVersion(port, ca, 'TLSv1.2');
        if (minVersion === 'TLSv1.3') {
          await expect(tls12).rejects.toMatchObject({ code: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' });
        } else {
          await expect(tls12).resolves.toBe('TLSv1.2');
        }
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses non-loopback bind with a minimum but no credentials', async () => {
    await expect(
      createHttpOrHttpsServer(app, {
        host: '0.0.0.0',
        port: 0,
        tlsConfig: new TlsConfig({ minVersion: 'TLSv1.3' }),
        allowUnsafeNonLoopback: false,
      }),
    ).rejects.toThrow(/Refusing to bind to non-loopback host '0\.0\.0\.0' without TLS/);
  });

  it('allows non-loopback bind without TLS when the escape hatch is set', async () => {
    const port = await getFreePort('127.0.0.1');
    const { server, isHttps } = await createHttpOrHttpsServer(app, {
      host: '127.0.0.1',
      port,
      tlsConfig: new TlsConfig({}),
      allowUnsafeNonLoopback: true,
    });

    try {
      expect(isHttps).toBe(false);
      expect(server.listening).toBe(true);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('classifies loopback hosts correctly', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('app.localhost')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('192.168.1.1')).toBe(false);
    expect(isLoopbackHost('example.com')).toBe(false);
  });

  it('classifies the entire 127.0.0.0/8 block as loopback (must-fix #8)', () => {
    expect(isLoopbackHost('127.0.0.2')).toBe(true);
    expect(isLoopbackHost('127.0.0.255')).toBe(true);
    expect(isLoopbackHost('127.1.2.3')).toBe(true);
    expect(isLoopbackHost('127.255.255.254')).toBe(true);
  });

  it('handles bracketed IPv6 form returned by URL.hostname', () => {
    // new URL('http://[::1]/').hostname returns '[::1]' in WHATWG.
    expect(isLoopbackHost('[::1]')).toBe(true);
  });

  it('does NOT mis-classify near-loopback hostnames as loopback', () => {
    expect(isLoopbackHost('128.0.0.1')).toBe(false);
    expect(isLoopbackHost('localhost.evil.com')).toBe(false);
    expect(isLoopbackHost('not-localhost')).toBe(false);
  });
});
