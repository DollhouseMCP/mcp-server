import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { logger } from '../../../src/utils/logger.js';
import { FileOperationsService } from '../../../src/services/FileOperationsService.js';
import { FileLockManager } from '../../../src/security/fileLockManager.js';
import { ElementStorageLayer } from '../../../src/storage/ElementStorageLayer.js';

// Windows refuses rename-over-open-file; these two races require POSIX replacement semantics.
const itWithOpenFileRename = process.platform === 'win32' ? it.skip : it;

describe('Exclusive definition publication', () => {
  let directory: string;
  let destination: string;
  let files: FileOperationsService;
  const content = '---\nname: Published\ndescription: Complete definition\n---\nComplete body';
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'exclusive-publication-'));
    destination = path.join(directory, 'published.md');
    files = new FileOperationsService(new FileLockManager());
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  it.each([['link', 'callback'], ['fallback', 'callback'], ['link', 'audit'], ['fallback', 'audit'], ['fallback', 'close']] as const)(
    'propagates EEXIST after %s publication from %s', async (mode, failure) => {
      const fault = Object.assign(new Error('post-publication failure'), { code: 'EEXIST' });
      if (mode === 'fallback') jest.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }));
      if (failure === 'audit') {
        const audit = SecurityMonitor.logSecurityEvent.bind(SecurityMonitor);
        jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(event => {
          if (event.type === 'FILE_WRITTEN') throw fault;
          audit(event);
        });
      }
      if (failure === 'close') {
        const open = fs.open.bind(fs);
        jest.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
          const handle = await open(...args);
          if (String(args[0]) === destination) {
            const close = handle.close.bind(handle);
            jest.spyOn(handle, 'close').mockImplementationOnce(async () => { await close(); throw fault; });
          }
          return handle;
        });
      }
      await expect(files.createFileExclusive(destination, content, {
        onWritten: () => { if (failure === 'callback') throw fault; },
      })).rejects.toBe(fault);
      expect(await fs.readFile(destination, 'utf8')).toBe(content);
      expect(await fs.readdir(directory)).toEqual(['published.md']);
    });

  it('propagates a private stage-open collision instead of reporting an occupied destination', async () => {
    const fault = Object.assign(new Error('stage collision'), { code: 'EEXIST' });
    jest.spyOn(fs, 'open').mockRejectedValueOnce(fault);
    await expect(files.createFileExclusive(destination, content)).rejects.toBe(fault);
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it('does not publish or retain partial bytes when writing the stage fails', async () => {
    const warnings = jest.spyOn(logger, 'warn');
    const open = fs.open.bind(fs);
    jest.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      const write = handle.writeFile.bind(handle);
      jest.spyOn(handle, 'writeFile').mockImplementation(async () => {
        await write('partial');
        throw Object.assign(new Error('write failed'), { code: 'EIO' });
      });
      return handle;
    });
    await expect(files.createFileExclusive(destination, content)).rejects.toMatchObject({ code: 'EIO' });
    expect(await fs.readdir(directory)).toEqual([]);
    expect(warnings.mock.calls.some(([message]) => message === 'Could not remove exclusive-create temporary file')).toBe(false);
  });

  it('keeps the stage invisible to a scan until publication and reports published stat', async () => {
    const open = fs.open.bind(fs);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    jest.spyOn(fs, 'open').mockImplementationOnce(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      const write = handle.writeFile.bind(handle);
      jest.spyOn(handle, 'writeFile').mockImplementationOnce(async (...writeArgs: Parameters<typeof handle.writeFile>) => {
        await write(...writeArgs);
        entered();
        await held;
      });
      return handle;
    });
    const onWritten = jest.fn();
    const operation = files.createFileExclusive(destination, content, { onWritten });
    await started;
    try {
      const layer = new ElementStorageLayer(files, { elementDir: directory, fileExtension: '.md', scanCooldownMs: 0 });
      expect(await layer.listSummaries()).toEqual([]);
      expect(await fs.readdir(directory)).toEqual([expect.stringMatching(/^\.published\.md\..+\.tmp$/u)]);
    } finally { release(); }
    expect(await operation).toBe(true);
    const stat = await fs.stat(destination);
    expect(onWritten).toHaveBeenCalledWith({ mtimeMs: stat.mtimeMs, sizeBytes: stat.size });
    expect(await fs.readdir(directory)).toEqual(['published.md']);
  });

  it('preserves an occupant and removes the completed stage after EEXIST', async () => {
    await fs.writeFile(destination, 'occupant');
    const link = jest.spyOn(fs, 'link');
    expect(await files.createFileExclusive(destination, content)).toBe(false);
    expect(link).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(destination, 'utf8')).toBe('occupant');
    expect(await fs.readdir(directory)).toEqual(['published.md']);
  });

  it('falls back to exclusive direct creation when hard links are unavailable', async () => {
    jest.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }));
    expect(await files.createFileExclusive(destination, content)).toBe(true);
    expect(await fs.readFile(destination, 'utf8')).toBe(content);
    expect(await files.createFileExclusive(destination, 'replacement')).toBe(false);
    expect(fs.link).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(destination, 'utf8')).toBe(content);
    expect(await fs.readdir(directory)).toEqual(['published.md']);
  });
  it('does not warn about a failed write when the fallback destination already exists', async () => {
    await fs.writeFile(destination, 'occupant');
    jest.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), {code: 'ENOTSUP'}));
    const warnings = jest.spyOn(logger, 'warn');
    expect(await files.createFileExclusive(destination, content)).toBe(false);
    expect(await fs.readFile(destination, 'utf8')).toBe('occupant');
    expect(warnings.mock.calls.some(([message]) => message === 'Failed direct exclusive write; destination left in place')).toBe(false);
    expect(await fs.readdir(directory)).toEqual(['published.md']);
  });

  it.each([false, true])('preserves requested mode and latin1 bytes (EPERM fallback=%s)', async fallback => {
    if (fallback) jest.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'EPERM' }));
    const bytes = Buffer.from([0, 0x41, 0x7f, 0x80, 0xff, 0x0a]);
    expect(await files.createFileExclusive(destination, bytes.toString('latin1'), { mode: 0o600, encoding: 'latin1' })).toBe(true);
    expect(await fs.readFile(destination)).toEqual(bytes);
    if (process.platform !== 'win32') expect((await fs.stat(destination)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(directory)).toEqual([path.basename(destination)]);
  });

  it.each([false, true])('applies mode to every inode before writing bytes (EPERM fallback=%s)', async fallback => {
    if (fallback) jest.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), { code: 'EPERM' }));
    const open = fs.open.bind(fs);
    const writtenPaths: string[] = [];
    jest.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      const write = handle.writeFile.bind(handle);
      jest.spyOn(handle, 'writeFile').mockImplementationOnce(async (...writeArgs: Parameters<typeof handle.writeFile>) => {
        expect(args[1]).toBe('wx');
        expect(args[2]).toBe(0o600);
        const beforeWrite = await handle.stat();
        expect(beforeWrite.size).toBe(0);
        if (process.platform !== 'win32') expect(beforeWrite.mode & 0o777).toBe(0o600);
        writtenPaths.push(String(args[0]));
        return write(...writeArgs);
      });
      return handle;
    });
    expect(await files.createFileExclusive(destination, content, { mode: 0o600 })).toBe(true);
    expect(writtenPaths).toHaveLength(fallback ? 2 : 1);
    expect(path.dirname(writtenPaths[0])).toBe(path.dirname(destination));
    expect(path.basename(writtenPaths[0])).toMatch(/^\.published\.md\..+\.tmp$/u);
    if (fallback) expect(writtenPaths[1]).toBe(destination);
  });

  it('reports the created inode when the destination is replaced immediately after linking', async () => {
    const link = fs.link.bind(fs);
    let created!: {mtimeMs: number; sizeBytes: number};
    jest.spyOn(fs, 'link').mockImplementationOnce(async (stage, target) => {
      await link(stage, target);
      const written = await fs.stat(stage);
      created = {mtimeMs: written.mtimeMs, sizeBytes: written.size};
      const replacement = path.join(directory, 'replacement.md');
      await fs.writeFile(replacement, 'replacement');
      await fs.utimes(replacement, new Date('2001-01-01'), new Date('2001-01-01'));
      await fs.rename(replacement, target);
    });
    const onWritten = jest.fn();
    expect(await files.createFileExclusive(destination, content, {onWritten, mode: 0o600})).toBe(true);
    expect(await fs.readFile(destination, 'utf8')).toBe('replacement');
    expect(onWritten).toHaveBeenCalledWith(created);
  });

  it('reports the open inode in the direct fallback instead of restatting the destination', async () => {
    jest.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), {code: 'EPERM'}));
    const stat = fs.stat.bind(fs);
    jest.spyOn(fs, 'stat').mockImplementation(async (...args: Parameters<typeof fs.stat>) => {
      const actual = await stat(...args);
      return String(args[0]) === destination ? {...actual, mtimeMs: 1, size: 1} as typeof actual : actual;
    });
    const onWritten = jest.fn();
    expect(await files.createFileExclusive(destination, content, {onWritten, mode: 0o600})).toBe(true);
    const written = await stat(destination);
    expect(onWritten).toHaveBeenCalledWith({mtimeMs: written.mtimeMs, sizeBytes: written.size});
  });

  for (const replace of [false, true]) {
    const run = replace ? itWithOpenFileRename : it;
    run(`retains a failed fallback destination and warns (replacement=${replace})`, async () => {
      jest.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), {code: 'ENOSYS'}));
      const open = fs.open.bind(fs);
      const warnings = jest.spyOn(logger, 'warn');
      const spy = jest.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        const handle = await open(...args);
        if (String(args[0]) === destination) {
          const write = handle.writeFile.bind(handle);
          jest.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
            await write('partial');
            if (replace) {
              const other = path.join(directory, 'replacement');
              await fs.writeFile(other, 'concurrent replacement');
              await fs.rename(other, destination);
            }
            throw Object.assign(new Error('fallback write failed'), {code: 'EIO'});
          });
        }
        return handle;
      });
      await expect(files.createFileExclusive(destination, content)).rejects.toMatchObject({code: 'EIO'});
      spy.mockRestore();
      expect(warnings).toHaveBeenCalledWith('Failed direct exclusive write; destination left in place', expect.objectContaining({filePath: destination}));
      if (replace) {
        expect(await fs.readFile(destination, 'utf8')).toBe('concurrent replacement');
      } else {
        expect(await fs.readFile(destination, 'utf8')).toBe('partial');
        expect(await files.createFileExclusive(destination, content)).toBe(false);
      }
    });

  }

  itWithOpenFileRename('preserves a replacement renamed after the old cleanup lstat', async () => {
    jest.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('unsupported'), {code: 'ENOTSUP'}));
    let replaced = false;
    const replace = async () => {
      if (replaced) return;
      const other = path.join(directory, 'replacement');
      await fs.writeFile(other, 'concurrent replacement');
      await fs.rename(other, destination);
      replaced = true;
    };
    const lstat = fs.lstat.bind(fs);
    jest.spyOn(fs, 'lstat').mockImplementation(async (...args: Parameters<typeof fs.lstat>) => {
      const observed = await lstat(...args);
      if (String(args[0]) === destination) await replace();
      return observed;
    });
    const open = fs.open.bind(fs);
    jest.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await open(...args);
      if (String(args[0]) === destination) {
        const write = handle.writeFile.bind(handle);
        jest.spyOn(handle, 'writeFile').mockImplementationOnce(async () => {
          await write('partial');
          throw Object.assign(new Error('failed fallback'), {code: 'EIO'});
        });
        const close = handle.close.bind(handle);
        // The fixed path never lstats the destination; replace at close in that case.
        jest.spyOn(handle, 'close').mockImplementationOnce(async () => {
          try { await replace(); } finally { await close(); }
        });
      }
      return handle;
    });
    const unlink = jest.spyOn(fs, 'unlink');
    await expect(files.createFileExclusive(destination, content)).rejects.toMatchObject({code: 'EIO'});
    expect(await fs.readFile(destination, 'utf8')).toBe('concurrent replacement');
    expect(unlink).not.toHaveBeenCalledWith(destination);
    expect(await fs.readdir(directory)).toEqual(['published.md']);
  });

});
