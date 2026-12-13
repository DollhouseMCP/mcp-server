import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { ElementType } from '../../src/portfolio/types.js';
import { canonicalElementName } from '../../src/storage/ElementNameKeys.js';
import { FrontmatterParser } from '../../src/storage/FrontmatterParser.js';
import type { ElementWriteMetadata } from '../../src/storage/IStorageLayer.js';
import { MemoryMetadataExtractor } from '../../src/storage/MemoryMetadataExtractor.js';

interface SourceFile {
  type: ElementType;
  file: string;
  nameFile?: string;
}

export interface ImportItem extends SourceFile {
  name: string;
  content: string;
  metadata: ElementWriteMetadata;
}

function isMemoryDirectory(name: string): boolean {
  // Only MemoryManager's immediate children. Never descend into backups,
  // .backups, *.bak, or arbitrary subtrees below a recognized directory.
  return name === 'system' || name === 'adapters' || /^\d{4}-\d{2}-\d{2}$/.test(name);
}

async function listFiles(root: string, type: ElementType, subdir = ''): Promise<SourceFile[]> {
  const entries = await readdir(path.join(root, type, subdir), { withFileTypes: true });
  const names = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
  const files: SourceFile[] = entries.filter(entry => entry.isFile() && /\.(?:md|ya?ml)$/i.test(entry.name))
    .map(entry => {
      const companion = nameFileFor(entry.name);
      const nameFile = names.has(companion) ? path.join(subdir, companion) : undefined;
      return { type, file: path.join(subdir, entry.name), nameFile };
    });
  if (type !== ElementType.MEMORY || subdir) return files;

  const folders = entries.filter(entry => entry.isDirectory() && isMemoryDirectory(entry.name));
  const nested = await Promise.all(folders.map(entry => listFiles(root, type, entry.name)));
  return files.concat(nested.flat());
}

export function nameFileFor(filename: string): string {
  return `.${filename}.dollhouse-name.json`;
}

function digest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Legacy imports may have stored the filename stem even when the document declares a different name. */
export function exportNameRecord(type: ElementType, filename: string, content: string, name: string): string | undefined {
  if (parseImportItem(type, filename, content).name === name) return undefined;
  return JSON.stringify({ name, sha256: digest(content) });
}

export function parseImportItem(type: ElementType, file: string, content: string): ImportItem {
  const fallback = path.parse(file).name;
  const data = type === ElementType.MEMORY
    ? MemoryMetadataExtractor.extractMetadata(content, file, fallback)
    : FrontmatterParser.extractMetadata(content, type, file, fallback);
  const { name, author = '', version = '', description = '', tags = [] } = data;
  if (!name) throw new Error(`Cannot determine the name of ${file}`);
  return { type, file, name, content, metadata: { author, version, description, tags } };
}

async function readSource(root: string, type: ElementType, file: string, limit?: number): Promise<string> {
  const source = path.resolve(root, type, file);
  if (!source.startsWith(path.join(root, type) + path.sep) || await realpath(source) !== source) {
    throw new Error(`Unsafe import path: ${source}`);
  }
  const handle = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (limit && (await handle.stat()).size > limit) throw new Error(`Oversized export identity: ${file}`);
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function readItem(root: string, { type, file, nameFile }: SourceFile): Promise<ImportItem> {
  const content = await readSource(root, type, file);
  if (!nameFile) return parseImportItem(type, file, content);
  const record = JSON.parse(await readSource(root, type, nameFile, 4096));
  if (record?.sha256 !== digest(content) || typeof record.name !== 'string' || !record.name.trim()) {
    throw new Error(`Invalid or stale export identity for ${file}. Check ${nameFile} before importing.`);
  }
  // Match DatabaseStorageLayer before duplicate detection. Memory writes use the exact supplied name.
  if (type !== ElementType.MEMORY && canonicalElementName(record.name) !== record.name) {
    throw new Error(`Noncanonical export identity for ${file}. Check ${nameFile} before importing.`);
  }
  return { ...parseImportItem(type, file, content), name: record.name };
}

/** Preflight the same bytes we will upsert, including on dry runs. */
export async function planImport(directory: string): Promise<ImportItem[]> {
  const root = await realpath(directory);
  const entries = await readdir(root, { withFileTypes: true });
  // Dirents exclude symlinks at the type, memory subdirectory and file levels.
  const types = Object.values(ElementType).filter(type =>
    entries.some(entry => entry.isDirectory() && entry.name === type));
  const groups = await Promise.all(types.map(type => listFiles(root, type)));
  const files = groups.flat().sort((a, b) => a.file.localeCompare(b.file));
  const seen = new Map<string, string>();
  const plan: ImportItem[] = [];
  await files.reduce(async (previous, source) => {
    await previous;
    const item = await readItem(root, source);
    const identity = `${item.type}/${item.name}`;
    const first = seen.get(identity);
    if (first) throw new Error(`Duplicate element ${identity} in ${first} and ${item.file}`);
    seen.set(identity, item.file);
    plan.push(item);
  }, Promise.resolve());
  return plan;
}
