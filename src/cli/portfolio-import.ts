import { createReadStream } from 'node:fs';
import { lstat, open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { parseArgs } from 'node:util';
import yaml from 'js-yaml';
import { STDIO_DEFAULT_USER_ID } from '../context/StdioSession.js';
import { LegacyDetectingPathResolver } from '../paths/LegacyDetectingPathResolver.js';
import { PerUserPathResolver } from '../paths/PerUserPathResolver.js';
import { resolveDataDirectory } from '../paths/resolveDataDirectory.js';
import { validateUserId } from '../paths/validateUserId.js';
import {
  chunkPortfolio, IMPORT_FILE_BYTES, ImportFileTooLargeError, ImportSourceError,
  isPortfolioBackupDirectory, parsePortfolioBundle,
  PORTFOLIO_IMPORT_PATH, PORTFOLIO_TYPES, readPortfolioFolder,
} from '../web-console/ui/portfolio-import-source.js';
import {
  importIssueMessages, type ImportTransport, outcomeText, projectedQuotaWarning, quotaText, runPortfolioImport, validationIssueText,
} from '../web-console/ui/portfolio-import-runner.js';

export const PORTFOLIO_USAGE = `Usage
  dollhouse-portfolio import --url HTTPS_ORIGIN [--portfolio-dir PATH | --bundle FILE]
    [--dry-run | --commit] [--on-conflict skip|overwrite|rename] [--token-stdin]

The default source follows your local portfolio layout and DOLLHOUSE_PORTFOLIO_DIR.
Dry-run and skip are the defaults. Add --commit to apply the import.
Use the dh_session value from your signed-in Console session in DOLLHOUSE_CONSOLE_SESSION
or pipe it to --token-stdin. Set DOLLHOUSE_CONSOLE_CSRF to the matching dh_csrf value.`;

// The export size estimate is 32 MiB. Allow extra room for JSON escaping and envelope metadata.
const MAX_BUNDLE_MIB = 64;
const MAX_BUNDLE_BYTES = MAX_BUNDLE_MIB * 1024 * 1024;

const OPTIONS = {
  url: { type: 'string' },
  'portfolio-dir': { type: 'string' },
  bundle: { type: 'string' },
  'dry-run': { type: 'boolean' },
  commit: { type: 'boolean' },
  'on-conflict': { type: 'string' },
  'token-stdin': { type: 'boolean' },
} as const;

function parseOptions(args: string[]) {
  if (args[0] !== 'import') throw new ImportSourceError(PORTFOLIO_USAGE);
  const { values, tokens } = parseArgs({ args: args.slice(1), options: OPTIONS, tokens: true });
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw new ImportSourceError(PORTFOLIO_USAGE);
    seen.add(token.name);
  }
  if (values.bundle !== undefined && values['portfolio-dir'] !== undefined) {
    throw new ImportSourceError('Choose either --bundle or --portfolio-dir.');
  }
  if (values['dry-run'] && values.commit) throw new ImportSourceError('Choose either --dry-run or --commit.');
  const conflict = values['on-conflict'] ?? 'skip';
  if (conflict !== 'skip' && conflict !== 'overwrite' && conflict !== 'rename') {
    throw new ImportSourceError('Choose skip, overwrite, or rename with --on-conflict.');
  }
  return { values, conflict } as const;
}

function consoleOrigin(value: string | undefined): string {
  let url: URL | undefined;
  try {
    url = new URL(value ?? '');
  } catch {
    // The supplied value may contain credentials. Report a fixed message below.
  }
  if (url?.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ImportSourceError('Set --url to the HTTPS origin of your hosted Console.');
  }
  return url.origin;
}

function validCredential(value: string): boolean {
  return value.length > 0 && value.length <= 3500 && /^[A-Za-z0-9_-]+$/u.test(value);
}

function localUserId(env: NodeJS.ProcessEnv): string {
  return validateUserId(env.DOLLHOUSE_USER?.trim() || STDIO_DEFAULT_USER_ID);
}

/** Both import CLIs read the local stdio portfolio, independently of the destination identity. */
export async function resolveImportDirectory(env: NodeJS.ProcessEnv, explicit?: string): Promise<string> {
  if (explicit !== undefined) {
    if (!explicit.trim()) throw new ImportSourceError('Provide a non-empty --portfolio-dir.');
    return resolve(explicit);
  }
  const configured = env.DOLLHOUSE_PORTFOLIO_DIR?.trim();
  if (configured) {
    // An explicit root may be a flat portfolio directory or a per-user layout.
    const root = resolve(configured);
    const users = await lstat(join(root, 'users')).catch(() => null);
    if (!users?.isDirectory()) return root;
    const directory = new PerUserPathResolver(root).getUserPortfolioDir(localUserId(env));
    const portfolio = await lstat(directory).catch(() => null);
    return portfolio?.isDirectory() ? directory : root;
  }

  const homeDir = env.DOLLHOUSE_HOME_DIR?.trim() || homedir();
  if (!isAbsolute(homeDir)) throw new ImportSourceError('Set DOLLHOUSE_HOME_DIR to an absolute path or pass --portfolio-dir.');
  const legacyRoot = join(homeDir, '.dollhouse');
  const portfolioRoot = resolveDataDirectory('portfolio-root', { env, homeDir });
  const resolver = await LegacyDetectingPathResolver.detect({ legacyRoot, portfolioRoot });
  return resolver.getUserPortfolioDir(resolver.getLayout() === 'per-user' ? localUserId(env) : STDIO_DEFAULT_USER_ID);
}

