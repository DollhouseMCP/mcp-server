import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import yaml from 'js-yaml';
import {
  chunkPortfolio, classifyPortfolioFile, importRequest, IMPORT_CHUNK_BYTES, IMPORT_FILE_BYTES,
  parsePortfolioBundle, readPortfolioFolder,
} from '../../../../src/web-console/ui/portfolio-import-source.js';
import { compareFindings, triageBundle, triagePrompt } from '../../../../src/web-console/ui/portfolio-import-triage.js';
import { redactCredentialSource } from '../../../../src/web-console/ui/portfolio-import-secrets.js';
import { parsePortfolioImport } from '../../../../src/web-console/modules/portfolio/PortfolioImportRequest.js';
import { exportBundle } from '../../../helpers/web-console/portfolioImportClient.js';

function local(path: string, source: string) {
  return { path, displayPath: path, text: () => Promise.resolve(source) };
}

function countNodes(value: unknown): number {
  const children = value && typeof value === 'object' ? Object.values(value) : [];
  return children.reduce((count, child) => count + countNodes(child), 1);
}

describe('portfolio import sources', () => {
  it.each(['personas', 'skills', 'templates', 'agents', 'memories', 'ensembles'])(
    'preserves declared %s descriptions when flattening local imports', async type => {
      const source = await readPortfolioFolder(['  ', 'Wrapped'].map((description, i) =>
        local(`${type}/item-${i}.json`, JSON.stringify({ description: 'Root', metadata: { description } }))), yaml);
      expect(source.issues).toEqual([]);
      const expected = ['Root', type === 'memories' ? 'Wrapped' : 'Root'];
      expect(source.items.map(item => item.metadata.description)).toEqual(expected);
      if (type === 'memories') expect(source.items.map(item => JSON.parse(item.content).metadata.description)).toEqual(expected);
    });

  it('sorts by date, category, type and name with a deterministic fallback for missing dates', () => {
    const a = { definition: { name: 'Zulu', type: 'agents', source_modified_at: '2025-03-02' }, diagnostics: [{ category: 'A' }] };
    const b = { definition: { name: 'Alpha', type: 'skills', updated_at: '2026-05-01' }, diagnostics: [{ category: 'C' }] };
    const c = { type: 'memories', path: 'memories/middle.yaml', diagnostics: [{ category: 'B' }] };
    const sorted = (sort: string) => [a, b, c].sort((left, right) => compareFindings(left, right, sort));
    expect(sorted('date')).toEqual([b, a, c]);
    expect(sorted('name')).toEqual([b, c, a]);
    expect(sorted('type')).toEqual([a, c, b]);
    expect(sorted('category')).toEqual([a, c, b]);
  });

  it('prefers frontmatter dates, keeps nested legacy entries and falls back to file modification time', async () => {
    const lastModified = Date.parse('2025-03-01T00:00:00.000Z');
    const source = await readPortfolioFolder([
      { ...local('skills/guide.md', '---\ncreated: 2025-02-04\nmodified: 2026-07-11\n---\nText'), lastModified },
      { ...local('skills/note.md', '---\nupdated: invalid\n---\nText'), lastModified },
      local('memories/note.yaml', 'metadata:\n  updated: 2026-06-03\ndata:\n  entries:\n    - content: Original\n      date: 2025-03-01\n      tags: [2025, true]'),
    ], yaml);
    expect(source.items).toMatchObject([
      { source_created_at: '2025-02-04T00:00:00.000Z', source_modified_at: '2026-07-11T00:00:00.000Z' },
      { source_created_at: '2025-03-01T00:00:00.000Z', source_modified_at: '2025-03-01T00:00:00.000Z' },
      { source_modified_at: '2026-06-03T00:00:00.000Z' },
    ]);
    expect(JSON.parse(source.items[2].content).entries).toMatchObject([
      { content: 'Original', timestamp: '2025-03-01T00:00:00.000Z', tags: ['2025', 'true'] },
    ]);
  });

  it('exports only flagged paths and masked diagnostics without credentials, PEM bodies, source or tokens', async () => {
    const secret = 'ghp_' + 'a1B2'.repeat(9);
    const pem = ['-----BEGIN PRIVATE KEY-----', 'OpaqueKeyMaterial', '-----END PRIVATE KEY-----'].join('\n');
    const source = await readPortfolioFolder([
      local('skills/' + secret + '.md', '---\nname: Local\n---\n' + secret),
      local('memories/private.yaml', pem),
      local('skills/assignment.md', 'SERVICE_SECRET=' + 'AbC234'.repeat(6)),
    ], yaml);
    const warning = { path: 'skills/guide.md', definition: { type: 'skills', content: 'curl example.test private prose' },
      acknowledgment: 'sensitive-proof', diagnostics: [{ ruleId: 'command_reference', fieldPath: 'content',
        category: 'Content policy', line: 7, endLine: 8, detail: 'Check the command.', excerpt: secret }] };
    const bundle = triageBundle([...source.issues, warning, { ...warning, outcome: 'quarantined' }, { ...warning, outcome: 'ready' }]);
    expect(bundle).toMatchObject({ schema_version: 1, summary: { total: 4, needs_review: 1, blocked: 3 } });
    expect(bundle.items[3]).toMatchObject({ path: warning.path, status: 'needs_review',
      diagnostics: [{ ruleId: 'command_reference', line: 7, endLine: 8, excerpt: '[redacted]' }] });
    const prompt = triagePrompt(bundle);
    expect(prompt).toContain('portfolio-import-triage.json');
    for (const value of [secret, 'OpaqueKeyMaterial', 'PRIVATE KEY', 'AbC234', 'private prose', 'sensitive-proof']) {
      expect(JSON.stringify(bundle) + prompt).not.toContain(value);
    }
  });

  it('exports only the scheme name for an active URL, without the colon or payload', () => {
    const bundle = triageBundle([{
      path: 'skills/guide.md', type: 'skills', outcome: 'invalid',
      definition: { content: '[link](javascript:alert("private"))' },
      diagnostics: [{ ruleId: 'active_markup', fieldPath: 'content', category: 'Content policy' }],
    }]);
    expect(bundle.items[0]).toMatchObject({ status: 'blocked', diagnostics: [{ excerpt: '… javascript …' }] });
    expect(JSON.stringify(bundle)).not.toMatch(/javascript:|alert|private/iu);
  });

  it('classifies all six types and preserves Markdown, structured YAML, and JSON definitions', async () => {
    const result = await readPortfolioFolder([
      local('personas/friendly.md', '---\r\nname: Friendly\r\n---\r\nHello.\r\n'),
      local('skills/nested/review.YML', 'name: Review\ninstructions: Check the details.'),
      local('templates/note.json', '{"content":"# Note","metadata":{"tags":["note"]}}'),
      local('agents/a.yaml', 'name: Agent\ngoal:\n  template: Help'),
      local('memories/2026-12-10/m.yaml', 'metadata:\n  name: Memory\nentries:\n  - content: Remember this'),
      local('ensembles/e.md', '---\nname: Ensemble\nelements: [Review]\n---\n'),
    ], yaml);
    expect(result.issues).toEqual([]);
    expect(result.skippedCount).toBe(0);
    expect(result.items).toMatchObject([
      { type: 'personas', name: 'Friendly', content: 'Hello.\r\n' },
      { type: 'skills', name: 'Review', metadata: { instructions: 'Check the details.' } },
      { type: 'templates', name: 'note', content: '# Note', tags: ['note'] },
      { type: 'agents', name: 'Agent', metadata: { goal: { template: 'Help' } } },
      { type: 'memories', name: 'Memory' },
      { type: 'ensembles', name: 'Ensemble', metadata: { elements: ['Review'] } },
    ]);
    expect(JSON.parse(result.items[4].content)).toMatchObject({ entries: [{ content: 'Remember this' }] });
  });

  it('retains bounded local validation history without mutating parsed entries', async () => {
    const entry = Object.freeze({
      id: 'mem_local', content: 'Remember this', timestamp: '2026-12-10T12:00:00Z',
      trustLevel: 'VALIDATED', sanitizedContent: 'A prior sanitized copy',
      sanitizedPatterns: [42, ...Array.from({ length: 51 }, (_, index) => `pattern-${index}`)],
      metadata: Object.freeze({ note: 'Keep me', imported_local_validation: { prior_trust_level: 'FLAGGED' } }),
    });
    const record = { name: 'Local memory', entries: [entry, { content: 'Unchanged' }] };
    const source = await readPortfolioFolder([local('memories/local.yaml', yaml.dump(record))], {
      ...yaml, load: () => record,
    });
    expect(JSON.parse(source.items[0].content).entries).toEqual([
      {
        id: entry.id, content: entry.content, timestamp: entry.timestamp,
        metadata: {
          note: 'Keep me',
          imported_local_validation: {
            authoritative: false, prior_trust_level: 'VALIDATED', had_sanitized_content: true,
            prior_sanitized_patterns: entry.sanitizedPatterns.slice(1, 51),
            previous_provenance: entry.metadata.imported_local_validation,
          },
        },
      },
      { content: 'Unchanged' },
    ]);
    expect(source.items[0].content).not.toContain(entry.sanitizedContent);
  });

  it('converts numeric and boolean YAML tags while leaving malformed tags for validation', async () => {
    const result = await readPortfolioFolder([
      local('skills/review.yaml', "name: Review\ntags: [2026, true, '', {}, []]"),
      local('memories/review.yaml', 'name: Review\ntags: [2026]\nentries: []'),
    ], yaml);
    expect(result.items[0]).toMatchObject({
      tags: ['2026', 'true', '', {}, []], metadata: { tags: ['2026', 'true', '', {}, []] },
    });
    expect(JSON.parse(result.items[1].content)).toMatchObject({ metadata: { tags: ['2026'] } });
  });

  it.each(['personas', 'skills', 'templates', 'agents', 'memories', 'ensembles'])(
    'skips backup directories and generated indexes under %s without reading them', async type => {
      const text = jest.fn<() => Promise<string>>();
      const paths = [
        `${type}/backups/old.md`, `${type}/backup/old.md`, `${type}/nested/Backups/old.md`,
        `${type}/nested/BACKUP/old.md`, `${type}/_index.json`, `${type}/nested/_index.json`,
      ];
      expect(paths.map(classifyPortfolioFile)).toEqual(paths.map(() => null));
      const result = await readPortfolioFolder(paths.map(path => ({ path, text })), yaml);
      expect(result).toMatchObject({ items: [], issues: [], skippedCount: paths.length });
      expect(text).not.toHaveBeenCalled();
    },
  );

  it('counts hidden, unsupported, and non-element paths while keeping ordinary backup filenames', async () => {
    const text = jest.fn<() => Promise<string>>();
    const paths = [
      '.DS_Store', 'personas/.DS_Store', 'personas/.backups/old.md', 'skills/.state/old.yaml',
      'templates/.tmp/temp.json', 'skills/tool.txt', 'unknown/file.md', 'skills/../x.md',
    ];
    expect(paths.map(classifyPortfolioFile)).toEqual(paths.map(() => null));
    const result = await readPortfolioFolder([
      ...paths.map(path => ({ path, text })),
      local('skills/database-backup-guide.md', '---\nname: Database Backup Guide\n---\nGuide.'),
      local('skills/backup-guides/backups.md', '---\nname: Backup Guides\n---\nGuides.'),
    ], yaml);
    expect(result).toMatchObject({
      items: [{ name: 'Database Backup Guide' }, { name: 'Backup Guides' }],
      issues: [],
      skippedCount: paths.length,
    });
    expect(text).not.toHaveBeenCalled();
  });

  it('blocks a credential locally and rescans the reviewed redaction', async () => {
    const credential = ['ghp', 'A3b9Cd8eFg5Hj2KpLm4NqRs6Tuv7Wx1YzU0a'].join('_');
    const result = await readPortfolioFolder([
      local('skills/example.md', `---\nname: Example\n---\n\nGITHUB_TOKEN=${credential}\n`),
    ], yaml);
    expect(result.items).toEqual([]);
    const [issue] = result.issues;
    expect(issue.diagnostics).toMatchObject([{ ruleId: 'plausible_credential', line: 5 }]);
    const [repair] = issue.repairs!;
    expect(repair.preview).not.toContain(credential);
    expect(await repair.apply()).toMatchObject({ item: { content: '\nGITHUB_TOKEN=REDACTED\n' } });
  });

  it('redacts a complete PEM private key, including every body line, before rescanning the file', async () => {
    const result = await readPortfolioFolder([
      local('skills/example.md', [
        '---', 'name: Example', '---', 'Example text.',
        '-----BEGIN ENCRYPTED PRIVATE KEY-----', 'c3ludGhldGlj', 'Zml4dHVyZQ==',
        '-----END ENCRYPTED PRIVATE KEY-----', 'Keep this text.', '',
      ].join('\r\n')),
    ], yaml);
    expect(result.items).toEqual([]);
    expect(result.issues[0].diagnostics).toMatchObject([{ ruleId: 'plausible_credential', line: 5 }]);
    const [repair] = result.issues[0].repairs!;
    expect(await repair.apply()).toMatchObject({
      item: { content: 'Example text.\r\nREDACTED\r\nKeep this text.\r\n' },
    });
  });

  it.each(['', '\n-----END EC PRIVATE KEY-----', '\ntext -----END RSA PRIVATE KEY-----'])(
    'blocks an unbounded PEM private key without offering an automatic repair (%#)', async footer => {
      const raw = `---\nname: Example\n---\n-----BEGIN RSA PRIVATE KEY-----\nc3ludGhldGlj${footer}\n`;
      expect(redactCredentialSource(raw)).toBeNull();
      const result = await readPortfolioFolder([local('skills/example.md', raw)], yaml);
      expect(result.items).toEqual([]);
      expect(result.issues[0]).toMatchObject({
        diagnostics: [{ ruleId: 'plausible_credential', disposition: 'blocked_credential' }], repairs: [],
      });
    },
  );

  it('keeps legacy memory Markdown text as an entry and reports bad or oversized files', async () => {
    const text = jest.fn<() => Promise<string>>();
    const result = await readPortfolioFolder([
      local('memories/system/m.yaml', '---\nname: Legacy\n---\n# Legacy\n'),
      local('skills/unsafe.yaml', 'name: !!js/function "function() {}"'),
      local('agents/cycle.yaml', 'anchor: &cycle {anchor: *cycle}'),
      { path: 'ensembles/huge.yaml', displayPath: 'ensembles/huge.yaml', size: IMPORT_FILE_BYTES + 1, text },
    ], yaml);
    expect(JSON.parse(result.items[0].content)).toMatchObject({ entries: [{ content: '# Legacy\n' }] });
    expect(result.skippedCount).toBe(0);
    expect(result.issues).toMatchObject([
      { type: 'skills', reason: 'unreadable', path: 'skills/unsafe.yaml' },
      { type: 'agents', reason: 'unreadable', path: 'agents/cycle.yaml' },
      { type: 'ensembles', reason: 'too_large', path: 'ensembles/huge.yaml' },
    ]);
    expect(text).not.toHaveBeenCalled();
  });
});

