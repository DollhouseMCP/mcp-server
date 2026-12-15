import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { eq, inArray } from 'drizzle-orm';
import { authAccounts, elements, memoryEntries, users } from '../../../src/database/schema/index.js';
import { runDatabaseCli } from '../../helpers/databaseCli.js';
import {
  buildMemoryContent, buildSkillContent, closeTestDb, getTestAdminDb, isDatabaseAvailable,
  TEST_DB_ADMIN_URL, TEST_DB_URL,
} from './test-db-helpers.js';

const externalSub = randomUUID();
const subject = `github_${externalSub}`;
const owner = `cli-${randomUUID()}`;
const sourceOwner = `source-${randomUUID()}`;
const local = `local-${randomUUID()}`;
const environment = {
  DOLLHOUSE_DATABASE_URL: TEST_DB_URL,
  DOLLHOUSE_DATABASE_ADMIN_URL: TEST_DB_ADMIN_URL,
  DOLLHOUSE_DATABASE_SSL: 'disable',
};

describe('portfolio database CLI', () => {
  let home: string;
  let available: boolean;

  beforeAll(async () => {
    available = await isDatabaseAvailable();
    if (!available && process.env.DOLLHOUSE_REQUIRE_TEST_DATABASE === '1') throw new Error('PostgreSQL is required');
  });
  beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'portfolio-db-cli-')); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });
  afterAll(async () => {
    try {
      if (available) {
        const db = getTestAdminDb();
        await db.delete(authAccounts).where(eq(authAccounts.sub, subject));
        await db.delete(users).where(inArray(users.username, [owner, subject, local, sourceOwner]));
      }
    } finally {
      await closeTestDb();
    }
  });

  it('round-trips metadata names and exact content as the linked owner despite a shadow username', async () => {
    if (!available) return;
    const db = getTestAdminDb();
    const [linked, shadow] = await db.insert(users).values([
      { username: owner, displayName: owner }, { username: subject, displayName: subject },
    ]).returning();
    await db.insert(authAccounts).values({ provider: 'github', externalSub, sub: subject, userId: linked.id });
    const source = join(home, 'DollhouseMCP', 'users', 'alice', 'portfolio', 'skills');
    await mkdir(source, { recursive: true });
    const original = buildSkillContent('CI/CD') + '\neval(expression)\nsubprocess.run(args)\n';
    const other = buildSkillContent('CI-CD');
    await writeFile(join(source, 'source.md'), original);
    await writeFile(join(source, 'other.md'), other);
    await runDatabaseCli(home, 'import-portfolio-to-database', ['--user', subject], {
      ...environment, DOLLHOUSE_USER: 'alice',
    });
    const stored = await db.select({ name: elements.name, user: elements.userId }).from(elements)
      .where(inArray(elements.userId, [linked.id, shadow.id]));
    expect(stored).toHaveLength(2);
    expect(stored).toEqual(expect.arrayContaining([
      { name: 'CI/CD', user: linked.id }, { name: 'CI-CD', user: linked.id },
    ]));

    const output = join(home, 'export');
    const args = ['--user', subject, '--output-dir', output];
    await runDatabaseCli(home, 'export-portfolio-from-database', args, environment);
    const directory = join(output, 'skills');
    expect(await readFile(join(directory, 'ci-cd--2.md'), 'utf8')).toBe(original);
    expect(await readFile(join(directory, 'ci-cd.md'), 'utf8')).toBe(other);
    await runDatabaseCli(home, 'export-portfolio-from-database', [...args, '--name', 'CI/CD', '--overwrite'], environment);
    expect(await readFile(join(directory, 'ci-cd.md'), 'utf8')).toBe(other);
  }, 90_000);

  it('preserves nameless definitions and folder-derived memory types through a second import', async () => {
    if (!available) return;
    const source = join(home, 'input');
    const output = join(home, 'output');
    const system = join(source, 'memories', 'system');
    const adapters = join(source, 'memories', 'adapters');
    const skills = join(source, 'skills');
    await Promise.all([system, adapters, skills].map(directory => mkdir(directory, { recursive: true })));
    await writeFile(join(skills, 'DailyNote.md'), 'A nameless definition');
    await writeFile(join(system, 'BootNote.yaml'), 'entries: []\n');
    await writeFile(join(adapters, 'external.yaml'), 'name: External\nentries: []\n');
    const importFolder = (dir: string) => runDatabaseCli(home, 'import-portfolio-to-database',
      ['--user', sourceOwner, '--portfolio-dir', dir], environment);
    const readRows = () => getTestAdminDb().select({
      name: elements.name, memoryType: elements.memoryType, content: elements.rawContent,
    }).from(elements).innerJoin(users, eq(users.id, elements.userId)).where(eq(users.username, sourceOwner));
    await importFolder(source);
    const original = await readRows();
    expect(original).toHaveLength(3);
    expect(original).toEqual(expect.arrayContaining([
      { name: 'DailyNote', memoryType: null, content: 'A nameless definition' },
      { name: 'BootNote', memoryType: 'system', content: 'entries: []\n' },
      { name: 'External', memoryType: 'adapter', content: 'name: External\nentries: []\n' },
    ]));
    await runDatabaseCli(home, 'export-portfolio-from-database', ['--user', sourceOwner, '--output-dir', output], environment);
    expect(await readFile(join(output, 'memories', 'system', 'boot-note.yaml'), 'utf8')).toBe('entries: []\n');
    await importFolder(output);
    const restored = await readRows();
    expect(restored).toHaveLength(3);
    expect(restored).toEqual(expect.arrayContaining(original));
  }, 90_000);

  it('resolves a local username and refuses stale memory bytes even on dry run or overwrite', async () => {
    if (!available) return;
    const source = join(home, 'memories', '2026-01-31');
    await mkdir(source, { recursive: true });
    const original = buildMemoryContent('Daily Note', [{ id: 'one', content: 'first' }]);
    await writeFile(join(source, 'source.yaml'), original);
    await runDatabaseCli(home, 'import-portfolio-to-database', ['--user', local, '--portfolio-dir', home], environment);

    const db = getTestAdminDb();
    const [row] = await db.select({ id: elements.id, name: elements.name, stale: elements.memoryEntriesOutOfSync })
      .from(elements).innerJoin(users, eq(users.id, elements.userId)).where(eq(users.username, local));
    expect(row).toMatchObject({ name: 'Daily Note', stale: false });
    const output = join(home, 'export');
    const args = ['--user', local, '--output-dir', output];
    await runDatabaseCli(home, 'export-portfolio-from-database', args, environment);
    const file = join(output, 'memories', 'daily-note.yaml');
    expect(await readFile(file, 'utf8')).toBe(original);

    // Exercise the real trigger instead of fabricating a stale flag.
    await db.update(memoryEntries).set({ content: 'newer entry' }).where(eq(memoryEntries.memoryId, row.id));
    await writeFile(file, 'preserve this file');
    const refusal = { code: 1, stderr: expect.stringContaining('memory_entries_out_of_sync') };
    await expect(runDatabaseCli(home, 'export-portfolio-from-database', [...args, '--dry-run'], environment))
      .rejects.toMatchObject(refusal);
    await expect(runDatabaseCli(home, 'export-portfolio-from-database', [...args, '--overwrite'], environment))
      .rejects.toMatchObject(refusal);
    expect(await readFile(file, 'utf8')).toBe('preserve this file');
    expect(await readdir(join(output, 'memories'))).toEqual(['daily-note.yaml']);
  }, 120_000);
});