async function* portfolioFiles(root: string, parent = ''): AsyncGenerator<{
  path: string; text: () => Promise<string>;
}> {
  const entries = await readdir(join(root, parent), { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name.startsWith('.')) continue;
    const path = parent ? `${parent}/${entry.name}` : entry.name;
    if (entry.isDirectory() && !isPortfolioBackupDirectory(entry.name) && (parent || PORTFOLIO_TYPES.has(entry.name))) {
      yield* portfolioFiles(root, path);
    } else if (entry.isFile()) {
      yield { path, text: () => readLocalFile(join(root, path)) };
    }
  }
}

async function readLocalFile(absolute: string): Promise<string> {
  const file = await open(absolute, 'r');
  try {
    const stats = await file.stat();
    if (!stats.isFile()) throw new Error('Could not read element file.');
    if (stats.size > IMPORT_FILE_BYTES) throw new ImportFileTooLargeError();
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

async function readBundle(path: string): Promise<string> {
  const stats = await stat(path);
  if (!stats.isFile()) throw new ImportSourceError('Pass a regular portfolio export file to --bundle.');
  const tooLarge = `The --bundle file exceeds ${MAX_BUNDLE_MIB} MiB. Export a smaller selection or import from a folder.`;
  if (stats.size > MAX_BUNDLE_BYTES) throw new ImportSourceError(tooLarge);
  // The end offset is inclusive. One extra byte detects growth after stat without an unbounded read.
  const bytes = await buffer(createReadStream(path, { end: MAX_BUNDLE_BYTES }));
  if (bytes.length > MAX_BUNDLE_BYTES) throw new ImportSourceError(tooLarge);
  return bytes.toString('utf8');
}

function transport(origin: string, session: string, csrf: string, fetcher: typeof fetch): ImportTransport['send'] {
  return async (body, key) => {
    const response = await fetcher(`${origin}/api/v1${PORTFOLIO_IMPORT_PATH}`, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(120_000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        origin,
        cookie: `dh_session=${session}; dh_csrf=${csrf}`,
        'x-csrf-token': csrf,
        'x-console-request': '1',
        'idempotency-key': key,
      },
      body: JSON.stringify(body),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return { status: response.status, headers: response.headers };
    }
    return { status: response.status, body: await response.json().catch(() => null) };
  };
}

type CliDependencies = {
  env: NodeJS.ProcessEnv;
  readToken: () => Promise<string>;
  write: (line: string) => void;
  fetcher?: typeof fetch;
  wait?: NonNullable<ImportTransport['wait']>;
};

type ImportSummary = Awaited<ReturnType<typeof runPortfolioImport>>;

function reportCounts(write: CliDependencies['write'], summary: ImportSummary, commit: boolean): void {
  write(`${commit ? 'Import results' : 'Dry-run preview'} · ${outcomeText(summary.totals)}`);
  const activeTypes = Object.entries(summary.byType).filter(([, counts]) => Object.values(counts).some(count => count > 0));
  for (const [type, counts] of activeTypes) write(`  ${type} · ${outcomeText(counts)}`);
  if (summary.completed) write(`${commit ? 'Confirmed' : 'Estimated'} quota impact · ${quotaText(summary)}`);
}

function reportChunkPreview(write: CliDependencies['write'], summary: ImportSummary): void {
  const warning = projectedQuotaWarning(summary);
  if (warning) write(warning);
  write('Each chunk is previewed against current hosted usage. Final counts may change as earlier chunks consume quota or add matching names.');
}

function reportImport(
  write: CliDependencies['write'],
  summary: ImportSummary,
  commit: boolean,
  chunkCount: number,
): number {
  reportCounts(write, summary, commit);
  for (const note of importIssueMessages(summary)) write(note);
  if (summary.totals.invalid) write(validationIssueText(summary));
  if (!commit && chunkCount > 1) reportChunkPreview(write, summary);
  if (summary.failure) write(summary.failure);
  if (!chunkCount) write('No elements are ready to send. Check your source directory or export.');
  return summary.failure || !chunkCount || (commit && summary.totals.invalid > 0) ? 1 : 0;
}

export async function runPortfolioCli(args: string[], deps: CliDependencies): Promise<number> {
  try {
    if (args.includes('--help') || args.includes('-h')) {
      deps.write(PORTFOLIO_USAGE);
      return 0;
    }
    const { values, conflict } = parseOptions(args);
    const origin = consoleOrigin(values.url);
    const session = (values['token-stdin'] ? await deps.readToken() : deps.env.DOLLHOUSE_CONSOLE_SESSION ?? '').trim();
    const csrf = (deps.env.DOLLHOUSE_CONSOLE_CSRF ?? '').trim();
    if (!validCredential(session) || !validCredential(csrf)) {
      throw new ImportSourceError('Provide a signed-in Console session token and its matching CSRF token. See --help.');
    }
    const source = values.bundle === undefined
      ? await readPortfolioFolder(
        portfolioFiles(await resolveImportDirectory(deps.env, values['portfolio-dir'])), yaml,
      )
      : parsePortfolioBundle(await readBundle(values.bundle));
    const plan = chunkPortfolio(source, yaml);
    const mode = values.commit ? 'commit' : 'dry_run';
    const summary = await runPortfolioImport(plan, mode, conflict, {
      send: transport(origin, session, csrf, deps.fetcher ?? fetch), progress: deps.write, wait: deps.wait,
    });
    return reportImport(deps.write, summary, values.commit === true, plan.chunks.length);
  } catch (error) {
    // Filesystem, argument parser, and network errors can contain private input.
    deps.write(error instanceof ImportSourceError ? error.message : 'Could not prepare the import. Check your options and source path. See --help.');
    return 1;
  }
}
