import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { setHttpModeActive } from '../../../src/index.js';
import { createStreamableHttpRuntime } from '../../../src/server/StreamableHttpServer.js';

describe('/console redirect to the web console at /ui/', () => {
  beforeAll(() => setHttpModeActive(true));
  afterAll(() => setHttpModeActive(false));

  async function buildApp() {
    const runtime = await createStreamableHttpRuntime(
      async () => ({ dispose: async () => {} }),
      {
        host: '127.0.0.1',
        port: 0,
        rateLimitMaxRequests: 0,
        sessionIdleTimeoutMs: 0,
        sessionPoolSize: 0,
        registerSignalHandlers: false,
        webConsoleApiV1: { router: express.Router(), markMounted: () => {} },
      },
    );
    return runtime.app;
  }

  it.each(['/console', '/console/'])('redirects GET %s to /ui/', async path => {
    const app = await buildApp();
    const response = await request(app).get(path).redirects(0);
    expect(response.status).toBe(301);
    expect(response.headers.location).toBe('/ui/');
  });

  it.each([
    ['/console?welcome=1', '/ui/?welcome=1'],
    ['/console/?tab=portfolio&x=y', '/ui/?tab=portfolio&x=y'],
  ])('preserves the query string for %s', async (path, expected) => {
    const app = await buildApp();
    const response = await request(app).get(path).redirects(0);
    expect(response.status).toBe(301);
    expect(response.headers.location).toBe(expected);
  });

  it('does not turn an arbitrary host or path into an open redirect', async () => {
    const app = await buildApp();
    const response = await request(app).get('/console//evil.example').redirects(0);
    expect(response.headers.location ?? '').not.toContain('evil.example');
  });
});
