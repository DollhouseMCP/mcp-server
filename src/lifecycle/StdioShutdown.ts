import type { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Readable, Writable } from 'node:stream';
import { logger } from '../utils/logger.js';
import type { MemoryUpgradeLifecycle } from './MemoryUpgradeLifecycle.js';

const SHUTDOWN_TIMEOUT_MS = 4_000;
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

interface StdioHost extends Pick<NodeJS.EventEmitter, 'on' | 'off'> {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  exit(code: number): void;
}

/** Install only for a new stdio transport, before the SDK wraps onclose in connect(). */
export function installStdioShutdown(
  transport: Pick<StdioServerTransport, 'close' | 'onclose'>,
  dispose: () => Promise<void>,
  memory: Pick<MemoryUpgradeLifecycle, 'getSummary'>,
  host: StdioHost = process,
): () => void {
  let state: 'running' | 'stopping' | 'refused' = 'running';
  let transportClosed = false;
  let deadline: NodeJS.Timeout | undefined;

  const forceExit = () => {
    // Never discard a pending save. The memory drain has its own deadline and
    // retains the process on refusal so a later signal can retry it.
    const { writes, failedWrites, retainedOwners } = memory.getSummary();
    if (writes || failedWrites || retainedOwners) {
      deadline = setTimeout(forceExit, SHUTDOWN_TIMEOUT_MS).unref();
      return;
    }
    host.exit(1);
  };

  const finish = async (code: number) => {
    // Drain admitted requests and their saves before closing the SDK.
    await dispose();
    if (!transportClosed) await transport.close();
    clearTimeout(deadline);
    host.exit(code);
  };

  const shutdown = (code: number) => {
    if (state !== 'running') return;
    state = 'stopping';
    host.stdin.pause();
    deadline = setTimeout(forceExit, SHUTDOWN_TIMEOUT_MS).unref();
    void finish(code).catch((error: unknown) => {
      clearTimeout(deadline);
      if (memory.getSummary().state === 'refused') {
        state = 'refused';
        logger.error('Shutdown refused; process and pending memory work retained', { error });
        return;
      }
      logger.error('Stdio shutdown failed', { error });
      host.exit(1);
    });
  };

  const disconnect = () => shutdown(0);
  const onSignal = () => {
    // Only a later explicit signal can retry a refusal, never a trailing EOF.
    if (state === 'refused') state = 'running';
    disconnect();
  };
  const streamError = (error: NodeJS.ErrnoException) => {
    shutdown(error.code === 'EPIPE' || error.code === 'ECONNRESET' ? 0 : 1);
  };
  transport.onclose = () => {
    transportClosed = true;
    disconnect();
  };
  for (const signal of SIGNALS) host.on(signal, onSignal);
  host.stdin.on('end', disconnect);
  host.stdin.on('close', disconnect);
  for (const stream of [host.stdin, host.stdout, host.stderr]) stream.on('error', streamError);
  if (host.stdin.readableEnded || host.stdin.destroyed) disconnect();

  // A failed npx startup may retry with another container in the same process.
  return () => {
    state = 'stopping';
    clearTimeout(deadline);
    for (const signal of SIGNALS) host.off(signal, onSignal);
    host.stdin.off('end', disconnect);
    host.stdin.off('close', disconnect);
    for (const stream of [host.stdin, host.stdout, host.stderr]) stream.off('error', streamError);
  };
}
