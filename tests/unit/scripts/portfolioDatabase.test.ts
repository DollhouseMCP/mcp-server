import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { resolvePortfolioUser } from '../../../scripts/lib/portfolioDatabase.js';
import { exportPath, planExport, writeExport } from '../../../scripts/lib/portfolioExport.js';
import { parseImportItem, planImport } from '../../../scripts/lib/portfolioImport.js';
import { resolveImportDirectory } from '../../../src/cli/portfolio-import.js';
import { CANARY_USERNAME, CANARY_USER_UUID } from '../../../src/database/internalUsers.js';
import { MIGRATION_MARKER_FILENAME } from '../../../src/paths/LegacyDetectingPathResolver.js';
import { ElementType } from '../../../src/portfolio/types.js';

let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'portfolio-db-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

describe('database import source', () => {
  it('follows the local user, flat fallback and migration marker without recording a decision', async () => {
    const env = { DOLLHOUSE_HOME_DIR: home, DOLLHOUSE_USER: 'alice' };
    const legacy = join(home, '.dollhouse');
    const portfolio = join('users', 'alice', 'portfolio');
    expect(await resolveImportDirectory(env)).toBe(join(home, 'DollhouseMCP', portfolio));
    await mkdir(legacy);
    expect(await resolveImportDirectory(env)).toBe(join(legacy, 'portfolio'));
    await writeFile(join(legacy, MIGRATION_MARKER_FILENAME), '');
    expect(await resolveImportDirectory(env)).toBe(join(legacy, portfolio));
  });

  it('recognizes flat and per-user roots from the environment but reads --portfolio-dir directly', async () => {
    const env = { DOLLHOUSE_PORTFOLIO_DIR: home };
    expect(await resolveImportDirectory(env)).toBe(home);
    const nested = join(home, 'users', 'local-user', 'portfolio');
    await mkdir(nested, { recursive: true });
    expect(await resolveImportDirectory(env)).toBe(nested);
    expect(await resolveImportDirectory(env, home)).toBe(home);
  });

  it('only reads regular files at the root and in supported memory folders', async () => {
    const root = join(home, 'portfolio');
    const memories = join(root, 'memories');
    const outside = join(home, 'outside');
    const folders = ['system', 'adapters', '2026-01-12', 'backups', '.backups', 'system.bak', 'misc', 'system/backups'];
    await Promise.all(folders.map(async folder => {
      const dir = join(memories, folder);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'day.yaml'), `metadata:\n  name: ${folder}\n`);
    }));
    await writeFile(join(memories, 'legacy.yml'), 'entries: []');
    await mkdir(outside);
    const externalFile = join(outside, 'private.yaml');
    await writeFile(externalFile, 'name: private');
    await symlink(outside, join(root, 'skills'), 'junction');
    await symlink(outside, join(memories, '2026-01-13'), 'junction');
    await symlink(externalFile, join(memories, 'system', 'linked.yaml'));
    const items = await planImport(root);
    expect(items.map(item => item.name).sort((a, b) => a.localeCompare(b)))
      .toEqual(['2026-01-12', 'adapters', 'legacy', 'system']);
  });

  it.each([ElementType.SKILL, ElementType.TEMPLATE, ElementType.AGENT])(
    'uses %s validation context and metadata identity for code examples', type => {
      const content = '---\nname: CI/CD\ntags: [demo]\n---\neval(expression)\nsubprocess.run(args)';
      expect(parseImportItem(type, 'source.md', content)).toMatchObject({
        name: 'CI/CD', content, metadata: { tags: ['demo'] },
      });
    },
  );

  it('distinguishes missing or blank names from literal defaults', () => {
    expect(parseImportItem(ElementType.SKILL, 'fallback.md', 'No header').name).toBe('fallback');
    expect(parseImportItem(ElementType.AGENT, 'bot.md', '---\nname: "  "\n---\n').name).toBe('bot');
    expect(parseImportItem(ElementType.MEMORY, 'system/a.yml', 'metadata:\n  name: ""').name).toBe('a');
    expect(parseImportItem(ElementType.MEMORY, 'b.yaml', 'name: Unnamed Memory').name).toBe('Unnamed Memory');
  });

  it('rejects both sources of a duplicate before any upsert', async () => {
    await mkdir(join(home, 'skills'));
    const source = '---\nname: Shared Name\n---\n';
    await writeFile(join(home, 'skills', 'z.md'), source);
    await writeFile(join(home, 'skills', 'a.md'), source);
    await expect(planImport(home)).rejects.toThrow('Duplicate element skills/Shared Name in a.md and z.md');
  });
});

