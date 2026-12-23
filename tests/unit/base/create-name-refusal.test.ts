/**
 * One duplicate-name refusal for every type (BaseElementManager.saveNewElement): the same
 * rule and the same message, naming the stored name when it differs from the requested text.
 */
import { describe, expect, it } from '@jest/globals';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ElementType } from '../../../src/portfolio/types.js';
import { createRealManagerSuite } from '../../helpers/di-mocks.js';

describe('duplicate-name refusal', () => {
  it('names a different persona occupying the requested filename', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'occupied-persona-'));
    const suite = createRealManagerSuite(root);
    const body = { description: 'Persona fixture', instructions: 'You are a careful assistant persona.' };
    try {
      const original = await suite.personaManager.create({ name: 'Original', ...body });
      const directory = suite.portfolioManager.getElementDir(ElementType.PERSONA);
      await rename(path.join(directory, original.filename!), path.join(directory, 'requested.md'));
      await expect(suite.personaManager.create({ name: 'Requested', ...body })).rejects.toMatchObject({
        code: 'EEXIST', occupantName: 'Original', message: 'A persona named "Requested" already exists (stored as "Original")',
      });
    } finally {
      await Promise.all([suite.skillManager, suite.templateManager, suite.personaManager, suite.ensembleManager,
        suite.agentManager, suite.memoryManager].map(manager => manager.dispose()));
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses a second create of a stored name through each real manager, with the one message', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'create-name-refusal-real-'));
    const suite = createRealManagerSuite(root);
    const body = { description: 'Duplicate refusal fixture', content: 'Follow these detailed instructions.' };
    const creates: Array<[string, () => Promise<unknown>]> = [
      ['skill', () => suite.skillManager.create({ name: 'Stored Name', ...body })],
      ['template', () => suite.templateManager.create({ name: 'Stored Name', ...body })],
      ['persona', () => suite.personaManager.create({ name: 'Stored Name', ...body, instructions: 'You are a careful assistant persona.' })],
      ['ensemble', () => suite.ensembleManager.create({ name: 'Stored Name', ...body, elements: [] })],
      ['memory', () => suite.memoryManager.create({ name: 'Stored Name', ...body })],
    ];
    try {
      for (const [label, create] of creates) {
        await create();
        const article = /^[aeiou]/u.test(label) ? 'An' : 'A';
        await expect(create()).rejects.toThrow(`${article} ${label} named "Stored Name" already exists`);
      }
      await expect(suite.skillManager.create({name: 'stored name', ...body})).rejects.toThrow(
        'A skill named "stored name" already exists (stored as "Stored Name")');
      expect(await suite.agentManager.create('stored-agent', 'An agent description', 'Follow these detailed agent instructions.', {} as never))
        .toMatchObject({ success: true });
      expect(await suite.agentManager.create('stored-agent', 'An agent description', 'Follow these detailed agent instructions.', {} as never))
        .toMatchObject({ success: false, message: 'An agent named "stored-agent" already exists' });
    } finally {
      await Promise.all([suite.skillManager, suite.templateManager, suite.personaManager, suite.ensembleManager,
        suite.agentManager, suite.memoryManager].map(manager => manager.dispose()));
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
