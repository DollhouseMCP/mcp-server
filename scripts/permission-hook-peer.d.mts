import type { Stats } from 'node:fs';
import type { IncomingMessage } from 'node:http';

export interface HookStartup {
  hostPlatform: string;
  connectionId: string;
  pid: number;
}
export interface HookPresence extends HookStartup {
  version: 1;
  id: string;
  expiresAt: number;
  compactSession?: string;
  port: number;
  key: string;
}

export const PRESENCE_NAME: RegExp;
export const LEASE_MS: number;
export const MAX_COMPACT_BYTES: number;
export const COMPACT_TEXT: Readonly<Record<'mcpaql' | 'discrete' | 'restricted' | 'empty' | 'omitted', string>>;
export function validCompactIdentity(line: string): boolean;
export function compactHeader(revision: string): string;
export function compactSessionKey(id: unknown): string | undefined;
export function privateEntry(state: Stats, directory?: boolean): boolean;
export function hookPresenceRoot(runDir: string): string;
export function readPresence(root: string, name: string): Promise<unknown>;
export function listPresenceNames(root: string): Promise<string[]>;
export function readPeerPresence(root: string, name: string): Promise<HookPresence>;
export function processExists(pid: number): boolean;
export function signature(key: string, nonce: string, body: string): string;
export function validSignature(key: string, nonce: string, body: string, supplied: unknown): boolean;
export function readBody(message: IncomingMessage): Promise<string>;
export function requestHookPeer(port: number, key: string, path: string, input: unknown,
  signal: AbortSignal | undefined, timeoutMs: number): Promise<unknown>;
