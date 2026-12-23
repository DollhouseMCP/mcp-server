import { describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { InMemoryRateLimitStore } from '../../../../src/auth/embedded-as/storage/InMemoryRateLimitStore.js';
import type { ApnsPushDispatcher } from '../../../../src/web-console/modules/companion/ApnsPushDispatcher.js';
import { GatewayLinks } from '../../../../src/web-console/modules/supervision/SupervisionGatewayClient.js';
import { gatewayOrigin, gatewayLookup } from '../../../../src/web-console/modules/supervision/GatewayTransport.js';
import { notifyGatewayHolds } from '../../../../src/web-console/modules/supervision/GatewayNotifications.js';
import { gatewayApproval } from '../../../../src/web-console/modules/supervision/GatewayApprovals.js';
import { pendingSchema, statusSchema } from '../../../../src/web-console/modules/supervision/GatewayContract.js';
import { gatewayFixture, pendingConfirmation, status, unconfiguredStatus } from '../../../helpers/web-console/gatewayFixture.js';

describe('Gateway Console wire projection', () => {
  it('keeps ordered tool names and hashes without exposing inputs or other action fields', () => {
    const item = pendingConfirmation();
    const actions = item.actions.map(action => ({ ...action, arguments: { value: 'private' } }));
    const [parsed] = pendingSchema.parse([{ ...item, actions, tool_name: 'fallback', input: 'private' }]);
    const dto = gatewayApproval(parsed);
    expect(dto.tool_name).toBe('Inspect, Publish');
    expect(dto.tool_input_digest).toEqual({ effect_id: 'effect', correlation_id: 'corr', candidate_sha256: item.candidate_sha256,
      actions: [{ ordinal: 0, input_sha256: 'd'.repeat(64) }, { ordinal: 1, input_sha256: 'e'.repeat(64) }] });
    expect(JSON.stringify(dto)).not.toContain('private');
    expect(gatewayApproval({ ...parsed, actions: [] }).tool_name).toBe('fallback');
    expect(gatewayApproval({ ...parsed, actions: undefined, tool_name: null }).tool_name).toBe('Supervised action');
    expect(pendingSchema.safeParse([{ ...item, actions: Array(101).fill(actions[0]) }]).success).toBe(false);
  });

  it('accepts partial policy snapshots, strips extra fields and rejects incorrect status types', () => {
    const minimal = { ...unconfiguredStatus, entitlement: { module_gateway: 'invalid' } };
    expect(statusSchema.parse({ ...minimal, policy_sha256: 'unexpected' })).toEqual(minimal);
    for (const invalid of [
      { active_exchanges: 0.5 }, { pending_confirmations: undefined, pending_approvals: 1 },
      { policy: undefined, policy_sha256: 'unused' }, { metering: { available: true } },
      { metering: { ...status.metering, bundled_allowance: undefined, allowance: 10 } },
      { entitlement: { module_gateway: 'active' } },
      ...[-1, 0.5, '2026-12-01T00:00:00Z'].map(issued_at => ({ entitlement: { ...status.entitlement, issued_at } })),
    ]) expect(statusSchema.safeParse({ ...status, ...invalid }).success).toBe(false);
  });

  it('sends no signing headers for a link without a signing secret', async () => {
    const fixture = await gatewayFixture('account', false);
    try {
      const client = fixture.links.get('account')!;
      await client.handoff({ session_id: 's' });
      await client.decide('hold', 'approve', 'account', 'companion');
      for (const call of fixture.calls) {
        expect(Object.keys(call.headers).filter(name => name.startsWith('x-console-'))).toEqual([]);
      }
    } finally {
      fixture.close();
    }
  });
});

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
      expect(JSON.stringify(push.dispatch.mock.calls)).not.toContain('Inspect');
    } finally {
      fixture.close();
    }
  });
});
