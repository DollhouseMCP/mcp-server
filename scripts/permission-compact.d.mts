import type { requestHookPeer } from './permission-hook-peer.mjs';
export function compactResponse(event: unknown, requestPeer?: typeof requestHookPeer): Promise<string>;
