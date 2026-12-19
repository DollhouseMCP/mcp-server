import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

// Keep workstation dotenv files from supplying the setting under test.
jest.unstable_mockModule('dotenv', () => ({ default: { config: jest.fn() } }));

const originalEnv = { ...process.env };
beforeEach(() => { jest.resetModules(); delete process.env.DOLLHOUSE_HTTP_STREAM_MAX_LIFETIME_MS; delete process.env.DOLLHOUSE_HTTP_STREAM_KEEPALIVE_MS; delete process.env.DOLLHOUSE_HTTP_STREAM_EXPIRY_GRACE_MS; delete process.env.DOLLHOUSE_HTTP_STREAM_CREDENTIAL_RECHECK_MS; });
afterEach(() => { process.env = { ...originalEnv }; jest.resetModules(); });

describe('MCP stream lifetime environment configuration', () => {
  it('defaults to no wall-clock cap when the setting is absent', async () => {
    const { env } = await import('../../../src/config/env.js');
    expect(env.DOLLHOUSE_HTTP_STREAM_MAX_LIFETIME_MS).toBe(0);
  });

  it.each(['0', '1000', '2147483647'])('accepts an explicit cap of %s', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_MAX_LIFETIME_MS = value;
    const { env } = await import('../../../src/config/env.js');
    expect(env.DOLLHOUSE_HTTP_STREAM_MAX_LIFETIME_MS).toBe(Number(value));
  });

  it.each(['1', '999'])('rejects sub-second max_lifetime %s with actionable units', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_MAX_LIFETIME_MS = value;
    await expect(import('../../../src/config/env.js')).rejects.toThrow('DOLLHOUSE_HTTP_STREAM_MAX_LIFETIME_MS: 0 disables the cap; minimum nonzero lifetime is 1000 ms');
  });

  it.each(['-1', '1.5', '2147483648'])('rejects an invalid cap of %s', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_MAX_LIFETIME_MS = value;
    await expect(import('../../../src/config/env.js')).rejects.toThrow('DOLLHOUSE_HTTP_STREAM_MAX_LIFETIME_MS');
  });
});


describe('MCP stream keepalive environment configuration', () => {
  it('defaults to 15000 ms when absent', async () => {
    const { env } = await import('../../../src/config/env.js');
    expect(env.DOLLHOUSE_HTTP_STREAM_KEEPALIVE_MS).toBe(15000);
  });

  it.each(['0', '1000', '15000', '2147483647'])('accepts keepalive interval %s', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_KEEPALIVE_MS = value;
    const { env } = await import('../../../src/config/env.js');
    expect(env.DOLLHOUSE_HTTP_STREAM_KEEPALIVE_MS).toBe(Number(value));
  });

  it.each(['999', '15'])('rejects sub-second interval %s with actionable units', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_KEEPALIVE_MS = value;
    await expect(import('../../../src/config/env.js')).rejects.toThrow('DOLLHOUSE_HTTP_STREAM_KEEPALIVE_MS: 0 disables keepalive and stall detection; minimum nonzero interval is 1000 ms');
  });

  it.each(['-1', '1000.5', '2147483648'])('preserves rejection of invalid interval %s', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_KEEPALIVE_MS = value;
    await expect(import('../../../src/config/env.js')).rejects.toThrow('DOLLHOUSE_HTTP_STREAM_KEEPALIVE_MS');
  });
});

describe('MCP stream expiry grace environment configuration', () => {
  it('defaults to five minutes', async () => {
    const { env } = await import('../../../src/config/env.js');
    expect(env.DOLLHOUSE_HTTP_STREAM_EXPIRY_GRACE_MS).toBe(300000);
  });

  it.each(['0', '1000', '2147483647'])('accepts grace %s', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_EXPIRY_GRACE_MS = value;
    const { env } = await import('../../../src/config/env.js');
    expect(env.DOLLHOUSE_HTTP_STREAM_EXPIRY_GRACE_MS).toBe(Number(value));
  });

  it.each(['1', '999'])('rejects sub-second expiry_grace %s with actionable units', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_EXPIRY_GRACE_MS = value;
    await expect(import('../../../src/config/env.js')).rejects.toThrow('DOLLHOUSE_HTTP_STREAM_EXPIRY_GRACE_MS: 0 disables expiry-based closure; minimum nonzero grace is 1000 ms');
  });

  it.each(['-1', '1.5', '2147483648'])('rejects invalid grace %s', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_EXPIRY_GRACE_MS = value;
    await expect(import('../../../src/config/env.js')).rejects.toThrow('DOLLHOUSE_HTTP_STREAM_EXPIRY_GRACE_MS');
  });
});

describe('MCP stream credential recheck environment configuration', () => {
  it('defaults to thirty seconds', async () => {
    const { env } = await import('../../../src/config/env.js');
    expect(env.DOLLHOUSE_HTTP_STREAM_CREDENTIAL_RECHECK_MS).toBe(30000);
  });

  it.each(['0', '1000', '2147483647'])('accepts interval %s', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_CREDENTIAL_RECHECK_MS = value;
    const { env } = await import('../../../src/config/env.js');
    expect(env.DOLLHOUSE_HTTP_STREAM_CREDENTIAL_RECHECK_MS).toBe(Number(value));
  });

  it.each(['1', '999'])('rejects sub-second interval %s with actionable units', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_CREDENTIAL_RECHECK_MS = value;
    await expect(import('../../../src/config/env.js')).rejects.toThrow('DOLLHOUSE_HTTP_STREAM_CREDENTIAL_RECHECK_MS: 0 disables rechecks; minimum nonzero interval is 1000 ms');
  });

  it.each(['-1', '1.5', '2147483648'])('rejects invalid interval %s', async value => {
    process.env.DOLLHOUSE_HTTP_STREAM_CREDENTIAL_RECHECK_MS = value;
    await expect(import('../../../src/config/env.js')).rejects.toThrow('DOLLHOUSE_HTTP_STREAM_CREDENTIAL_RECHECK_MS');
  });
});

describe('HTTP local sign-in environment configuration', () => {
  it('enables the local layout warning by default', async () => {
    delete process.env.DOLLHOUSE_AUTH_LOCAL_LAYOUT_WARNING;
    const { env } = await import('../../../src/config/env.js');
    expect(env.DOLLHOUSE_AUTH_LOCAL_LAYOUT_WARNING).toBe(true);
  });

  it('disables the local layout warning for the string false', async () => {
    process.env.DOLLHOUSE_AUTH_LOCAL_LAYOUT_WARNING = 'false';
    const { env } = await import('../../../src/config/env.js');
    expect(env.DOLLHOUSE_AUTH_LOCAL_LAYOUT_WARNING).toBe(false);
  });
});
