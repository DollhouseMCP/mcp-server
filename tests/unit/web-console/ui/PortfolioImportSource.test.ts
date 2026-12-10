import { describe, expect, it, jest } from '@jest/globals';
import yaml from 'js-yaml';
import {
  chunkPortfolio, classifyPortfolioFile, importRequest, IMPORT_CHUNK_BYTES, IMPORT_FILE_BYTES,
  parsePortfolioBundle, readPortfolioFolder,
} from '../../../../src/web-console/ui/portfolio-import-source.js';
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

  it('ignores hidden paths, generated memory artifacts, unsupported files, and unknown types without reading them', async () => {
    const text = jest.fn<() => Promise<string>>();
    const paths = [
      '.DS_Store', 'personas/.DS_Store', 'personas/.archive/old.md', 'memories/_index.json',
      'memories/backups/user/old.yaml', 'skills/tool.txt', 'unknown/file.md', 'skills/../x.md',
    ];
    expect(paths.map(classifyPortfolioFile)).toEqual(paths.map(() => null));
    expect((await readPortfolioFolder(paths.map(path => ({ path, text })), yaml)).items).toEqual([]);
    expect(text).not.toHaveBeenCalled();
  });

  it('keeps legacy memory Markdown text as an entry and reports bad or oversized files', async () => {
    const text = jest.fn<() => Promise<string>>();
    const result = await readPortfolioFolder([
      local('memories/system/m.yaml', '---\nname: Legacy\n---\n# Legacy\n'),
      local('skills/unsafe.yaml', 'name: !!js/function "function() {}"'),
      local('agents/cycle.yaml', 'anchor: &cycle {anchor: *cycle}'),
      { path: 'ensembles/huge.yaml', displayPath: 'ensembles/huge.yaml', size: IMPORT_FILE_BYTES + 1, text },
    ], yaml);
    expect(JSON.parse(result.items[0].content)).toMatchObject({ entries: [{ content: '# Legacy\n' }] });
    expect(result.issues).toEqual([
      { type: 'skills', reason: 'unreadable', path: 'skills/unsafe.yaml' },
      { type: 'agents', reason: 'unreadable', path: 'agents/cycle.yaml' },
      { type: 'ensembles', reason: 'too_large', path: 'ensembles/huge.yaml' },
    ]);
    expect(text).not.toHaveBeenCalled();
  });
});

describe('portfolio import chunks', () => {
  it('keeps the relative path for a folder definition that cannot fit in a chunk', async () => {
    const path = 'agents/dense.json';
    const values = Array.from({ length: 56_000 }, () => 0);
    const source = await readPortfolioFolder([local(path, JSON.stringify({ metadata: { values } }))], yaml);
    const plan = chunkPortfolio(source);
    expect(plan.chunks).toHaveLength(0);
    expect(plan.issues).toEqual([{ type: 'agents', reason: 'too_large', path }]);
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
    expect(plan.issues).toEqual([{ type: 'templates', reason: 'too_large' }]);
  });

  it('fills a chunk just below the byte cap and starts a new chunk for the next element', () => {
    const bundle = exportBundle(3, '🧪'.repeat(235_750));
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
