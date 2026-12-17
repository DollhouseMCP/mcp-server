import { expect, it } from '@jest/globals';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SEED_MEMORY_FILENAME } from '../../../src/elements/memories/constants.js';
import { matchFrontmatterFrame, SecureYamlParser } from '../../../src/security/secureYamlParser.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { isBundledElementFilename } from '../../../src/storage/elementFileExtensions.js';
import { STARTER_ENSEMBLE_MEMBERS } from '../../helpers/starter-ensembles.js';
import { isolatedServerEnv } from '../../helpers/isolated-server-env.cjs';

async function withStdioServer(home: string, work: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client({ name: 'fresh-starter-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('dist/index.js')],
    cwd: home,
    env: isolatedServerEnv(home, {
      NODE_ENV: 'production',
      MCP_INTERFACE_MODE: 'mcpaql',
      DOLLHOUSE_WEB_CONSOLE: 'false',
      DOLLHOUSE_PERMISSION_SERVER: 'false',
    }),
    stderr: 'pipe',
  });
  try {
    await client.connect(transport, { timeout: 120_000 });
    await work(client);
  } finally {
    await client.close();
    await transport.close();
  }
}

async function listElements(client: Client, type: ElementType) {
  const response = await client.callTool({
    name: 'mcp_aql_read',
    arguments: { operation: 'list_elements', element_type: type },
  });
  const [content] = response.content as { type: string; text: string }[];
  // Active elements can append a human-readable digest after the JSON payload.
  const [json] = content.text.split('\n\n[Active elements:', 1);
  return JSON.parse(json);
}

async function bundledFilenames(type: ElementType) {
  return (await readdir(new URL(`../../../data/${type}/`, import.meta.url)))
    .filter(name => isBundledElementFilename(name, type));
}

async function expectStartupMemories(client: Client, portfolio: string, filenames: string[]) {
  // The portfolio seeder copies data/memories. Stdio auto-load independently
  // installs one system memory, which must not displace any starter.
  const names = await Promise.all(filenames.map(async filename => {
    const raw = await readFile(new URL(`../../../data/memories/${filename}`, import.meta.url), 'utf8');
    const data = SecureYamlParser.parseRawYaml(matchFrontmatterFrame(raw)?.frontmatter ?? raw, {
      schema: 'failsafe', contentPolicy: 'structure-only',
    });
    return (data.metadata as { name?: string } | undefined)?.name ?? data.name;
  }));
  names.push(path.parse(SEED_MEMORY_FILENAME).name);

  const listing = await listElements(client, ElementType.MEMORY);
  expect(listing).toMatchObject({
    success: true,
    data: { complete: true, failures: [], pagination: { totalItems: names.length } },
  });
  expect(listing.data.items.map((item: { element_name: string }) => item.element_name).sort()).toEqual(names.sort());
  expect(await readdir(path.join(portfolio, 'memories', 'system'))).toContain(SEED_MEMORY_FILENAME);
}

async function expectEnsembleActivation(client: Client, name: string, members: string[]) {
  const response = await client.callTool({
    name: 'mcp_aql_read',
    arguments: { operation: 'activate_element', element_type: 'ensemble', params: { element_name: name } },
  });
  const text = JSON.stringify(response);
  expect(text).toContain(`**Activated**: ${members.length} elements`);
  expect(text).toContain('**Failed**: 0 elements');
  for (const member of members) {
    expect(text).toContain(`  - ${member}`);
  }
}

it('seeds the default local portfolio before the first stdio request and preserves edits across restart', async () => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'stdio-starters-')));
  const root = path.join(home, 'DollhouseMCP');
  const portfolio = path.join(root, 'users', 'local-user', 'portfolio');
  try {
    await withStdioServer(home, async client => {
      expect(await readdir(root)).toContain('.dollhouse-per-user-layout');
      for (const type of Object.values(ElementType)) {
        const filenames = await bundledFilenames(type);
        expect(filenames.length).toBeGreaterThan(0);
        if (type === ElementType.MEMORY) {
          await expectStartupMemories(client, portfolio, filenames);
        } else {
          expect(await listElements(client, type)).toMatchObject({
            success: true,
            data: { pagination: { totalItems: filenames.length } },
          });
        }
        expect(await readdir(path.join(portfolio, type))).toEqual(expect.arrayContaining(filenames));
      }
      await expect(readdir(path.join(home, '.dollhouse', 'portfolio'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expectEnsembleActivation(client, 'dollhouse-migration-guide', [
        'dollhouse-expert', 'dollhouse-upgrade-migration',
      ]);
      const skill = await client.callTool({
        name: 'mcp_aql_read',
        arguments: {
          operation: 'activate_element', element_type: 'skill', params: { element_name: 'dollhouse-upgrade-migration' },
        },
      });
      const walkthrough = JSON.stringify(skill.content);
      for (const step of ['Step 0', 'db:import', 'db:export', 'Preview import', 'Path C', '@2.0.45']) {
        expect(walkthrough).toContain(step);
      }
      await expectEnsembleActivation(client, 'dollhouse-expert-suite', [
        'dollhouse-expert', 'welcome-to-dollhouse-guide',
      ]);
      for (const [name, members] of Object.entries(STARTER_ENSEMBLE_MEMBERS)) {
        await expectEnsembleActivation(client, name, members);
      }
    });

    const updated = path.join(portfolio, 'skills', 'code-review.md');
    const removed = path.join(portfolio, 'skills', 'translation.md');
    const edited = [
      '---',
      'name: Code Review',
      'description: My edited v2.0.45 skill',
      'parameters:',
      '  language:',
      '    type: string',
      '    description: Preferred language',
      '    default: TypeScript',
      '  suite: bundled-test-data',
      '---',
      'Keep this user edit.',
      '',
    ].join('\n');
    await writeFile(updated, edited);
    await rm(removed);
    const remainingSkills = (await bundledFilenames(ElementType.SKILL)).filter(name => name !== path.basename(removed));
    await withStdioServer(home, async client => {
      expect(await listElements(client, ElementType.SKILL)).toMatchObject({
        success: true,
        data: { pagination: { totalItems: remainingSkills.length } },
      });
      expect(await readdir(path.dirname(removed))).toEqual(expect.arrayContaining(remainingSkills));
      expect(await readFile(updated, 'utf8')).toBe(edited);
      await expect(readFile(removed)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 240_000);
