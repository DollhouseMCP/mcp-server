#!/usr/bin/env node
/** CLI-only operator tool. Exports the stored bytes of consistent element heads. */
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { withUserRead } from '../src/database/rls.js';
import { elements } from '../src/database/schema/elements.js';
import { ElementType } from '../src/portfolio/types.js';
import { USER_HELP, withPortfolioDatabase, type PortfolioDatabase } from './lib/portfolioDatabase.js';
import { planExport, writeExport, type ExportItem } from './lib/portfolioExport.js';

const { values } = parseArgs({ options: {
  user: { type: 'string' },
  'output-dir': { type: 'string' },
  type: { type: 'string', multiple: true },
  name: { type: 'string', multiple: true },
  overwrite: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  verbose: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} });

function resolveDefaultOutputDir(): string {
  const configured = process.env.DOLLHOUSE_PORTFOLIO_DIR;
  if (configured) return path.resolve(configured);
  return path.join(process.env.DOLLHOUSE_HOME_DIR || os.homedir(), '.dollhouse', 'portfolio');
}

async function queryElements({ db, userId }: PortfolioDatabase, types: string[], names?: string[]) {
  return withUserRead(db, userId, tx => tx
    .select({
      name: elements.name,
      elementType: elements.elementType,
      memoryEntriesOutOfSync: elements.memoryEntriesOutOfSync,
      memoryType: elements.memoryType,
      // Keep all names for stable collision numbering without fetching unrelated documents.
      rawContent: names?.length
        ? sql<string | null>`case when ${inArray(elements.name, names)} then ${elements.rawContent} end`
        : elements.rawContent,
    })
    .from(elements)
    .where(and(eq(elements.userId, userId), inArray(elements.elementType, types))));
}

async function exportElements(plan: ExportItem[]): Promise<void> {
  const counts = { exported: 0, skipped: 0, failed: 0 };
  await plan.reduce(async (previous, item) => {
    await previous;
    try {
      const status = await writeExport(item, values.overwrite === true);
      counts[status]++;
      if (values.verbose) console.log(`  [${status}] ${item.filePath}`);
    } catch (error) {
      counts.failed++;
      console.error(`  [FAILED] ${item.filePath}: ${error instanceof Error ? error.message : error}`);
    }
  }, Promise.resolve());
  console.log(`Exported: ${counts.exported}`);
  if (counts.skipped) console.log(`Skipped: ${counts.skipped} (use --overwrite to replace)`);
  if (counts.failed) throw new Error(`${counts.failed} elements failed to export.`);
  console.log('Export complete.');
}

async function main(): Promise<void> {
  if (values.help) {
    console.log(`Usage: npm run db:export -- --user USER [--output-dir PATH] [--type TYPE] [--name NAME]
  [--overwrite] [--dry-run] [--verbose]
${USER_HELP}
Repeat --type or --name to select multiple elements. Existing files are skipped unless --overwrite is set.
Keep hidden .*.dollhouse-name.json files beside nameless documents to preserve their original identity.
Set DOLLHOUSE_DATABASE_URL and DOLLHOUSE_DATABASE_ADMIN_URL.`);
    return;
  }
  const allTypes: string[] = Object.values(ElementType);
  const types = values.type ?? allTypes;
  for (const type of types) {
    if (!allTypes.includes(type)) throw new Error(`Unknown element type "${type}". Valid types: ${allTypes.join(', ')}`);
  }
  const directory = values['output-dir'] || resolveDefaultOutputDir();
  console.log(`Output directory: ${directory}`);
  const rows = await withPortfolioDatabase(values.user, connection => queryElements(connection, types, values.name));
  const plan = planExport(rows, directory);
  if (!plan.length) {
    console.log('No elements found matching the filters. Nothing to export.');
    return;
  }
  console.log(`Elements found: ${plan.length}`);
  if (values['dry-run']) {
    if (values.verbose) {
      for (const item of plan) console.log(`  [dry-run] ${item.filePath}`);
    }
    console.log('Dry run complete. No files were written.');
    return;
  }
  await exportElements(plan);
}

try {
  await main();
} catch (error) {
  console.error('Export failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
