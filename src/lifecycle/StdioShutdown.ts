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

interface StdioShutdownOptions {
  waitForStartup(): Promise<void>;
  dispose(): Promise<void>;
  memory: Pick<MemoryUpgradeLifecycle, 'getSummary'>;
}

/** Install only for a new stdio transport, before the SDK wraps onclose in connect(). */
export function installStdioShutdown(
  transport: Pick<StdioServerTransport, 'close' | 'onclose'>,
  { waitForStartup, dispose, memory }: StdioShutdownOptions,
  host: StdioHost = process,
): () => void {
  let state: 'running' | 'stopping' | 'refused' | 'detached' = 'running';
  let transportClosed = false;
  let deadline: NodeJS.Timeout | undefined;

  const forceExit = () => {
    // Admitted requests may still start their first save. The memory drain
    // owns their deadline and retains the process on refusal for a later retry.
    const { admitted, writes, failedWrites, retainedOwners } = memory.getSummary();
    if (admitted || writes || failedWrites || retainedOwners) {
      deadline = setTimeout(forceExit, SHUTDOWN_TIMEOUT_MS).unref();
      return;
    }
    host.exit(1);
  };

  const finish = async (code: number) => {
    // EOF can arrive during connect. Give teardown its full budget once
    // deferred setup has finished registering resources.
    await waitForStartup();
    if (state === 'detached') return;
    deadline = setTimeout(forceExit, SHUTDOWN_TIMEOUT_MS).unref();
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
    void finish(code).catch((error: unknown) => {
      clearTimeout(deadline);
      if (state === 'detached') return;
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
  const outputError = (error: NodeJS.ErrnoException) => {
    // Windows can report a broken output pipe as EOF.
    if (error.code === 'EOF') disconnect();
    else streamError(error);
  };
  transport.onclose = () => {
    transportClosed = true;
    disconnect();
  };
  for (const signal of SIGNALS) host.on(signal, onSignal);
  host.stdin.on('end', disconnect);
  host.stdin.on('close', disconnect);
  host.stdin.on('error', streamError);
  for (const stream of [host.stdout, host.stderr]) stream.on('error', outputError);
  if (host.stdin.readableEnded || host.stdin.destroyed) disconnect();

  // A failed npx startup may retry with another container in the same process.
  return () => {
    state = 'detached';
    clearTimeout(deadline);
    for (const signal of SIGNALS) host.off(signal, onSignal);
    host.stdin.off('end', disconnect);
    host.stdin.off('close', disconnect);
    host.stdin.off('error', streamError);
    for (const stream of [host.stdout, host.stderr]) stream.off('error', outputError);
  };
}
