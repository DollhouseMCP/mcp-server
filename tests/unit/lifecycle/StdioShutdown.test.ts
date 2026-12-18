import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { MemoryUpgradeLifecycle } from '../../../src/lifecycle/MemoryUpgradeLifecycle.js';
import { installStdioShutdown } from '../../../src/lifecycle/StdioShutdown.js';

function fixture({ stdin = new PassThrough(), startup = Promise.resolve() } = {}) {
  const host = Object.assign(new EventEmitter(), {
    stdin,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exit: jest.fn<(code: number) => void>(),
  });
  const memory = new MemoryUpgradeLifecycle();
  const dispose = jest.fn(() => memory.quiesceAndDrain());
  const transport = {
    onclose: undefined as (() => void) | undefined,
    close: jest.fn(async () => { transport.onclose?.(); }),
  };
  const unregister = installStdioShutdown(transport, { waitForStartup: () => startup, dispose, memory }, host);
  return { host, memory, dispose, transport, unregister };
}

describe('stdio shutdown', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each(['end', 'close'])('drains once on stdin %s despite competing events and SDK reentry', async event => {
    const { host, dispose, transport } = fixture();
    host.stdin.emit(event);
    host.stdin.emit('close');
    host.emit('SIGTERM');
    host.stdout.emit('error', { code: 'EPIPE' });
    expect(host.exit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(transport.close).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('does not close an already closed SDK transport', async () => {
    const { host, dispose, transport } = fixture();
    transport.onclose?.();
    await jest.advanceTimersByTimeAsync(0);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(transport.close).not.toHaveBeenCalled();
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('recognizes stdin that closed before listener registration', async () => {
    const { host, dispose } = fixture({ stdin: new PassThrough().destroy() });
    await jest.advanceTimersByTimeAsync(0);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it.each(['SIGHUP', 'SIGINT', 'SIGTERM'])('shuts down on %s', async signal => {
    const { host, dispose } = fixture();
    host.emit(signal);
    await jest.advanceTimersByTimeAsync(0);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it.each([
    ['stdin', 'ECONNRESET', 0],
    ['stdout', 'EPIPE', 0],
    ['stderr', 'EPIPE', 0],
    ['stdout', 'EOF', 0],
    ['stderr', 'EOF', 0],
    ['stdin', 'EOF', 1],
    ['stdin', 'EIO', 1],
    ['stdout', 'EIO', 1],
  ] as const)('handles %s %s without losing the exit status', async (stream, code, status) => {
    const { host, dispose } = fixture();
    host[stream].emit('error', { code });
    host.stdin.emit('close');
    await jest.advanceTimersByTimeAsync(0);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(status);
  });

  it('starts the unreferenced teardown deadline only after slow startup finishes', async () => {
    const startup = new Promise<void>(resolve => setTimeout(resolve, 5_000));
    const { host, dispose } = fixture({ startup });
    const timers = jest.spyOn(globalThis, 'setTimeout');
    dispose.mockReturnValue(new Promise<void>(() => {}));
    host.stdin.emit('end');
    await jest.advanceTimersByTimeAsync(4_999);
    expect(dispose).not.toHaveBeenCalled();
    expect(host.exit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    const timer = timers.mock.results[0];
    if (timer.type !== 'return') throw new Error('Missing shutdown deadline');
    expect(timer.value.hasRef()).toBe(false);
    await jest.advanceTimersByTimeAsync(3_999);
    expect(host.exit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(host.exit).toHaveBeenCalledWith(1);
  });

  it('lets an admitted request reach its first save after the fallback deadline', async () => {
    const { host, memory, transport } = fixture();
    const save = jest.fn(async () => {});
    const request = memory.runRequest(async () => {
      await new Promise(resolve => setTimeout(resolve, 5_000));
      await memory.runWrite(save);
    });
    host.stdin.emit('end');
    await jest.advanceTimersByTimeAsync(4_000);
    expect(memory.getSummary()).toMatchObject({ state: 'quiescing', admitted: 1, writes: 0 });
    expect(host.exit).not.toHaveBeenCalled();
    expect(transport.close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1_000);
    await request;
    expect(save).toHaveBeenCalledTimes(1);
    expect(memory.getSummary().state).toBe('drained');
    expect(host.exit).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('honors drain refusal while an admitted request is still pending', async () => {
    const { host, memory, transport } = fixture();
    const request = memory.runRequest(() => new Promise<void>(resolve => setTimeout(resolve, 31_000)));
    host.stdin.emit('end');
    await jest.advanceTimersByTimeAsync(30_000);
    expect(memory.getSummary()).toMatchObject({ state: 'refused', admitted: 1, writes: 0 });
    await jest.advanceTimersByTimeAsync(5_000);
    await request;
    expect(host.exit).not.toHaveBeenCalled();
    expect(transport.close).not.toHaveBeenCalled();
    host.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(0);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('protects an in-flight save past the fallback deadline', async () => {
    const { host, memory, transport } = fixture();
    let finish!: () => void;
    const save = memory.runWrite(() => new Promise<void>(resolve => { finish = resolve; }));
    host.stdin.emit('end');
    await jest.advanceTimersByTimeAsync(5_000);
    expect(transport.close).not.toHaveBeenCalled();
    expect(host.exit).not.toHaveBeenCalled();
    finish();
    await save;
    await jest.advanceTimersByTimeAsync(5_000);
    expect(host.exit).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('cancels the fallback on drain refusal and permits a later signal to retry', async () => {
    const { host, memory, transport, dispose } = fixture();
    let retained = true;
    memory.registerOwner({ hasRetainedMemoryWork: () => retained, flushPendingSaves: async () => {} });
    host.stdin.emit('end');
    await jest.advanceTimersByTimeAsync(5_000);
    expect(memory.getSummary().state).toBe('refused');
    host.stdin.emit('close');
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(transport.close).not.toHaveBeenCalled();
    expect(host.exit).not.toHaveBeenCalled();
    retained = false;
    host.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(0);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('reports failed transport teardown without starting cleanup again', async () => {
    const { host, transport, dispose } = fixture();
    transport.close.mockRejectedValue(new Error('close failed'));
    host.stdin.emit('end');
    await jest.advanceTimersByTimeAsync(0);
    host.emit('SIGTERM');
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(1);
  });

  it('detaches failed startup attempts before the next connection', () => {
    const { host, unregister, dispose } = fixture();
    unregister();
    host.emit('SIGINT');
    host.stdin.emit('end');
    expect(dispose).not.toHaveBeenCalled();
    for (const stream of [host.stdin, host.stdout, host.stderr]) expect(stream.listenerCount('error')).toBe(0);
  });

  it('does not exit on behalf of a failed startup detached after EOF', async () => {
    let fail!: (error: Error) => void;
    const startup = new Promise<void>((_, reject) => { fail = reject; });
    const { host, unregister, dispose } = fixture({ startup });
    host.stdin.emit('end');
    unregister();
    fail(new Error('startup failed'));
    await jest.advanceTimersByTimeAsync(5_000);
    expect(dispose).not.toHaveBeenCalled();
    expect(host.exit).not.toHaveBeenCalled();
  });
});
