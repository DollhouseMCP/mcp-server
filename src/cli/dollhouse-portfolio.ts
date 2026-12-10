#!/usr/bin/env node
import { stdin, stdout } from 'node:process';
import { runPortfolioCli } from './portfolio-import.js';
import { logger } from '../utils/logger.js';
import { ImportSourceError } from '../web-console/ui/portfolio-import-source.js';

async function readToken(): Promise<string> {
  if (stdin.isTTY) throw new ImportSourceError('Pipe the session token to --token-stdin or set DOLLHOUSE_CONSOLE_SESSION.');
  stdin.setEncoding('utf8');
  let token = '';
  for await (const chunk of stdin) {
    if (token.length + chunk.length > 3502) throw new ImportSourceError('The supplied session token is too long.');
    token += chunk;
  }
  return token;
}

// Layout diagnostics may include local filesystem paths.
logger.setMinLevel('error');
process.exitCode = await runPortfolioCli(process.argv.slice(2), {
  env: process.env, readToken, write: line => { stdout.write(line + '\n'); },
});
