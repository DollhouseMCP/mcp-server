import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { InitializeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { MemoryUpgradeLifecycle } from '../../../src/lifecycle/MemoryUpgradeLifecycle.js';
import { installStdioShutdown } from '../../../src/lifecycle/StdioShutdown.js';

const serverInfo = { name: 'shutdown-test', version: '1' };
const initialize = JSON.stringify({
  jsonrpc: '2.0', id: 0, method: 'initialize',
  params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: serverInfo },
}) + '\n';
const result = { protocolVersion: '2024-11-05', capabilities: {}, serverInfo };

function delayedOutput(highWaterMark: number) {
  let output = '';
  const stdout = new Writable({
    highWaterMark,
    write(chunk, _encoding, done) {
      if (!chunk.length) return done();
      setTimeout(() => { output += chunk; done(); }, 50);
    },
  });
  return { stdout, output: () => output };
}

function fixture({ stdin = new PassThrough(), startup = Promise.resolve(), stdout = new PassThrough() }: {
  stdin?: PassThrough; startup?: Promise<void>; stdout?: Writable;
} = {}) {
  const host = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    exit: jest.fn<(code: number) => void>(),
  });
  const memory = new MemoryUpgradeLifecycle();
  const dispose = jest.fn(() => memory.quiesceAndDrain());
  const transport = new StdioServerTransport(stdin, stdout);
  const close = jest.spyOn(transport, 'close');
  const unregister = installStdioShutdown(transport, { waitForStartup: () => startup, dispose, memory }, host);
  const connect = async () => {
    const server = new McpServer(serverInfo);
    server.server.setRequestHandler(InitializeRequestSchema, async () => {
      await new Promise(resolve => setTimeout(resolve, 100));
      return result;
    });
    await server.connect(transport);
  };
  return { host, memory, dispose, transport, close, unregister, connect };
}

