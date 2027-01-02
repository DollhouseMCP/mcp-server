import { writeSync } from 'node:fs';
import { PACKAGE_VERSION } from '../generated/version.js';

const usage = `Usage: mcp-server [options]
       mcp-server connect [options]

Run DollhouseMCP over stdio by default. Also available as dollhousemcp.

  -v, -V, --version         Print the version and exit
  -h, --help                Show this help and exit
  --http, --streamable-http Start the Streamable HTTP server
  --web                     Start the standalone web console
  --port=<number>           Set the HTTP or web console port
  --no-open                 Skip opening the web console in a browser
  connect --help            Show client connection options
`;

export function cliInfo(args: readonly string[]): string | undefined {
  for (const arg of args) {
    if (arg === '-' || arg === '--' || !arg.startsWith('-')) return undefined;
    if (arg === '--version' || arg === '-v' || arg === '-V') return `${PACKAGE_VERSION}\n`;
    if (arg === '--help' || arg === '-h') return usage;
  }
  return undefined;
}

interface StdoutIO {
  platform: NodeJS.Platform;
  write(fd: number, buffer: Buffer, offset: number, length: number): number;
  wait(): void;
  exit(code: number): never;
}

const stdout: StdoutIO = {
  platform: process.platform,
  write: writeSync,
  wait: () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5),
  exit: code => process.exit(code),
};

function writeChunk(buffer: Buffer, offset: number, io: StdoutIO): number {
  try {
    return io.write(1, buffer, offset, buffer.length - offset);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // As in StdioShutdown, Windows can report a broken output pipe as EOF.
    if (code === 'EPIPE' || (io.platform === 'win32' && code === 'EOF')) io.exit(0);
    if (code === 'EINTR' || code === 'EAGAIN' || code === 'EWOULDBLOCK') return 0;
    throw error;
  }
}

export function writeStdoutAndExit(output: string, io = stdout): never {
  const buffer = Buffer.from(output, 'utf8');
  let offset = 0;
  let stalls = 0;
  while (offset < buffer.length) {
    const written = writeChunk(buffer, offset, io);
    if (written === 0) {
      // Bound backpressure without spinning or falling through to server startup.
      if (++stalls > 20) io.exit(1);
      io.wait();
      continue;
    }
    offset += written;
    stalls = 0;
  }
  return io.exit(0);
}
