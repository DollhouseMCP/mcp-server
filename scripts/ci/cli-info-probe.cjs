// Shared by the built-entry Jest matrix and the opt-in packed-entry CI check.
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const windows = process.platform === 'win32';
const timeout = 5_000;

/** @param {NodeJS.ErrnoException} error */
function reportCleanup(error) {
  if (error.code !== 'ESRCH') console.error('CLI cleanup failed', error);
}

/** @param {import('node:child_process').ChildProcessWithoutNullStreams} child */
async function stopProbe(child) {
  if (!child.pid || child.pid <= 1) return;
  const live = child.exitCode === null && child.signalCode === null;
  if (!windows) {
    // Only our detached group. A wrapper can exit before its descendants close
    // the pipes. Processes that leave the group require runner containment.
    process.kill(-child.pid, 'SIGKILL');
  } else if (live) {
    // Node's open handle avoids taskkill on a recycled PID. No portable tree
    // kill on Windows: release the pipes and leave orphans to the runner.
    child.once('error', reportCleanup);
    child.kill('SIGKILL');
  }
  if (live) await once(child, 'exit', { signal: AbortSignal.timeout(1_000) });
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @param {string} expected
 * @returns {Promise<bigint>} Monotonic nanoseconds from spawn through exit.
 */
async function probeInfo(command, args, cwd, env, expected) {
  const bytes = Buffer.from(expected);
  const start = process.hrtime.bigint();
  const child = spawn(command, args, {
    cwd, env, stdio: 'pipe', detached: !windows,
    windowsVerbatimArguments: command === env.ComSpec,
  });
  const streams = [child.stdin, child.stdout, child.stderr];
  let closed = false;
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      /** @type {bigint | undefined} */
      let elapsed;
      let offset = 0;
      timer = setTimeout(() => reject(new Error(`CLI hung for ${timeout} ms`)), timeout);
      child.on('error', reject);
      // Leave stdin untouched. Compare incrementally without retaining output.
      for (const stream of streams) stream.on('error', reject);
      child.stdout.on('data', chunk => {
        if (!bytes.subarray(offset, offset + chunk.length).equals(chunk)) {
          reject(new Error(`Unexpected CLI stdout at byte ${offset}`));
        }
        offset += chunk.length;
      });
      child.stderr.once('data', chunk => reject(new Error(`CLI stderr: ${chunk.subarray(0, 4096)}`)));
      child.once('exit', () => { elapsed = process.hrtime.bigint() - start; });
      child.once('close', (code, signal) => {
        closed = true;
        if (code !== 0 || signal || elapsed === undefined) return reject(new Error(`CLI exit: ${code}/${signal}`));
        if (offset !== bytes.length) return reject(new Error(`Incomplete CLI stdout: ${offset} bytes`));
        if (process.hrtime.bigint() - start >= BigInt(timeout) * 1_000_000n) {
          return reject(new Error('CLI hang deadline exceeded'));
        }
        resolve(elapsed);
      });
    });
  } finally {
    clearTimeout(timer);
    if (!closed) {
      // Only reached on rejection. Keep the original diagnostic even if cleanup fails.
      try {
        await stopProbe(child);
      } catch (error) {
        reportCleanup(/** @type {NodeJS.ErrnoException} */ (error));
        child.unref();
      }
    }
    for (const stream of streams) {
      try {
        stream.destroy();
      } catch (error) {
        console.error('CLI pipe cleanup failed', error);
      }
    }
  }
}

module.exports = { probeInfo };