describe('stdio shutdown', () => {
  beforeEach(() => { jest.useFakeTimers({ doNotFake: ['nextTick'] }); });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([1, 16_384])('flushes a delayed response before disposal with stdout highWaterMark %i', async highWaterMark => {
    const { stdout, output } = delayedOutput(highWaterMark);
    const { host, connect, dispose, close } = fixture({ stdout });
    await connect();
    host.stdin.end(initialize);
    await jest.advanceTimersByTimeAsync(149);
    expect(dispose).not.toHaveBeenCalled();
    expect(host.exit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(output().endsWith('\n')).toBe(true);
    expect(JSON.parse(output())).toEqual({ jsonrpc: '2.0', id: 0, result });
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('drains a buffered request when stdin ends during connect before startup resolves', async () => {
    const startup = new Promise<void>(resolve => setTimeout(resolve, 25));
    const stdout = new PassThrough();
    const { host, connect, dispose } = fixture({ startup, stdout });
    host.stdin.end(initialize);
    await connect();
    await jest.advanceTimersByTimeAsync(25);
    expect(host.stdin.readableEnded).toBe(true);
    expect(dispose).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(75);
    expect(JSON.parse(stdout.read().toString())).toEqual({ jsonrpc: '2.0', id: 0, result });
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('delivers every complete frame to a slow reader across multiple buffered writes', async () => {
    const stdout = new PassThrough({ highWaterMark: 1024 });
    const { host, transport, dispose } = fixture({ stdout });
    await transport.start();
    const replies = Array.from({ length: 21 }, (_, id) => ({
      jsonrpc: '2.0' as const, id, result: { text: 'x'.repeat(512) },
    }));
    // The SDK installs a drain listener for each backpressured send.
    stdout.setMaxListeners(replies.length);
    host.stdin.end(replies.map(({ id }) => initialize.replace('"id":0', `"id":${id}`)).join(''));
    const sent = Promise.all(replies.map(reply => transport.send(reply)));
    await jest.advanceTimersByTimeAsync(100);
    expect(stdout.writableNeedDrain).toBe(true);
    expect(dispose).not.toHaveBeenCalled();
    expect(host.exit).not.toHaveBeenCalled();
    let output = '';
    stdout.on('data', chunk => { output += chunk; });
    await sent;
    await jest.advanceTimersByTimeAsync(1);
    expect(output).toBe(replies.map(reply => JSON.stringify(reply) + '\n').join(''));
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('does not wait for replies to notifications or responses', async () => {
    const { host, connect } = fixture();
    await connect();
    host.stdin.end('{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":5,"result":{}}\n');
    await jest.advanceTimersByTimeAsync(1);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('matches out-of-order errors and results by ID across split and coalesced frames', async () => {
    const stdout = new PassThrough();
    const { host, connect, dispose } = fixture({ stdout });
    await connect();
    host.stdin.write(initialize.slice(0, 20));
    host.stdin.end(initialize.slice(20) + '{"jsonrpc":"2.0","method":"unknown","id":"0"}\n');
    await jest.advanceTimersByTimeAsync(1);
    expect(JSON.parse(stdout.read().toString())).toMatchObject({ id: '0', error: { code: -32601 } });
    expect(dispose).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(99);
    expect(JSON.parse(stdout.read().toString())).toEqual({ jsonrpc: '2.0', id: 0, result });
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('releases a cancelled request for which the SDK will suppress the response', async () => {
    const { host, connect } = fixture();
    await connect();
    host.stdin.end(initialize.replace('"id":0', '"id":1') +
      '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}\n');
    await jest.advanceTimersByTimeAsync(1);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it.each(['throw', 'reject'])('releases the request ID when send fails via %s', async failure => {
    const error = new Error('send failed');
    jest.spyOn(StdioServerTransport.prototype, 'send').mockImplementationOnce(() => {
      if (failure === 'throw') throw error;
      return Promise.reject(error);
    });
    const { host, transport, dispose } = fixture();
    await transport.start();
    host.stdin.end(initialize);
    await jest.advanceTimersByTimeAsync(1);
    expect(dispose).not.toHaveBeenCalled();
    await expect(transport.send({ jsonrpc: '2.0', id: 0, result })).rejects.toBe(error);
    await jest.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('disposes and closes before failing a missing response at the drain deadline', async () => {
    const { host, transport, dispose, close } = fixture();
    await transport.start();
    host.stdin.end(initialize);
    await jest.advanceTimersByTimeAsync(3_999);
    expect(dispose).not.toHaveBeenCalled();
    expect(host.exit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.invocationCallOrder[0]).toBeLessThan(host.exit.mock.invocationCallOrder[0]);
    expect(host.exit).toHaveBeenCalledWith(1);
  });

  it('bounds stalled disposal with a fresh deadline after a stdout timeout', async () => {
    const stdout = new Writable({ write() { /* reader never catches up */ } });
    const { host, connect, dispose } = fixture({ stdout });
    dispose.mockReturnValue(new Promise<void>(() => {}));
    await connect();
    host.stdin.end(initialize);
    await jest.advanceTimersByTimeAsync(4_000);
    expect(dispose).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(3_999);
    expect(host.exit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(host.exit).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(1);
  });

  it.each(['EPIPE', 'ECONNRESET', 'EOF', 'EIO'])('interrupts a blocked stdout flush on %s', async code => {
    const stdout = new Writable({ write() { /* hold the write callback */ } });
    const { host, connect, dispose } = fixture({ stdout });
    await connect();
    host.stdin.end(initialize);
    await jest.advanceTimersByTimeAsync(101);
    expect(stdout.writableLength).toBeGreaterThan(0);
    expect(dispose).not.toHaveBeenCalled();
    stdout.emit('error', { code });
    await jest.advanceTimersByTimeAsync(1);
    expect(host.exit).toHaveBeenCalledWith(code === 'EIO' ? 1 : 0);
  });

  it('lets a signal interrupt a pending response after EOF', async () => {
    const { host, transport } = fixture();
    await transport.start();
    host.stdin.end(initialize);
    await jest.advanceTimersByTimeAsync(1);
    expect(host.exit).not.toHaveBeenCalled();
    host.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(1);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('bounds a signal during stalled startup', async () => {
    const { host } = fixture({ startup: new Promise<void>(() => {}) });
    host.emit('SIGINT');
    await jest.advanceTimersByTimeAsync(4_000);
    expect(host.exit).toHaveBeenCalledWith(1);
  });

  it.each([1, 16_384])('flushes a reply queued during memory handoff with highWaterMark %i', async highWaterMark => {
    const { stdout, output } = delayedOutput(highWaterMark);
    const { host, transport, memory, close } = fixture({ stdout });
    await transport.start();
    const request = memory.runRequest(() => new Promise<void>(resolve => setTimeout(resolve, 5_000)));
    const sent = request.then(() => transport.send({ jsonrpc: '2.0', id: 0, result }));
    host.stdin.end(initialize);
    await jest.advanceTimersByTimeAsync(4_000);
    expect(memory.getSummary().state).toBe('quiescing');
    await jest.advanceTimersByTimeAsync(1_049);
    expect(memory.getSummary().state).toBe('drained');
    expect(stdout.writableLength).toBeGreaterThan(0);
    expect(close).not.toHaveBeenCalled();
    expect(host.exit).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await sent;
    expect(JSON.parse(output())).toEqual({ jsonrpc: '2.0', id: 0, result });
    expect(close).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it.each(['timeout', 'EPIPE'])('bounds the final flush after memory handoff on %s', async reason => {
    const stdout = new Writable({ write() { /* the late reply stays queued */ } });
    const { host, transport, memory, dispose } = fixture({ stdout });
    await transport.start();
    const request = memory.runRequest(() => new Promise<void>(resolve => setTimeout(resolve, 5_000)));
    const sent = request.then(() => transport.send({ jsonrpc: '2.0', id: 0, result }));
    host.stdin.end(initialize);
    await jest.advanceTimersByTimeAsync(5_000);
    await sent;
    expect(host.exit).not.toHaveBeenCalled();
    if (reason === 'EPIPE') {
      stdout.emit('error', { code: reason });
    } else {
      await jest.advanceTimersByTimeAsync(3_999);
      expect(host.exit).not.toHaveBeenCalled();
    }
    await jest.advanceTimersByTimeAsync(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledTimes(1);
    expect(host.exit).toHaveBeenCalledWith(reason === 'EPIPE' ? 0 : 1);
  });

  it('hands a stalled RPC to the memory drain at the deadline and retains refused work', async () => {
    const { host, transport, memory, dispose } = fixture();
    await transport.start();
    const request = memory.runRequest(() => new Promise<void>(resolve => setTimeout(resolve, 35_000)));
    host.stdin.end(initialize);
    await jest.advanceTimersByTimeAsync(4_000);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(memory.getSummary().state).toBe('quiescing');
    await jest.advanceTimersByTimeAsync(31_000);
    await request;
    expect(memory.getSummary().state).toBe('refused');
    expect(host.exit).not.toHaveBeenCalled();
    host.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(0);
    expect(host.exit).toHaveBeenCalledWith(0);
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

  it('ignores stream errors and EOF while refused until a later signal retries', async () => {
    const { host, memory, transport, dispose } = fixture();
    let retained = true;
    memory.registerOwner({ hasRetainedMemoryWork: () => retained, flushPendingSaves: async () => {} });
    host.stdin.emit('end');
    await jest.advanceTimersByTimeAsync(5_000);
    expect(memory.getSummary().state).toBe('refused');
    host.stdin.emit('error', { code: 'ECONNRESET' });
    host.stdout.emit('error', { code: 'EPIPE' });
    host.stderr.emit('error', { code: 'EIO' });
    host.stdin.emit('close');
    await jest.advanceTimersByTimeAsync(5_000);
    expect(memory.getSummary().state).toBe('refused');
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(transport.close).not.toHaveBeenCalled();
    expect(host.exit).not.toHaveBeenCalled();
    retained = false;
    host.emit('SIGTERM');
    await jest.advanceTimersByTimeAsync(0);
    expect(host.exit).toHaveBeenCalledWith(0);
  });

  it('reports failed transport teardown without starting cleanup again', async () => {
    const { host, close, dispose } = fixture();
    close.mockRejectedValue(new Error('close failed'));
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
