import { describe, expect, it, jest } from '@jest/globals';
import { cliInfo, writeStdoutAndExit } from '../../../src/cli/info.js';
import { PACKAGE_VERSION } from '../../../src/generated/version.js';

describe('cliInfo', () => {
  it.each([
    ['--version'], ['-v'], ['-V'], ['--version', '--unknown'],
    ['--port=3000', '-v'], ['--version', '--help'],
  ].map(args => ({ args })))('prints the version for $args', ({ args }) => {
    expect(cliInfo(args)).toBe(`${PACKAGE_VERSION}\n`);
  });

  it.each([
    ['--help'], ['-h'], ['--http', '--help'], ['--help', 'connect'], ['--help', '-V'],
  ].map(args => ({ args })))('prints usage for $args', ({ args }) => {
    const help = cliInfo(args);
    expect(help).toMatch(/^Usage: mcp-server \[options\]/u);
    expect(help).toContain('-v, -V, --version');
    expect(help).toContain('-h, --help');
  });

  it.each([
    [], ['--http'], ['--version=1'], ['connect', '--help'], ['connect', '--version'],
    ['-', '--version'], ['--http', '-', '--help'],
    ['--', '--version'], ['--', '--help'], ['unknown', '--help'], ['--http', 'future', '-v'],
  ].map(args => ({ args })))('leaves $args to the runtime', ({ args }) => {
    expect(cliInfo(args)).toBeUndefined();
  });
});

describe('writeStdoutAndExit', () => {
  function fixture(platform: NodeJS.Platform = process.platform) {
    const stopped = new Error('exit');
    const exit = jest.fn((_code: number): never => { throw stopped; });
    const wait = jest.fn<() => void>();
    const write = jest.fn<(fd: number, buffer: Buffer, offset: number, length: number) => number>();
    const run = (output: string) => writeStdoutAndExit(output, { platform, write, exit, wait });
    return { run, write, exit, wait, stopped };
  }

  it('resumes short writes by byte offset even inside a UTF-8 character', () => {
    const { run, write, exit, wait, stopped } = fixture();
    const bytes = Buffer.from('é🐈\n');
    const written: number[] = [];
    write.mockImplementation((fd, buffer, offset, length) => {
      expect(fd).toBe(1);
      expect(offset).toBe(written.length);
      expect(length).toBe(bytes.length - offset);
      written.push(buffer[offset]);
      return 1;
    });
    expect(() => run('é🐈\n')).toThrow(stopped);
    expect(Buffer.from(written)).toEqual(bytes);
    expect(exit).toHaveBeenCalledWith(0);
    expect(wait).not.toHaveBeenCalled();
  });

  it.each(['EINTR', 'EAGAIN', 'EWOULDBLOCK'])('retries %s without losing progress', code => {
    const { run, write, exit, wait, stopped } = fixture();
    write.mockReturnValueOnce(1)
      .mockImplementationOnce(() => { throw Object.assign(new Error(code), { code }); })
      .mockReturnValueOnce(1);
    expect(() => run('ab')).toThrow(stopped);
    expect(write.mock.calls.map(call => call[2])).toEqual([0, 1, 1]);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('resets the stall budget after progress', () => {
    const { run, write, exit, wait, stopped } = fixture();
    let attempts = 0;
    write.mockImplementation(() => ++attempts % 21 === 0 ? 1 : 0);
    expect(() => run('ab')).toThrow(stopped);
    expect(wait).toHaveBeenCalledTimes(40);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('fails on the 21st consecutive stall without another wait', () => {
    const { run, write, exit, wait, stopped } = fixture();
    write.mockImplementation(() => {
      if (write.mock.calls.length > 21) throw new Error('stall limit exceeded');
      return 0;
    });
    expect(() => run('a')).toThrow(stopped);
    expect(write).toHaveBeenCalledTimes(21);
    expect(wait).toHaveBeenCalledTimes(20);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it.each([
    ['linux', 'EPIPE'], ['win32', 'EPIPE'], ['win32', 'EOF'],
  ] as const)('on %s exits successfully for a closed pipe (%s)', (platform, code) => {
    const { run, write, exit, wait, stopped } = fixture(platform);
    write.mockImplementation(() => { throw Object.assign(new Error('closed'), { code }); });
    expect(() => run('a')).toThrow(stopped);
    expect(write).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(wait).not.toHaveBeenCalled();
  });

  it.each([
    ['linux', 'EOF'], ['darwin', 'EOF'], ['linux', 'ENOSPC'], ['linux', 'EBADF'],
    ['win32', 'ENOSPC'], ['win32', 'EBADF'],
  ] as const)('on %s propagates %s without retrying or exiting', (platform, code) => {
    const { run, write, exit, wait } = fixture(platform);
    const error = Object.assign(new Error(code), { code });
    write.mockImplementation(() => { throw error; });
    expect(() => run('a')).toThrow(error);
    expect(write).toHaveBeenCalledTimes(1);
    expect(wait).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
  });
});
