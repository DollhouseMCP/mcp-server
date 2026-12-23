import { describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import type { ApnsPushDispatcher } from '../../../../src/web-console/modules/companion/ApnsPushDispatcher.js';
import { GatewayLinks } from '../../../../src/web-console/modules/supervision/SupervisionGatewayClient.js';
import { gatewayOrigin, gatewayLookup } from '../../../../src/web-console/modules/supervision/GatewayTransport.js';
import { notifyGatewayHolds } from '../../../../src/web-console/modules/supervision/GatewayNotifications.js';
import { gatewayFixture } from '../../../helpers/web-console/gatewayFixture.js';

describe('gateway link isolation and egress policy', () => {
  it.each(['http://example.org', 'https://169.254.169.254', 'https://10.0.0.1', 'https://[::ffff:c0a8:1]',
    'https://[fe80::1]', 'https://0x0a000001', 'https://example.org/path', 'https://user:password@example.org',
    'https://example.org?query=1', 'https://example.org#test', 'https://example.org\\x', 'file:///example.org',
    'https://internal', 'https://0.0.0.0', 'bad'])('refuses unsafe origins %s', input => {
    expect(() => gatewayOrigin(input)).toThrow();
  });

  it('accepts isolated development and public HTTPS origins', () => {
    expect(gatewayOrigin('http://[::1]:4000/')).toBe('http://[::1]:4000');
    expect(gatewayOrigin('https://gateway.example.test/')).toBe('https://gateway.example.test');
    expect(gatewayOrigin('https://8.8.8.8')).toBe('https://8.8.8.8');
    expect(new GatewayLinks().get('account')).toBeUndefined();
    expect(() => new GatewayLinks('private-value')).toThrow('Invalid AI Supervision Gateway configuration');
  });

  it('rejects a non-public address in the socket resolver', async () => {
    const error = await new Promise(resolve => gatewayLookup('10.0.0.1', { all: true }, resolve));
    expect(error).toMatchObject({ message: 'gateway_unavailable' });
  });

  it('releases failed attempts for a later poll and keeps successful retries deduplicated', async () => {
    const id = randomUUID();
    const fixture = await gatewayFixture(id);
    try {
      const dispatch = jest.fn<ApnsPushDispatcher['dispatch']>().mockRejectedValueOnce(new Error('unavailable'))
        .mockResolvedValueOnce(0).mockResolvedValue(1);
      const windows = new InMemoryRateLimitStore();
      const poll = () => notifyGatewayHolds(id, fixture.links.get(id)!, { dispatch }, windows);
      await poll();
      await poll();
      await Promise.all([poll(), poll()]);
      await poll();
      expect(dispatch).toHaveBeenCalledTimes(3);
    } finally {
      fixture.close();
    }
  });

  it('atomically deduplicates Companion pushes without exposing tool input', async () => {
    const id = randomUUID();
    const fixture = await gatewayFixture(id);
    try {
      const push = { dispatch: jest.fn<ApnsPushDispatcher['dispatch']>(async () => 1) };
      const windows = new InMemoryRateLimitStore();
      const notify = () => notifyGatewayHolds(id, fixture.links.get(id)!, push, windows);
      await Promise.all([notify(), notify()]);
      expect(push.dispatch).toHaveBeenCalledTimes(1);
      expect(push.dispatch).toHaveBeenCalledWith(id, expect.objectContaining({
        category: 'GATEKEEPER_APPROVAL', userInfo: expect.objectContaining({
          source: 'supervision_gateway', session_id: 's', approval_id: 'gateway-hold',
        }),
      }));
      expect(JSON.stringify(push.dispatch.mock.calls)).not.toContain('Review this action');
    } finally {
      fixture.close();
    }
  });
});
