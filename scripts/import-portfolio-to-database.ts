#!/usr/bin/env node
/** CLI-only operator tool. Re-running upserts existing elements by type and name. */
import { parseArgs } from 'node:util';
import { resolveImportDirectory } from '../src/cli/portfolio-import.js';
import { ElementType } from '../src/portfolio/types.js';
import { DatabaseMemoryStorageLayer } from '../src/storage/DatabaseMemoryStorageLayer.js';
import { DatabaseStorageLayer } from '../src/storage/DatabaseStorageLayer.js';
import { USER_HELP, withPortfolioDatabase, type PortfolioDatabase } from './lib/portfolioDatabase.js';
import { planImport, type ImportItem } from './lib/portfolioImport.js';

const { values } = parseArgs({ options: {
  user: { type: 'string' },
  'portfolio-dir': { type: 'string' },
  'dry-run': { type: 'boolean' },
  verbose: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} });

async function importElements(plan: ImportItem[], { db, userId }: PortfolioDatabase): Promise<void> {
  const layers = new Map(Object.values(ElementType).map(type => [
    type, type === ElementType.MEMORY
      ? new DatabaseMemoryStorageLayer(db, () => userId)
      : new DatabaseStorageLayer(db, () => userId, type),
  ]));
  let failed = 0;
  await plan.reduce(async (previous, item) => {
    await previous;
    try {
      const layer = layers.get(item.type)!;
      await layer.writeContent(item.type, item.name, item.content, item.metadata, { importSourcePath: item.file });
      if (values.verbose) console.log(`  [imported] ${item.type}/${item.name}`);
    } catch (error) {
      failed++;
      console.error(`  [FAILED] ${item.type}/${item.file}: ${error instanceof Error ? error.message : error}`);
    }
  }, Promise.resolve());
  console.log(`Imported: ${plan.length - failed}`);
  if (failed) throw new Error(`${failed} elements failed to import.`);
}

async function main(): Promise<void> {
  if (values.help) {
    console.log(`Usage: npm run db:import -- --user USER [--portfolio-dir PATH] [--dry-run] [--verbose]
${USER_HELP}
The source defaults to the local portfolio (DOLLHOUSE_USER or local-user).
--portfolio-dir reads that directory directly. Duplicate names within a type abort import.
A matching .*.dollhouse-name.json record restores the database name. Otherwise use metadata or the filename stem.
Set DOLLHOUSE_DATABASE_URL and DOLLHOUSE_DATABASE_ADMIN_URL for live imports.`);
    return;
  }
  const directory = await resolveImportDirectory(process.env, values['portfolio-dir']);
  console.log(`Portfolio directory: ${directory}`);
  const plan = await planImport(directory);
  if (!plan.length) {
    console.log('No element files found in portfolio directory. Nothing to import.');
    return;
  }
  console.log('Elements found:');
  for (const type of Object.values(ElementType)) {
    const count = plan.filter(item => item.type === type).length;
    if (count) console.log(`  ${type}: ${count}`);
  }
  console.log(`  Total: ${plan.length}`);
  if (values['dry-run']) {
    if (values.verbose) {
      for (const item of plan) console.log(`  [dry-run] ${item.type}/${item.name} (${item.file})`);
    }
    console.log('Dry run complete. No changes were made.');
    return;
  }
  await withPortfolioDatabase(values.user, connection => importElements(plan, connection));
  console.log('All elements imported successfully.');
}

try {
  await main();
} catch (error) {
  console.error('Import failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
