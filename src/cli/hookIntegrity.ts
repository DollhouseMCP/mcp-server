import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { auditTranscript } from '../../scripts/permission-integrity.mjs';
import { HookCliError } from '../utils/hookCliDevice.js';

function recent(hours: number) {
  const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  const since = Date.now() - hours * 3600000;
  const paths: string[] = [];
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return paths;
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const dir = join(root, project.name);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const path = join(dir, entry.name);
      if ((lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= since) paths.push(path);
    }
  }
  return paths;
}

async function inspect(path: string) {
  try {
    const report = await auditTranscript(path);
    const session = createHash('sha256').update(path).digest('hex').slice(0, 10);
    return report ? [{ session, ...report }] : [];
  } catch { return []; }
}

export async function runIntegrity(args: string[]) {
  const json = args.includes('--json');
  const options = [...args];
  if (json) options.splice(options.indexOf('--json'), 1);
  const [mode, value] = options;
  const hours = Number(value ?? 48);
  const check = mode === '--check' && value && !value.startsWith('--');
  const scan = mode === '--recent' && hours > 0 && Number.isFinite(hours);
  if (options.length > 2 || (!check && !scan)) {
    throw new HookCliError('Use integrity --check FILE or integrity --recent [HOURS], optionally with --json.');
  }
  const paths = check ? [resolve(value)] : recent(hours);
  const rows = [];
  for (const path of paths) rows.push(...await inspect(path));
  if (check && !rows.length) throw new HookCliError('Cannot inspect this transcript. Choose a readable regular file.');
  if (json) return JSON.stringify(rows, null, 2) + '\n';
  const table = [['session', 'model', 'effort', 'reqs', 'atis', '0%-think', 'med_tt', 'tps', 'warm_ttft (ms)', 'par%', 'anomalies'],
    ...rows.map(row => [row.session, row.model, row.effort, row.reqs, row.atis, row.zero_think_pct,
      row.med_tt, row.tps, row.warm_ttft, row.parallel_pct, row.anomalies.join(', ') || '–'].map(v => String(v ?? '–')))];
  const widths = table[0].map((_, i) => table.reduce((max, row) => Math.max(max, row[i].length), 0));
  return table.map(row => row.map((v, i) => v.padEnd(widths[i])).join('  ').trimEnd()).join('\n') + '\n';
}