describe('shared portfolio identity', () => {
  it('uses the server subject resolver and never retries rejected identities as local names', async () => {
    const resolveUserForSub = jest.fn<(sub: string) => Promise<string>>()
      .mockResolvedValueOnce('owner').mockRejectedValueOnce(new Error('detached'));
    const service = { resolveUserForSub };
    await expect(resolvePortfolioUser(service, 'github_42')).resolves.toBe('owner');
    expect(resolveUserForSub).toHaveBeenCalledWith('github_42');
    await expect(resolvePortfolioUser(service, 'github_43')).rejects.toThrow('detached');
    expect(resolveUserForSub).toHaveBeenCalledTimes(2);
  });

  it('guards reserved usernames and linked internal IDs', async () => {
    const service = { resolveUserForSub: async () => CANARY_USER_UUID };
    await expect(resolvePortfolioUser(service, CANARY_USERNAME)).rejects.toThrow('reserved');
    await expect(resolvePortfolioUser(service, 'github_42')).rejects.toThrow('internal');
  });
});

describe('database export', () => {
  const skill = (name: string) => ({
    name, rawContent: `---\nname: ${JSON.stringify(name)}\n---\n`, elementType: 'skills', memoryEntriesOutOfSync: true,
  });

  it('allocates distinct names consistently across order, existing suffixes and filters', () => {
    const rows = [skill('CI/CD'), skill('CI-CD'), skill('CI-CD-2')];
    const plan = planExport(rows, home);
    expect(planExport([...rows].reverse(), home)).toEqual(plan);
    expect(plan).toEqual([
      { filePath: join(home, 'skills', 'ci-cd.md'), content: skill('CI-CD').rawContent },
      { filePath: join(home, 'skills', 'ci-cd-2.md'), content: skill('CI-CD-2').rawContent },
      { filePath: join(home, 'skills', 'ci-cd--2.md'), content: skill('CI/CD').rawContent },
    ]);
    expect(planExport([skill('CI/CD'), { ...skill('CI-CD'), rawContent: null }], home)).toEqual([plan.at(-1)]);
  });

  it('round-trips filename-only names despite normalization and collisions, rejecting stale companions', async () => {
    const rows = ['DailyNote', 'daily-note'].map(name => ({ ...skill(name), rawContent: 'Body without a name' }));
    const plan = planExport(rows, home);
    await Promise.all(plan.map(item => writeExport(item, false)));
    const items = await planImport(home);
    expect(new Set(items.map(item => item.name))).toEqual(new Set(['DailyNote', 'daily-note']));
    expect(items.map(item => item.content)).toEqual(rows.map(row => row.rawContent));
    await writeFile(plan[0].filePath, 'Different bytes');
    await expect(planImport(home)).rejects.toThrow('stale export identity');
  });

  it('restores legacy row names even when the filename stem or another row matches the metadata', async () => {
    const original = skill('Code Reviewer');
    const legacy = { ...original, name: 'reviewer', rawContent: original.rawContent + 'Legacy version' };
    const memory = {
      name: 'OldNote', rawContent: 'name: New Note\nentries: []\n', elementType: 'memories',
      memoryType: 'system', memoryEntriesOutOfSync: false,
    };
    const plan = planExport([original, legacy, memory], home);
    await Promise.all(plan.map(item => writeExport(item, false)));
    const items = await planImport(home);
    expect(items).toHaveLength(3);
    for (const row of [original, legacy, memory]) {
      expect(items).toContainEqual(expect.objectContaining({ name: row.name, content: row.rawContent }));
    }
    await writeFile(join(home, 'skills', 'reviewer.md'), original.rawContent);
    await expect(planImport(home)).rejects.toThrow('stale export identity');
  });

  it('rejects a companion name that the database would silently truncate', async () => {
    const [item] = planExport([{ ...skill('Review'), name: 'reviewer' }], home);
    const record = JSON.parse(item.nameRecord!);
    const nameRecord = JSON.stringify({ ...record, name: 'a'.repeat(101) });
    await writeExport({ ...item, nameRecord }, false);
    await expect(planImport(home)).rejects.toThrow('Noncanonical export identity');
  });

  it('clears an obsolete companion when a named document replaces a nameless export', async () => {
    const [first] = planExport([{ ...skill('DailyNote'), rawContent: 'Untitled' }], home);
    await writeExport(first, false);
    const [replacement] = planExport([skill('Daily Note')], home);
    await writeExport(replacement, true);
    expect(await planImport(home)).toMatchObject([{ name: 'Daily Note' }]);
  });

  it('keeps unnamed memory bytes and source-folder classification', async () => {
    const [item] = planExport([{
      name: 'AdapterNote', rawContent: 'entries: []', elementType: 'memories',
      memoryType: 'adapter', memoryEntriesOutOfSync: false,
    }], home);
    await writeExport(item, false);
    expect(await planImport(home)).toMatchObject([{
      name: 'AdapterNote', content: 'entries: []', file: join('adapters', 'adapter-note.yaml'),
    }]);
  });

  it('keeps traversal strings and punctuation inside the type directory', () => {
    const directory = join(home, 'skills');
    expect(() => exportPath(directory, '../skills-other/file.md')).toThrow('inside');
    expect(() => exportPath(directory, resolve(home, 'file.md'))).toThrow('inside');
    expect(() => planExport([{ ...skill('A'), elementType: '../' }], home)).toThrow('Invalid element type');
    expect(planExport([skill('../../CI/CD'), skill('!!!')], home).map(item => item.filePath))
      .toEqual([join(directory, 'unnamed.md'), join(directory, 'ci-cd.md')]);
  });

  it('rejects stale selected memories and preserves current YAML byte for byte', () => {
    const row = { ...skill('Snapshot'), elementType: 'memories', rawContent: 'name: Snapshot\n' };
    expect(() => planExport([skill('A'), row], home)).toThrow('memory_entries_out_of_sync');
    expect(planExport([{ ...row, rawContent: null }], home)).toHaveLength(0);
    expect(planExport([{ ...row, memoryEntriesOutOfSync: false }], home)).toEqual([
      { filePath: join(home, 'memories', 'snapshot.yaml'), content: row.rawContent },
    ]);
  });

  it('refuses linked directories and never overwrites through a file link', async () => {
    const outside = join(home, 'outside');
    const output = join(home, 'output');
    const directory = join(output, 'skills');
    const [item] = planExport([skill('A')], output);
    await mkdir(outside);
    await mkdir(output);
    await symlink(outside, directory, 'junction');
    await expect(writeExport(item, true)).rejects.toThrow();
    await rm(directory);
    await mkdir(directory);
    const original = join(outside, 'safe.md');
    await writeFile(original, 'unchanged');
    await symlink(original, item.filePath);
    expect(await writeExport(item, false)).toBe('skipped');
    expect(await writeExport(item, true)).toBe('exported');
    expect(await readFile(item.filePath, 'utf8')).toBe(item.content);
    expect(await readFile(original, 'utf8')).toBe('unchanged');
  });
});
