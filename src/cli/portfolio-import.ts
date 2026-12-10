import { open, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import yaml from 'js-yaml';
import {
  chunkPortfolio, classifyPortfolioFile, IMPORT_FILE_BYTES, ImportFileTooLargeError, ImportSourceError,
  isPortfolioArtifact, parsePortfolioBundle,
  PORTFOLIO_IMPORT_PATH, PORTFOLIO_TYPES, readPortfolioFolder,
} from '../web-console/ui/portfolio-import-source.js';
import {
  importIssueMessages, type ImportTransport, outcomeText, projectedQuotaWarning, quotaText, runPortfolioImport,
} from '../web-console/ui/portfolio-import-runner.js';

export const PORTFOLIO_USAGE = `Usage
  dollhouse-portfolio import --url HTTPS_ORIGIN [--portfolio-dir PATH | --bundle FILE]
    [--dry-run | --commit] [--on-conflict skip|overwrite|rename] [--token-stdin]

The default source is DOLLHOUSE_PORTFOLIO_DIR or ~/.dollhouse/portfolio.
Dry-run and skip are the defaults. Add --commit to apply the import.
Use the dh_session value from your signed-in Console session in DOLLHOUSE_CONSOLE_SESSION
or pipe it to --token-stdin. Set DOLLHOUSE_CONSOLE_CSRF to the matching dh_csrf value.`;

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

async function* portfolioFiles(root: string, parent = ''): AsyncGenerator<{
  path: string; text: () => Promise<string>;
}> {
  const entries = await readdir(join(root, parent), { withFileTypes: true });
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (entry.name.startsWith('.')) continue;
    const path = parent ? `${parent}/${entry.name}` : entry.name;
    if (isPortfolioArtifact(path)) continue;
    if (entry.isDirectory() && (parent || PORTFOLIO_TYPES.includes(entry.name))) {
      yield* portfolioFiles(root, path);
    } else if (entry.isFile() && classifyPortfolioFile(path)) {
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

function reportImport(
  write: CliDependencies['write'],
  summary: Awaited<ReturnType<typeof runPortfolioImport>>,
  commit: boolean,
  chunkCount: number,
): number {
  write(`${commit ? 'Import results' : 'Dry-run preview'} · ${outcomeText(summary.totals)}`);
  const activeTypes = Object.entries(summary.byType).filter(([, counts]) => Object.values(counts).some(count => count > 0));
  for (const [type, counts] of activeTypes) write(`  ${type} · ${outcomeText(counts)}`);
  if (summary.completed) write(`${commit ? 'Confirmed' : 'Estimated'} quota impact · ${quotaText(summary)}`);
  for (const note of importIssueMessages(summary)) write(note);
  if (!commit && chunkCount > 1) {
    const warning = projectedQuotaWarning(summary);
    if (warning) write(warning);
    write('Each chunk is previewed against current hosted usage. Final counts may change as earlier chunks consume quota or add matching names.');
  }
  if (summary.failure) write(`${summary.failure} ${summary.completed} of ${chunkCount} chunks confirmed.`);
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
    const directory = values['portfolio-dir'] ?? deps.env.DOLLHOUSE_PORTFOLIO_DIR ?? join(homedir(), '.dollhouse', 'portfolio');
    const source = values.bundle === undefined
      ? await readPortfolioFolder(portfolioFiles(directory), yaml)
      : parsePortfolioBundle(await readFile(values.bundle, 'utf8'));
    const plan = chunkPortfolio(source);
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
