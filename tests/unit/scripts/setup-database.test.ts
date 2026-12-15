import { expect, it, jest } from '@jest/globals';
import { join } from 'node:path';

const sql = Buffer.from('SELECT 42;\n');
const readFileSync = jest.fn((_path: string) => sql);
const phases: string[] = [];
const execFileSync = jest.fn((_file: string, args: string[], options: { input?: Buffer }) => {
  if (options.input) phases.push('init');
  return args.includes('{{.State.Health.Status}}') ? 'healthy\n' : '';
});
const spawnSync = jest.fn(() => {
  phases.push('migrate');
  return { status: 0 };
});
jest.unstable_mockModule('node:fs', () => ({ readFileSync }));
jest.unstable_mockModule('node:child_process', () => ({ execFileSync, spawnSync }));

it('passes workspace paths literally and pipes init SQL before and after migration', async () => {
  const cwd = join(process.cwd(), 'db setup & $(example)');
  const workingDirectory = jest.spyOn(process, 'cwd').mockReturnValue(cwd);
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await import('../../../scripts/setup-database.js');
  } finally {
    workingDirectory.mockRestore();
    log.mockRestore();
  }

  expect(execFileSync).toHaveBeenCalledWith('docker', [
    'compose', '-f', join(cwd, 'docker', 'docker-compose.db.yml'), 'up', '-d',
  ], expect.any(Object));
  expect(readFileSync).toHaveBeenCalledWith(join(cwd, 'docker', 'init-db.sql'));
  const init = ['exec', '-i', 'dollhousemcp-postgres', 'psql', '-U', 'dollhouse', '-d', 'dollhousemcp'];
  expect(execFileSync).toHaveBeenCalledWith('docker', init, expect.objectContaining({ input: sql }));
  expect(phases).toEqual(['init', 'migrate', 'init']);
  for (const [, , options] of execFileSync.mock.calls) {
    expect(options).not.toHaveProperty('shell');
    if (options.input) expect(options.input).toEqual(sql);
  }
});
