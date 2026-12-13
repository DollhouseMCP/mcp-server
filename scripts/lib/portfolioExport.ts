import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ElementType } from '../../src/portfolio/types.js';
import { ELEMENT_FILE_EXTENSIONS } from '../../src/storage/elementFileExtensions.js';
import { normalizeElementStorageIdentity } from '../../src/utils/filesystem.js';
import { exportNameRecord, nameFileFor } from './portfolioImport.js';

interface ExportRow {
  name: string;
  elementType: string;
  memoryEntriesOutOfSync: boolean;
  memoryType?: string | null;
  /** A null projection reserves a filename for a row outside the name filter. */
  rawContent: string | null;
}

export interface ExportItem {
  filePath: string;
  content: string;
  nameRecord?: string;
  memoryFolder?: string;
}

export function exportPath(typeDir: string, filename: string): string {
  const directory = path.resolve(typeDir);
  const target = path.resolve(directory, filename);
  if (!target.startsWith(directory + path.sep) || path.dirname(target) !== directory || path.basename(target) !== filename) {
    throw new Error('Export path must be a file directly inside the element directory.');
  }
  return target;
}

function exportStem(name: string): string {
  // Leave room for collision suffixes and the extension on 255-byte filesystems.
  const stem = normalizeElementStorageIdentity(name).slice(0, 200);
  return /^(?:con|prn|aux|nul|com\d|lpt\d)$/.test(stem) ? '_' + stem : stem;
}

function compareNames(a: ExportRow, b: ExportRow): number {
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

function memorySubdirectory(memoryType?: string | null): string | undefined {
  if (memoryType === 'system') return 'system';
  if (memoryType === 'adapter') return 'adapters';
  return undefined;
}

function prepareExport(row: ExportRow, type: ElementType, outputDir: string, filename: string): ExportItem {
  // As in readHeadSnapshot, the flag and bytes must come from the same SELECT.
  if (type === ElementType.MEMORY && row.memoryEntriesOutOfSync) {
    throw new Error(`Cannot export memory "${row.name}": memory_entries_out_of_sync. Reconcile the memory before exporting.`);
  }
  const memoryFolder = type === ElementType.MEMORY ? memorySubdirectory(row.memoryType) : undefined;
  const directory = path.resolve(outputDir, type, memoryFolder ?? '');
  const content = row.rawContent!;
  return {
    filePath: exportPath(directory, filename), content, memoryFolder,
    nameRecord: exportNameRecord(type, filename, content, row.name),
  };
}

export function planExport(rows: readonly ExportRow[], outputDir: string): ExportItem[] {
  const counts = new Map<string, number>();
  const plan: ExportItem[] = [];
  // Resolve collisions independently of SQL ordering and --name filters.
  for (const row of [...rows].sort(compareNames)) {
    const type = Object.values(ElementType).find(value => value === row.elementType);
    if (!type) throw new Error('Invalid element type in database.');
    const stem = exportStem(row.name);
    const key = `${type}/${stem}`;
    const ordinal = (counts.get(key) ?? 0) + 1;
    counts.set(key, ordinal);
    if (row.rawContent === null) continue;
    // Normalization collapses all repeated hyphens, so no slug can claim a suffix.
    const suffix = ordinal === 1 ? '' : `--${ordinal}`;
    const filename = stem + suffix + ELEMENT_FILE_EXTENSIONS[type];
    plan.push(prepareExport(row, type, outputDir, filename));
  }
  return plan;
}

async function ensureDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  if (!(await lstat(directory)).isDirectory()) throw new Error(`Unsafe export directory: ${directory}`);
}

async function writeDocument(filePath: string, content: string, overwrite: boolean): Promise<void> {
  if (!overwrite) return writeFile(filePath, content, { flag: 'wx', mode: 0o600 });
  // Replace the directory entry atomically. Never truncate through a symlink or hard link.
  const temporary = exportPath(path.dirname(filePath), `.${randomUUID()}.tmp`);
  await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
  try {
    await rename(temporary, filePath);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function writeExport(item: ExportItem, overwrite: boolean): Promise<'exported' | 'skipped'> {
  const { filePath, content, nameRecord } = item;
  const directory = path.dirname(filePath);
  if (item.memoryFolder) await ensureDirectory(path.dirname(directory));
  await ensureDirectory(directory);
  try {
    await writeDocument(filePath, content, overwrite);
  } catch (error) {
    if (!overwrite && (error as NodeJS.ErrnoException).code === 'EEXIST') return 'skipped';
    throw error;
  }
  const companion = exportPath(directory, nameFileFor(path.basename(filePath)));
  if (nameRecord) {
    await writeDocument(companion, nameRecord, overwrite);
  } else if (overwrite) {
    // A previous export to this path may have depended on a different filename.
    await rm(companion, { force: true });
  }
  return 'exported';
}
