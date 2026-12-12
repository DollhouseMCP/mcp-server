import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import path from 'node:path';
import os from 'node:os';

let notify: (_event: string, filename: string) => void;
let entries: string[] = [];
const watch = jest.fn((_directory: string, _options: unknown, callback: typeof notify) => {
  notify = callback;
  return { close: jest.fn(), on: jest.fn(), unref: jest.fn() };
});
jest.unstable_mockModule('node:fs', () => ({
  watch, accessSync: jest.fn(), mkdirSync: jest.fn(),
  readdirSync: () => entries.map(name => ({ name, isFile: () => true })),
  statSync: () => ({ mtimeMs: 1 }),
}));
const { FileWatchService } = await import('../../../src/services/FileWatchService.js');

describe('Unpublished definition stages', () => {
  let service: InstanceType<typeof FileWatchService>;
  beforeEach(() => {
    jest.useFakeTimers();
    entries = [];
    service = new FileWatchService();
  });
  afterEach(() => { service.dispose(); jest.useRealTimers(); });

  it('ignores native stage events while publishing completed definitions', () => {
    const handler = jest.fn();
    service.watchDirectory(path.join(os.tmpdir(), 'watch-stages'), handler);
    notify('rename', '.definition.md.random.tmp');
    notify('rename', 'definition.md');
    jest.advanceTimersByTime(600);
    expect(handler.mock.calls).toEqual([['definition.md']]);
  });

  it('ignores stages in polling snapshots while publishing completed definitions', () => {
    watch.mockImplementationOnce(() => { throw Object.assign(new Error('unsupported'), { code: 'ENOSYS' }); });
    const handler = jest.fn();
    service.watchDirectory(path.join(os.tmpdir(), 'poll-stages'), handler);
    entries = ['.definition.md.random.tmp', 'definition.md'];
    jest.advanceTimersByTime(10000);
    expect(handler.mock.calls).toEqual([['definition.md']]);
  });
});