describe('portfolio import chunks', () => {
  let originalYaml: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalYaml = Object.getOwnPropertyDescriptor(globalThis, 'jsyaml');
    Object.defineProperty(globalThis, 'jsyaml', { configurable: true, value: yaml });
  });

  afterEach(() => {
    if (originalYaml) Object.defineProperty(globalThis, 'jsyaml', originalYaml);
    else Reflect.deleteProperty(globalThis, 'jsyaml');
  });

  it.each([
    ['password', 'SuperSecret1234'],
    ['api_key', 'live_9876543210abcdef'],
  ])('keeps parsed export metadata with %s out of upload chunks until locally redacted', (key, value) => {
    const bundle = exportBundle(1);
    Object.assign(bundle.elements[0].metadata, { settings: { [key]: value } });
    const source = parsePortfolioBundle(JSON.stringify(bundle));
    const { chunks, issues } = chunkPortfolio(source);
    expect(chunks).toEqual([]);
    expect(issues[0]).toMatchObject({
      diagnostics: [{ ruleId: 'plausible_credential', disposition: 'blocked_credential', fieldPath: 'metadata' }],
    });
    expect(JSON.stringify(issues[0].diagnostics)).not.toContain(value);
    const [repair] = issues[0].repairs!;
    expect(repair.preview).not.toContain(value);
    const reviewed = chunkPortfolio({ ...source, items: [repair.replace()] });
    expect(reviewed.issues).toEqual([]);
    expect(reviewed.chunks[0][0].metadata).toMatchObject({ settings: { [key]: 'REDACTED' } });
  });

  it.each(['content', 'api_key'])('keeps an unbounded PEM in a parsed memory blocked under %s', field => {
    const bundle = exportBundle(1);
    const partialKey = '-----BEGIN PRIVATE KEY-----\nc3ludGhldGlj';
    Object.assign(bundle.elements[0], {
      type: 'memories',
      content: JSON.stringify({ entries: [{ [field]: partialKey }] }, null, 2),
    });
    bundle.counts_by_type.personas = 0;
    bundle.counts_by_type.memories = 1;
    const { chunks, issues } = chunkPortfolio(parsePortfolioBundle(JSON.stringify(bundle)));
    expect(chunks).toEqual([]);
    expect(issues[0]).toMatchObject({
      diagnostics: [{ ruleId: 'plausible_credential', disposition: 'blocked_credential' }], repairs: [],
    });
  });

  it('blocks a YAML memory locally when its decoded structure exceeds the browser scan limit', () => {
    const bundle = exportBundle(1);
    Object.assign(bundle.elements[0], {
      type: 'memories',
      content: 'entries:\n' + '  - content: Example\n'.repeat(5_001),
    });
    bundle.counts_by_type.personas = 0;
    bundle.counts_by_type.memories = 1;
    const { chunks, issues } = chunkPortfolio(parsePortfolioBundle(JSON.stringify(bundle)));
    expect(chunks).toEqual([]);
    expect(issues[0]).toMatchObject({
      diagnostics: [{ ruleId: 'memory_scan_incomplete', disposition: 'blocked_structure' }],
    });
  });

  it('keeps the relative path for a folder definition that cannot fit in a chunk', async () => {
    const path = 'agents/dense.json';
    const values = Array.from({ length: 56_000 }, () => 0);
    const source = await readPortfolioFolder([local(path, JSON.stringify({ metadata: { values } }))], yaml);
    const plan = chunkPortfolio(source);
    expect(plan.chunks).toHaveLength(0);
    expect(plan.issues.map(({ type, reason, path: issuePath, diagnostics }) => ({ type, reason, issuePath, diagnostics })))
      .toMatchObject([{ type: 'agents', reason: 'too_large', issuePath: path, diagnostics: [{ ruleId: 'content_too_large' }] }]);
  });

  it('round-trips 1,021 exported elements while rebuilding every portable envelope', () => {
    const bundle = exportBundle(1021);
    const plan = chunkPortfolio(parsePortfolioBundle(JSON.stringify(bundle)));
    expect(plan.chunks.map(items => items.length)).toEqual([200, 200, 200, 200, 200, 21]);
    expect(plan.issues).toEqual([]);
    const rebuilt = plan.chunks.flatMap(items => {
      const body = importRequest(items, plan.exportedAt, 'commit', 'rename');
      expect(parsePortfolioImport(body)).toMatchObject({ mode: 'commit', onConflict: 'rename', portable: true, items });
      return body.elements ?? [];
    });
    expect(rebuilt).toEqual(bundle.elements);
    expect(() => parsePortfolioBundle(JSON.stringify({ ...bundle, total_elements: 12 }))).toThrow('complete');
  });

  it('budgets serialized UTF-8 bytes and isolates single definitions that cannot fit', () => {
    const large = '🧪'.repeat(240_000);
    const bundle = exportBundle(4, large);
    bundle.elements[2].content = '🧪'.repeat(500_000);
    const plan = chunkPortfolio(parsePortfolioBundle(JSON.stringify(bundle)));
    expect(plan.chunks.map(items => items.length)).toEqual([1, 1, 1]);
    for (const chunk of plan.chunks) {
      const bytes = Buffer.byteLength(JSON.stringify(importRequest(chunk, plan.exportedAt, 'dry_run', 'overwrite')));
      expect(bytes).toBeLessThan(IMPORT_CHUNK_BYTES);
      expect(bytes).toBeGreaterThan(950_000);
    }
    expect(plan.issues.map(({ type, reason, diagnostics }) => ({ type, reason, diagnostics })))
      .toMatchObject([{ type: 'templates', reason: 'too_large', diagnostics: [{ ruleId: 'content_too_large' }] }]);
  });

  it('fills a chunk just below the byte cap and starts a new chunk for the next element', () => {
    const bundle = exportBundle(3, '🧪'.repeat(235_650));
    const plan = chunkPortfolio(parsePortfolioBundle(JSON.stringify(bundle)));
    expect(plan.chunks.map(items => items.length)).toEqual([2, 1]);
    const bytes = Buffer.byteLength(JSON.stringify(importRequest(plan.chunks[0], plan.exportedAt, 'dry_run', 'overwrite')));
    expect(bytes).toBeLessThan(IMPORT_CHUNK_BYTES);
    expect(bytes).toBeGreaterThan(IMPORT_CHUNK_BYTES - 2_000);
  });

  it('splits dense metadata before the normalization node budget even when the byte limit is far away', () => {
    const bundle = exportBundle(200);
    for (const item of bundle.elements) Object.assign(item.metadata, { values: Array(510).fill(1) });
    const { chunks, exportedAt } = chunkPortfolio(parsePortfolioBundle(JSON.stringify(bundle)));
    expect(chunks).toHaveLength(2);
    expect(chunks.flat()).toHaveLength(200);
    for (const chunk of chunks) {
      const body = importRequest(chunk, exportedAt, 'commit', 'skip');
      expect(countNodes(body)).toBeLessThanOrEqual(55_000);
      expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(300_000);
    }
  });
});
