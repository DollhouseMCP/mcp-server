import { createHash } from 'node:crypto';
import type { IRateLimitStore } from '../../../auth/embedded-as/storage/IRateLimitStore.js';
import type { ApnsPushDispatcher } from '../companion/ApnsPushDispatcher.js';
import { GATEWAY_PREFIX } from './GatewayApprovals.js';
import type { GatewayLinks, SupervisionGatewayClient } from './SupervisionGatewayClient.js';

const PUSH_SCOPE = 'companion:gateway';

// The gateway exposes a pending feed, not a webhook. Use the shared atomic
// store to avoid sending the same alert on every poll or from every replica.
export async function notifyGatewayHolds(userId: string, client: Pick<SupervisionGatewayClient, 'approvals'>,
  push: Pick<ApnsPushDispatcher, 'dispatch'>, windows: Pick<IRateLimitStore, 'update' | 'reset'>) {
  for (const item of await client.approvals()) {
    const expiresAt = Date.parse(item.expires_at);
    if (expiresAt <= Date.now() || item.remaining_seconds <= 0) continue;
    const id = GATEWAY_PREFIX + item.confirmation_id;
    const collapseId = createHash('sha256').update(JSON.stringify([userId, item.session_id, id])).digest('hex');
    const claim = await windows.update<boolean, boolean>(PUSH_SCOPE, collapseId,
      previous => ({ state: true, result: !previous }), { expiresAt });
    if (!claim.result) continue;
    const delivered = await push.dispatch(userId, {
      title: 'Supervision Gateway', body: 'A supervised action needs your approval.',
      category: 'GATEKEEPER_APPROVAL', interruptionLevel: 'time-sensitive',
      collapseId, expiration: Math.floor(expiresAt / 1000),
      userInfo: { source: 'supervision_gateway', approval_id: id, session_id: item.session_id,
        tool_name: 'Supervised action', risk_level: 'unknown', expires_at: item.expires_at },
    }).catch(() => 0);
    // Keep successful deliveries deduplicated until the hold expires. A
    // transport failure or an empty target set must allow the next poll.
    if (!delivered) await windows.reset(PUSH_SCOPE, collapseId);
  }
}

export function startGatewayNotifications(links: GatewayLinks, push: ApnsPushDispatcher, windows: IRateLimitStore) {
  const timers = new Set<NodeJS.Timeout>();
  let stopped = false;
  if (push.enabled) {
    for (const [userId, client] of links.accounts()) {
      const schedule = () => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          void notifyGatewayHolds(userId, client, push, windows)
            .catch(() => { /* Retry the feed next cycle without logging gateway data. */ })
            .finally(() => { if (!stopped) schedule(); });
        }, 5000);
        timers.add(timer.unref());
      };
      schedule();
    }
  }
  return () => {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };
}
