// Shared by the built-entry Jest matrix and the opt-in packed-entry CI check.
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const windows = process.platform === 'win32';
const timeout = 5_000;

/** @typedef {{ exitNs: bigint, closeNs: bigint }} ProbeTiming */

/**
 * The wrapper can exit before its output pipes close. The hang deadline
 * applies through close even if the timer callback hasn't run yet.
 * @param {bigint} start
 * @param {bigint | undefined} exit
 * @param {bigint} close
 * @returns {ProbeTiming}
 */
function probeTiming(start, exit, close) {
  if (exit === undefined) throw new Error('CLI closed without an exit event');
  const closeNs = close - start;
  if (closeNs >= BigInt(timeout) * 1_000_000n) throw new Error('CLI hang deadline exceeded');
  return { exitNs: exit - start, closeNs };
}

/** @param {ProbeTiming} timing */
function formatTiming({ exitNs, closeNs }) {
  return `spawn to exit: ${Number(exitNs) / 1e6} ms, spawn to close: ${Number(closeNs) / 1e6} ms`;
}

/** @param {ProbeTiming} timing */
function withinPackedVersionLimit({ exitNs, closeNs }) {
  return exitNs < 500_000_000n && closeNs < 500_000_000n;
}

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
 * @returns {Promise<ProbeTiming>} Monotonic nanoseconds from the same pre-spawn instant.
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
    /** @type {bigint | undefined} */
    let exit;
    /** @type {bigint} */
    const close = await new Promise((resolve, reject) => {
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
      child.once('exit', () => { exit = process.hrtime.bigint(); });
      child.once('close', (code, signal) => {
        const closedAt = process.hrtime.bigint();
        closed = true;
        if (code !== 0 || signal) return reject(new Error(`CLI exit: ${code}/${signal}`));
        if (offset !== bytes.length) return reject(new Error(`Incomplete CLI stdout: ${offset} bytes`));
        resolve(closedAt);
      });
    });
    return probeTiming(start, exit, close);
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

module.exports = { probeInfo, probeTiming, formatTiming, withinPackedVersionLimit };
