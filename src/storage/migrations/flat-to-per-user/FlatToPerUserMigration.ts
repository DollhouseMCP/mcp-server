/**
 * FlatToPerUserMigration — migrates a flat single-user portfolio layout
 * to the per-user multi-user layout.
 *
 * Flat layout (before):
 *   ~/.dollhouse/
 *   ├── portfolio/personas/
 *   ├── portfolio/skills/
 *   ├── portfolio/.backups/
 *   ├── state/activations-*.json
 *   ├── .auth/github_token.enc
 *   └── security/blocked-agents.json
 *
 * Per-user layout (after):
 *   ~/.dollhouse/
 *   ├── users/<userId>/
 *   │   ├── portfolio/personas/
 *   │   ├── portfolio/skills/
 *   │   ├── backups/
 *   │   ├── state/activations-*.json
 *   │   ├── auth/github_token.enc
 *   │   └── security/blocked-agents.json
 *   ├── shared/
 *   └── .dollhouse-per-user-migrated   ← marker file
 *
 * The migration is:
 * - Invoked explicitly via scripts/migrate-to-per-user-layout.ts
 * - Never automatic at startup
 * - Idempotent (safe to re-run — already-moved dirs are skipped)
 * - Partial runs are safe to retry (moves that succeeded stay; remaining retry)
 *
 * @since Step 4.5 Commit 4
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { validateUserId } from '../../../paths/validateUserId.js';
import { withRecoverableFileWriteLock } from '../../../utils/RecoverableFileWriteLock.js';
import { SecurityMonitor } from '../../../security/securityMonitor.js';
import { MIGRATION_MARKER_FILENAME } from '../../../paths/LegacyDetectingPathResolver.js';
import { ElementType } from '../../../portfolio/types.js';

export interface MigrationStatus {
  layout: 'flat' | 'per-user' | 'new-install';
  legacyRoot: string;
  userId?: string;
}

export interface MigrationPreview {
  moves: Array<{ from: string; to: string }>;
  dirsToCreate: string[];
  markerFile: string;
}

export interface MigrationResult {
  success: boolean;
  movedCount: number;
  errors: string[];
}

type Move = MigrationPreview['moves'][number] & { key: string };
interface Entry {
  key: string;
  digest: string;
  phase: 'pending' | 'copying' | 'staged' | 'copied' | 'done';
  stage?: string;
  stageId?: string;
}
interface Journal {
  version: 1;
  root: string;
  userId: string;
  entries: Entry[];
}

async function probe(file: string): Promise<Stats | undefined> {
  try {
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) {
      throw new Error(`Migration refuses symbolic link: ${file}`);
    }
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

async function directory(file: string): Promise<boolean> {
  const stat = await probe(file);
  if (stat && !stat.isDirectory()) {
    throw new Error(`Expected a directory: ${file}`);
  }
  return Boolean(stat);
}

async function syncDirectory(dir: string): Promise<void> {
  // Node does not support opening directory handles for fsync on Windows.
  if (process.platform === 'win32') {
    return;
  }
  const handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function atomicRecord(file: string, record: object): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(record));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temp, file);
    await syncDirectory(path.dirname(file));
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function regularFile(file: string): Promise<boolean> {
  const stat = await probe(file);
  if (stat && !stat.isFile()) {
    throw new Error(`Expected a regular file: ${file}`);
  }
  return Boolean(stat);
}

async function fileDigest(file: string): Promise<string> {
  const hash = createHash('sha256');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk);
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

// Include empty directories, names, permissions and file contents. Probing each
// entry (including during rename preflight) fails closed on links and special files.
async function treeDigest(file: string): Promise<string> {
  const stat = await probe(file);
  if (!stat) {
    throw new Error(`Migration input disappeared: ${file}`);
  }
  const hash = createHash('sha256').update(String(stat.mode & 0o777));
  if (stat.isFile()) {
    return hash.update('file').update(await fileDigest(file)).digest('hex');
  }
  if (!stat.isDirectory()) {
    throw new Error(`Unsupported migration input: ${file}`);
  }
  hash.update('directory');
  for (const name of (await fs.readdir(file)).sort()) {
    hash.update(JSON.stringify([name, await treeDigest(path.join(file, name))]));
  }
  return hash.digest('hex');
}

async function verifyTree(dir: string, digest: string): Promise<void> {
  if (await treeDigest(dir) !== digest) {
    throw new Error(`Migration tree changed or copy verification failed: ${dir}`);
  }
}

async function copyFile(source: string, target: string, mode: number): Promise<void> {
  const input = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const output = await fs.open(target, 'wx', 0o600);
    try {
      for await (const chunk of input.createReadStream({ autoClose: false })) {
        await output.writeFile(chunk);
      }
      await output.chmod(mode & 0o777);
      await output.sync();
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
}

async function copyTree(source: string, target: string, root = false): Promise<void> {
  const stat = await probe(source);
  if (stat?.isFile()) {
    return copyFile(source, target, stat.mode);
  }
  if (!stat?.isDirectory()) {
    throw new Error(`Unsupported migration input: ${source}`);
  }
  if (!root) {
    await fs.mkdir(target, { mode: 0o700 });
  }
  for (const name of await fs.readdir(source)) {
    await copyTree(path.join(source, name), path.join(target, name));
  }
  await fs.chmod(target, stat.mode & 0o777);
  await syncDirectory(target);
}

// After a crash during retirement, only remove remaining entries that are
// still represented byte-for-byte in the verified, durable destination.
async function retireSource(source: string, target: string): Promise<void> {
  const stat = await probe(source);
  if (!stat) {
    return;
  }
  if (stat.isFile() && await regularFile(target)) {
    await verifyTree(source, await treeDigest(target));
    await fs.unlink(source);
    return;
  }
  if (!stat.isDirectory() || !await directory(target)) {
    throw new Error('Source no longer matches the published migration');
  }
  for (const name of await fs.readdir(source)) {
    await retireSource(path.join(source, name), path.join(target, name));
  }
  await fs.rmdir(source);
}

async function assertEmpty(target: string): Promise<void> {
  if (await directory(target) && (await fs.readdir(target)).length > 0) {
    throw new Error(`Migration destination is not empty: ${target}`);
  }
}

function validEntry(entry: Entry): boolean {
  return /^[a-f0-9]{64}$/.test(entry.digest)
    && ['pending', 'copying', 'staged', 'copied', 'done'].includes(entry.phase)
    && (!['copying', 'staged'].includes(entry.phase) || /^\.migration-[a-f0-9-]{36}$/.test(entry.stage ?? ''));
}

export class FlatToPerUserMigration {
  private readonly userId: string;
  private readonly legacyRoot: string;
  private readonly userRoot: string;
  private readonly marker: string;
  private readonly journal: string;

  constructor(legacyRoot: string, userId: string) {
    this.userId = validateUserId(userId);
    this.legacyRoot = path.resolve(legacyRoot);
    this.userRoot = path.join(this.legacyRoot, 'users', this.userId);
    this.marker = path.join(this.legacyRoot, MIGRATION_MARKER_FILENAME);
    this.journal = `${this.marker}.journal`;
  }

  async status(): Promise<MigrationStatus> {
    const legacyRoot = this.legacyRoot;
    if (!await directory(legacyRoot)) {
      return { layout: 'new-install', legacyRoot };
    }
    if (await regularFile(this.marker)) {
      const marker = JSON.parse(await fs.readFile(this.marker, 'utf8')) as { userId: string };
      if (marker.userId !== this.userId) {
        throw new Error('Migration marker belongs to another user');
      }
      return { layout: 'per-user', legacyRoot, userId: this.userId };
    }
    return { layout: 'flat', legacyRoot };
  }

  private candidates(): Move[] {
    const pairs = [
      ...Object.values(ElementType).map(type => [path.join('portfolio', type), path.join('portfolio', type)]),
      [path.join('portfolio', '.backups'), 'backups'], ['state', 'state'], ['.auth', 'auth'], ['security', 'security'],
    ];
    return pairs.map(([key, destination]) => ({
      key, from: path.join(this.legacyRoot, key), to: path.join(this.userRoot, destination),
    }));
  }

  private directories(): string[] {
    return [
      path.dirname(this.userRoot), this.userRoot, path.join(this.userRoot, 'portfolio'),
      ...['state', 'auth', 'backups', 'security'].map(dir => path.join(this.userRoot, dir)),
      path.join(this.legacyRoot, 'shared'),
    ];
  }

  private async validateRoots(root: string): Promise<void> {
    if (!await directory(this.legacyRoot) || await fs.realpath(this.legacyRoot) !== root) {
      throw new Error('Migration root changed');
    }
    await directory(path.join(this.legacyRoot, 'portfolio'));
    for (const dir of this.directories()) {
      if (await directory(dir) && await fs.realpath(dir) !== path.join(root, path.relative(this.legacyRoot, dir))) {
        throw new Error('Unexpected canonical migration destination');
      }
    }
  }

  private async readJournal(root: string): Promise<Journal | undefined> {
    if (!await regularFile(this.journal)) {
      return undefined;
    }
    const saved = JSON.parse(await fs.readFile(this.journal, 'utf8')) as Journal;
    if (saved.version !== 1 || saved.root !== root || saved.userId !== this.userId) {
      throw new Error('Migration journal belongs to another root or user');
    }
    const keys = new Set(this.candidates().map(move => move.key));
    if (!Array.isArray(saved.entries) || !saved.entries.every(entry => validEntry(entry) && keys.delete(entry.key))) {
      throw new Error('Invalid migration journal');
    }
    return saved;
  }

  private async preflight(): Promise<Journal> {
    const root = await fs.realpath(this.legacyRoot);
    const saved = await this.readJournal(root);
    await this.validateRoots(root);
    const entries: Entry[] = [];
    for (const move of this.candidates()) {
      const entry = saved?.entries.find(item => item.key === move.key);
      if (entry) {
        await this.checkMove(move, entry);
        entries.push(entry);
        continue;
      }
      await assertEmpty(move.to);
      if (await directory(move.from)) {
        if (saved) {
          throw new Error('New source appeared after migration started');
        }
        entries.push({ key: move.key, digest: await treeDigest(move.from), phase: 'pending' });
      }
    }
    return { version: 1, root, userId: this.userId, entries };
  }

  async preview(): Promise<MigrationPreview> {
    if ((await this.status()).layout !== 'flat') {
      return { moves: [], dirsToCreate: [], markerFile: this.marker };
    }
    const { entries } = await this.preflight();
    const pending = new Set(entries.filter(entry => entry.phase !== 'done').map(entry => entry.key));
    const moves = this.candidates().filter(move => pending.has(move.key)).map(({ from, to }) => ({ from, to }));
    return { moves, dirsToCreate: this.directories(), markerFile: this.marker };
  }

  private async checkMove(move: Move, entry: Entry): Promise<void> {
    const source = await directory(move.from);
    if (entry.phase === 'done' && source) {
      throw new Error('A completed migration source reappeared');
    }
    if (entry.phase === 'copying' || (entry.phase === 'pending' && source)) {
      await assertEmpty(move.to);
      await verifyTree(move.from, entry.digest);
      return;
    }
    if (entry.phase === 'staged') {
      await verifyTree(move.from, entry.digest);
      const stage = path.join(path.dirname(move.to), entry.stage!);
      if (await directory(stage)) {
        await verifyTree(stage, entry.digest);
        await assertEmpty(move.to);
        return;
      }
    }
    // A rename may have committed just before its journal update.
    await verifyTree(move.to, entry.digest);
  }

  async execute(): Promise<MigrationResult> {
    const result: MigrationResult = { success: false, movedCount: 0, errors: [] };
    try {
      const status = await this.status();
      if (status.layout === 'new-install') {
        throw new Error('No legacy root found — nothing to migrate');
      }
      if (status.layout === 'flat') {
        const lock = `${this.journal}.lock`;
        await directory(lock);
        await withRecoverableFileWriteLock(lock, () => this.runLocked(result));
      }
      result.success = true;
    } catch (error) {
      result.errors.push(error instanceof Error ? error.message : String(error));
    }
    SecurityMonitor.logSecurityEvent({
      type: 'PORTFOLIO_INITIALIZATION',
      severity: result.success ? 'LOW' : 'MEDIUM',
      source: 'FlatToPerUserMigration',
      details: result.success ? `Migration complete: ${result.movedCount} items moved` : result.errors.join('; '),
    });
    return result;
  }

  private async runLocked(result: MigrationResult): Promise<void> {
    if ((await this.status()).layout === 'per-user') {
      return;
    }
    const plan = await this.preflight();
    await atomicRecord(this.journal, plan);
    for (const dir of this.directories()) {
      if (!await directory(dir)) {
        await fs.mkdir(dir, { mode: 0o700 });
        await syncDirectory(path.dirname(dir));
      }
    }
    for (const entry of plan.entries) {
      if (entry.phase !== 'done') {
        const move = this.candidates().find(candidate => candidate.key === entry.key)!;
        await this.completeMove(plan, move, entry);
        result.movedCount++;
      }
    }
    // Recheck all completed destinations and all absent sources before publishing.
    if (!await regularFile(this.journal)) {
      throw new Error('Migration journal disappeared');
    }
    const final = await this.preflight();
    if (final.entries.length !== plan.entries.length || final.entries.some(entry => entry.phase !== 'done')) {
      throw new Error('Migration journal is incomplete');
    }
    if (await regularFile(this.marker)) {
      throw new Error('Unexpected migration marker');
    }
    await atomicRecord(this.marker, {
      version: 1, migratedAt: new Date().toISOString(), userId: this.userId, movedCount: plan.entries.length,
    });
  }

  private async completeMove(plan: Journal, move: Move, entry: Entry): Promise<void> {
    await this.validateRoots(plan.root);
    await this.checkMove(move, entry);
    if (entry.phase === 'copying') {
      await this.discardPartialCopy(plan, move, entry);
      entry.phase = 'pending';
    }
    if (entry.phase === 'pending' && await directory(move.from)) {
      // A pre-existing empty directory is safe to remove. rmdir itself fails
      // if another writer populated it after preflight.
      if (await directory(move.to)) {
        await fs.rmdir(move.to);
      }
      try {
        await fs.rename(move.from, move.to);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
          throw error;
        }
        await this.stageCopy(plan, move, entry);
      }
    }
    if (entry.phase === 'staged') {
      await this.publishCopy(plan, move, entry);
    }
    await syncDirectory(path.dirname(move.to));
    await verifyTree(move.to, entry.digest);
    if (entry.phase === 'copied') {
      await retireSource(move.from, move.to);
    }
    await syncDirectory(path.dirname(move.from));
    entry.phase = 'done';
    await atomicRecord(this.journal, plan);
  }

  private async discardPartialCopy(plan: Journal, move: Move, entry: Entry): Promise<void> {
    await this.validateRoots(plan.root);
    const stage = path.join(path.dirname(move.to), entry.stage!);
    const stat = await probe(stage);
    if (!stat) {
      return;
    }
    if (!stat.isDirectory() || entry.stageId !== `${stat.dev}:${stat.ino}`) {
      throw new Error('Temporary migration directory changed');
    }
    await fs.rm(stage, { recursive: true });
    await syncDirectory(path.dirname(stage));
  }

  private async stageCopy(plan: Journal, move: Move, entry: Entry): Promise<void> {
    await this.validateRoots(plan.root);
    const name = `.migration-${randomUUID()}`;
    const stage = path.join(path.dirname(move.to), name);
    await fs.mkdir(stage, { mode: 0o700 });
    const stat = await fs.lstat(stage);
    entry.phase = 'copying';
    entry.stage = name;
    entry.stageId = `${stat.dev}:${stat.ino}`;
    await atomicRecord(this.journal, plan);
    try {
      await copyTree(move.from, stage, true);
      await this.validateRoots(plan.root);
      await verifyTree(stage, entry.digest);
      await syncDirectory(path.dirname(stage));
    } catch (error) {
      await this.discardPartialCopy(plan, move, entry);
      throw error;
    }
    delete entry.stageId;
    entry.phase = 'staged';
    await atomicRecord(this.journal, plan);
  }

  private async publishCopy(plan: Journal, move: Move, entry: Entry): Promise<void> {
    await this.validateRoots(plan.root);
    await this.checkMove(move, entry);
    const stage = path.join(path.dirname(move.to), entry.stage!);
    if (await directory(stage)) {
      await fs.rename(stage, move.to);
    }
    await syncDirectory(path.dirname(move.to));
    await verifyTree(move.to, entry.digest);
    entry.phase = 'copied';
    delete entry.stage;
    await atomicRecord(this.journal, plan);
  }
}
