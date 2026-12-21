import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'integrity-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'projects', 'private-project');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'first.jsonl');
  const events = [{ type: 'atis-latch', atis: '1234567890abcdef' },
    { type: 'assistant', requestRef: 'a', requestedModel: 'claude-opus', timestamp: new Date().toISOString(),
      effort: 'high', message: { model: 'claude-haiku', content: [{ type: 'text', text: 'private-text' }],
        usage: { cache_read_input_tokens: 1200, cache_creation_input_tokens: 800, output_tokens_details: { thinking_tokens: 0 } } } }];
  writeFileSync(file, events.map(event => JSON.stringify(event) + '\n').join(''));
  const run = (...args) => execFileSync(process.execPath, [cli, 'integrity', ...args], {
    encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: home },
  });
  return { run, file, dir };
}

test('integrity --check emits a private summary in tabular and JSON modes', t => {
  const { run, file } = fixture(t);
  const table = run('--check', file);
  assert.match(table, /0%-think.*med_tt.*tps.*warm_ttft.*par%/u);
  assert.match(table, /claude-haiku.*high.*16hex:123456\.\..*metadata_drift.requested/u);
  const json = run('--check', file, '--json');
  assert.equal(JSON.parse(json)[0].zero_think_pct, 100);
  assert.doesNotMatch(table + json, /private-|7890abcdef/u);
});

test('integrity --recent defaults to 48 hours and honors an explicit window', t => {
  const { run, dir } = fixture(t);
  const old = join(dir, 'old.jsonl');
  writeFileSync(old, '{}\n');
  const past = new Date(Date.now() - 49 * 3600000);
  utimesSync(old, past, past);
  assert.equal(JSON.parse(run('--recent', '--json')).length, 1);
  assert.equal(JSON.parse(run('--json', '--recent', '50')).length, 2);
});
