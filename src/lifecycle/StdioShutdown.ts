import type { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { RequestId } from '@modelcontextprotocol/sdk/types.js';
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

type StdioTransport = Pick<StdioServerTransport, 'close' | 'onclose' | 'onmessage' | 'send'>;

function trackResponses(transport: StdioTransport, stdout: Writable) {
  const pending = new Set<RequestId>();
  let interrupted = false;
  let releasePending: (() => void) | undefined;
  let releaseFlush: (() => void) | undefined;

  const complete = (id: RequestId) => {
    if (pending.delete(id) && pending.size === 0) releasePending?.();
  };

  // The SDK parses all complete frames synchronously in its data listener.
  // connect() chains this hook before dispatching the async request handler.
  transport.onmessage = message => {
    if (!('method' in message)) return;
    if ('id' in message) {
      pending.add(message.id);
    } else if (message.method === 'notifications/cancelled') {
      // The SDK suppresses the response to a cancelled request.
      const id = message.params?.requestId;
      if (typeof id === 'string' || typeof id === 'number') complete(id);
    }
  };
  const send = transport.send.bind(transport);
  transport.send = async message => {
    try {
      await send(message);
    } finally {
      if (!('method' in message) && message.id !== undefined) complete(message.id);
    }
  };

  // send() resolves immediately below the high water mark. Queue a
  // callback behind those bytes without ending the process-wide stream.
  const flush = async () => {
    if (!stdout.writableLength) return;
    await new Promise<void>(resolve => {
      releaseFlush = resolve;
      stdout.write('', () => resolve());
    });
  };

  return {
    flush,
    async drain() {
      if (!interrupted && pending.size) {
        await new Promise<void>(resolve => { releasePending = resolve; });
      }
      if (!interrupted) await flush();
    },
    interrupt() {
      interrupted = true;
      releasePending?.();
      releaseFlush?.();
    },
  };
}

/** Install only for a new stdio transport, before the SDK wraps its callbacks in connect(). */
export function installStdioShutdown(
  transport: StdioTransport,
  { waitForStartup, dispose, memory }: StdioShutdownOptions,
  host: StdioHost = process,
): () => void {
  let state: 'running' | 'stopping' | 'refused' | 'detached' = 'running';
  let transportClosed = false;
  let draining = false;
  let flushAfterDispose = true;
  let deadline: NodeJS.Timeout | undefined;
  let exitCode = 0;
  const responses = trackResponses(transport, host.stdout);

  const forceExit = () => {
    // Admitted requests may still start their first save. The memory drain
    // owns their deadline and retains the process on refusal for a later retry.
    const { admitted, writes, failedWrites, retainedOwners } = memory.getSummary();
    const memoryBusy = Boolean(admitted || writes || failedWrites || retainedOwners);
    if (draining) {
      // Give disposal its own bounded attempt even when an RPC or pipe stalls.
      if (!memoryBusy) exitCode = 1;
      flushAfterDispose = memoryBusy;
      responses.interrupt();
      deadline = setTimeout(forceExit, SHUTDOWN_TIMEOUT_MS);
      return;
    }
    if (memoryBusy) {
      deadline = setTimeout(forceExit, SHUTDOWN_TIMEOUT_MS).unref();
      return;
    }
    host.exit(1);
  };

  const finish = async () => {
    // EOF can arrive during connect. Give teardown its full budget once
    // deferred setup has finished registering resources.
    await waitForStartup();
    if (state === 'detached') return;
    // Keep Node alive while the final handler or output write is pending.
    deadline ??= setTimeout(forceExit, SHUTDOWN_TIMEOUT_MS);
    draining = true;
    await responses.drain();
    draining = false;
    if (state !== 'stopping') return;
    // Keep the deadline referenced on failure so Node cannot exit 0 by default.
    if (exitCode === 0) deadline.unref();
    // Drain admitted requests and their saves before closing the SDK.
    await dispose();
    // An admitted handler can write its response during the memory drain.
    // Wait only for queued bytes, never for the RPC that stalled the drain.
    if (flushAfterDispose && host.stdout.writableLength) {
      clearTimeout(deadline);
      deadline = setTimeout(forceExit, SHUTDOWN_TIMEOUT_MS);
      await responses.flush();
    }
    if (state !== 'stopping') return;
    if (!transportClosed) await transport.close();
    clearTimeout(deadline);
    host.exit(exitCode);
  };

  const shutdown = () => {
    if (state !== 'running') return;
    state = 'stopping';
    void finish().catch((error: unknown) => {
      clearTimeout(deadline);
      deadline = undefined;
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

  const disconnect = (code = 0) => {
    if (state === 'refused' || state === 'detached') return;
    // Signals and broken pipes can also arrive while EOF is draining.
    if (code) exitCode = code;
    deadline ??= setTimeout(forceExit, SHUTDOWN_TIMEOUT_MS);
    flushAfterDispose = false;
    responses.interrupt();
    host.stdin.pause();
    shutdown();
  };
  const onSignal = () => {
    // Only a later explicit signal can retry a refusal, never a trailing EOF.
    if (state === 'refused') state = 'running';
    disconnect();
  };
  const streamError = (error: NodeJS.ErrnoException) => {
    disconnect(error.code === 'EPIPE' || error.code === 'ECONNRESET' ? 0 : 1);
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
  host.stdin.on('end', shutdown);
  host.stdin.on('close', shutdown);
  host.stdin.on('error', streamError);
  for (const stream of [host.stdout, host.stderr]) stream.on('error', outputError);
  if (host.stdin.readableEnded || host.stdin.destroyed) shutdown();

  // A failed npx startup may retry with another container in the same process.
  return () => {
    state = 'detached';
    flushAfterDispose = false;
    responses.interrupt();
    clearTimeout(deadline);
    for (const signal of SIGNALS) host.off(signal, onSignal);
    host.stdin.off('end', shutdown);
    host.stdin.off('close', shutdown);
    host.stdin.off('error', streamError);
    for (const stream of [host.stdout, host.stderr]) stream.off('error', outputError);
  };
}
