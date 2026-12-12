import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MIGRATION_MARKER_FILENAME } from '../../../src/paths/LegacyDetectingPathResolver.js';
import { FlatToPerUserMigration } from '../../../src/storage/migrations/flat-to-per-user/FlatToPerUserMigration.js';

describe('FlatToPerUserMigration recovery', () => {
  let home: string;
  let root: string;
  let source: string;
  let target: string;
  let marker: string;
  const user = 'alice';
  const payload = 'only copy of these instructions';
  const migration = () => new FlatToPerUserMigration(root, user);
  const failure = (code: string) => Object.assign(new Error(code), { code });

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'flat-layout-'));
    root = path.join(home, '.dollhouse');
    source = path.join(root, 'portfolio', 'skills');
    target = path.join(root, 'users', user, 'portfolio', 'skills');
    marker = path.join(root, MIGRATION_MARKER_FILENAME);
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'keep.md'), payload, { mode: 0o600 });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(home, { recursive: true, force: true });
  });

  async function assertUnpublished() {
    await expect(fs.lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  }

  async function expectRetained() {
    await assertUnpublished();
    expect(await fs.readFile(path.join(source, 'keep.md'), 'utf8')).toBe(payload);
  }

  function failRename(from: string, code: string) {
    const rename = fs.rename;
    return jest.spyOn(fs, 'rename').mockImplementation(async (src, dest) => {
      if (src === from) {
        throw failure(code);
      }
      return rename(src, dest);
    });
  }

  it('rejects unsafe user IDs even without the CLI', () => {
    expect(() => new FlatToPerUserMigration(root, '../bob')).toThrow(/invalid userId/i);
    expect(() => new FlatToPerUserMigration(root, 'shared')).toThrow(/invalid userId/i);
  });

  it.each(['EACCES', 'EPERM', 'EIO', 'ELOOP'])('propagates %s while inspecting input before moving anything', async code => {
    const open = fs.open;
    const spy = jest.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (file === path.join(source, 'keep.md')) {
        throw failure(code);
      }
      return open(file, flags, mode);
    });
    await expect(migration().preview()).rejects.toMatchObject({ code });
    expect(await migration().execute()).toMatchObject({ success: false, movedCount: 0, errors: [code] });
    spy.mockRestore();
    await expectRetained();
  });

  it('aborts all moves up front on a late, nonempty destination', async () => {
    const state = path.join(root, 'state');
    const destination = path.join(root, 'users', user, 'state');
    await fs.mkdir(state);
    await fs.mkdir(destination, { recursive: true });
    await fs.writeFile(path.join(state, 'same'), 'flat');
    await fs.writeFile(path.join(destination, 'same'), 'other');
    await expect(migration().preview()).rejects.toThrow(/not empty/);
    expect(await migration().execute()).toMatchObject({ success: false, movedCount: 0 });
    expect(await fs.readFile(path.join(destination, 'same'), 'utf8')).toBe('other');
    expect(await fs.readFile(path.join(state, 'same'), 'utf8')).toBe('flat');
    await expectRetained();
  });

  it('does not overwrite a destination file', async () => {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, 'other');
    expect((await migration().execute()).success).toBe(false);
    expect(await fs.readFile(target, 'utf8')).toBe('other');
    await expectRetained();
  });

  it.each(['portfolio/skills/nested', 'users', 'users/alice', 'users/alice/portfolio/skills'])(
    'refuses linked components at %s', async relative => {
      const other = path.join(home, 'other');
      const link = path.join(root, relative);
      await fs.mkdir(other);
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(other, link, 'junction');
      await expect(migration().preview()).rejects.toThrow(/symbolic link/);
      expect((await migration().execute()).success).toBe(false);
      expect(await fs.readdir(other)).toEqual([]);
      await expectRetained();
    },
  );

  it('never copies after an unrelated rename error', async () => {
    failRename(source, 'EPERM');
    expect(await migration().execute()).toMatchObject({ success: false, errors: ['EPERM'] });
    await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    await expectRetained();
  });

  it('retries an interrupted exclusive cross-device copy without exposing partial files', async () => {
    failRename(source, 'EXDEV');
    const originalMode = (await fs.stat(path.join(source, 'keep.md'))).mode & 0o777;
    const open = fs.open;
    const spy = jest.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (String(file).endsWith('keep.md') && flags === 'wx') {
        throw failure('ENOSPC');
      }
      return open(file, flags, mode);
    });
    expect(await migration().execute()).toMatchObject({ success: false, errors: ['ENOSPC'] });
    spy.mockRestore();
    await expectRetained();
    expect(await fs.readdir(path.dirname(target))).toEqual([]);
    expect(await migration().execute()).toMatchObject({ success: true, movedCount: 1 });
    expect(await fs.readFile(path.join(target, 'keep.md'), 'utf8')).toBe(payload);
    expect((await fs.stat(path.join(target, 'keep.md'))).mode & 0o777).toBe(originalMode);
    await expect(fs.lstat(source)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('resumes after publication and interrupted source retirement without merging', async () => {
    failRename(source, 'EXDEV');
    const unlink = fs.unlink;
    const spy = jest.spyOn(fs, 'unlink').mockImplementation(async file => {
      if (file === path.join(source, 'keep.md')) {
        throw failure('EIO');
      }
      return unlink(file);
    });
    expect(await migration().execute()).toMatchObject({ success: false, errors: ['EIO'] });
    spy.mockRestore();
    await expectRetained();
    expect(await fs.readFile(path.join(target, 'keep.md'), 'utf8')).toBe(payload);
    expect((await migration().execute()).success).toBe(true);
    await expect(fs.lstat(source)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('recovers a failed marker rename only for the original canonical root and user', async () => {
    const rename = fs.rename;
    const spy = jest.spyOn(fs, 'rename').mockImplementation(async (src, dest) => {
      if (dest === marker) {
        throw failure('EIO');
      }
      return rename(src, dest);
    });
    expect(await migration().execute()).toMatchObject({ success: false, movedCount: 1, errors: ['EIO'] });
    spy.mockRestore();
    await assertUnpublished();
    const wrong = new FlatToPerUserMigration(root, 'bob');
    await expect(wrong.preview()).rejects.toThrow(/another root or user/);
    expect((await wrong.execute()).success).toBe(false);
    const moved = path.join(home, 'different-root');
    await fs.rename(root, moved);
    expect((await new FlatToPerUserMigration(moved, user).execute()).success).toBe(false);
    await fs.rename(moved, root);
    await assertUnpublished();
    expect(await migration().execute()).toMatchObject({ success: true, movedCount: 0 });
    expect(JSON.parse(await fs.readFile(marker, 'utf8'))).toMatchObject({ userId: user, movedCount: 1 });
    expect(await fs.readFile(path.join(target, 'keep.md'), 'utf8')).toBe(payload);
    expect(await migration().execute()).toMatchObject({ success: true, movedCount: 0 });
  });
});
