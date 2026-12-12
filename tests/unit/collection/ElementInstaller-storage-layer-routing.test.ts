import { DefinitionCommittedReadbackError } from '../../../src/elements/base/DefinitionCommittedReadbackError.js';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import path from 'node:path';
import os from 'node:os';
import { ElementInstaller } from '../../../src/collection/ElementInstaller.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { createTestFileOperationsService } from '../../helpers/di-mocks.js';

const content = '---\nname: Authored Persona\ndescription: Shared owner fixture\n---\nPersona instructions';

describe('ElementInstaller manager-owned writes', () => {
  const writeDefinitionContent = jest.fn<(...args: unknown[]) => Promise<void>>();
  let installer: ElementInstaller;
  let managerFor: jest.Mock;

  beforeEach(() => {
    writeDefinitionContent.mockReset().mockResolvedValue(undefined);
    managerFor = jest.fn(() => ({ validateDefinitionRequest: async () => {}, findByName: async () => undefined, findForUpdate: async () => undefined, writeDefinitionContent }));
    installer = new ElementInstaller({ fetchFromGitHub: async () => ({ type: 'file',
      content: Buffer.from(content).toString('base64'), size: content.length }) } as any, {
      portfolioManager: { getElementDir: (type: ElementType) => path.join(os.tmpdir(), 'installer-owner', type) } as any,
      managerLookup: { managerFor } as any,
      unifiedIndexManager: { search: async () => [{ source: 'github', entry: {
        name: 'Authored Persona', githubDownloadUrl: 'https://example.test/persona.md',
      } }] } as any,
      fileOperations: createTestFileOperationsService(),
    });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(content));
  });
  afterEach(() => { jest.restoreAllMocks(); });

  it('delegates collection content to its manager as an exclusive create', async () => {
    const result = await installer.installContent('library/personas/test/remote-stem.md');
    expect(result.success).toBe(true);
    expect(managerFor).toHaveBeenCalledWith(ElementType.PERSONA);
    expect(writeDefinitionContent).toHaveBeenCalledWith(content, { kind: 'create', path: 'remote-stem.md' });
  });

  it('delegates GitHub content to the same manager entry', async () => {
    const result = await installer['installFromGitHub']('authored-persona', ElementType.PERSONA);
    expect(result.success).toBe(true);
    expect(managerFor).toHaveBeenCalledWith(ElementType.PERSONA);
    expect(writeDefinitionContent).toHaveBeenCalledWith(content, { kind: 'create', path: 'authored-persona.md' });
  });

  it.each(['collection', 'github'])('%s reports committed readback failure as success with a warning', async caller => {
    writeDefinitionContent.mockRejectedValue(new DefinitionCommittedReadbackError('committed.md', new Error('readback failed')));
    const result = caller === 'collection' ? await installer.installContent('library/personas/test/remote-stem.md')
      : await installer['installFromGitHub']('authored-persona', ElementType.PERSONA, true);
    expect(result).toMatchObject({ success: true, message: expect.stringMatching(/warning.*committed/i) });
    expect(writeDefinitionContent).toHaveBeenCalledTimes(1);
  });

  it.each(['collection', 'github'])('%s refuses a revoked binding after committed readback failure', async caller => {
    let revoked = false;
    const refusal = new Error('operation revoked');
    (installer as any).memoryOperation = { provider: { assertOperation: () => { if (revoked) throw refusal; } }, operation: {} };
    writeDefinitionContent.mockImplementation(async () => {
      revoked = true;
      throw new DefinitionCommittedReadbackError('committed.md', new Error('readback failed'));
    });
    const result = caller === 'collection' ? installer.installContent('library/personas/test/remote-stem.md')
      : installer['installFromGitHub']('authored-persona', ElementType.PERSONA, true);
    await expect(result).rejects.toBe(refusal);
    expect(writeDefinitionContent).toHaveBeenCalledTimes(1);
  });

  it('returns the manager collision as alreadyExists without another write', async () => {
    const conflict = Object.assign(new Error("Element 'Occupant' already exists"), { code: 'EEXIST', occupantName: 'Occupant' });
    writeDefinitionContent.mockRejectedValue(conflict);
    await expect(installer.installContent('library/personas/test/remote-stem.md')).resolves.toMatchObject({ success: false, alreadyExists: true, message: expect.stringContaining('Occupant') });
    expect(writeDefinitionContent).toHaveBeenCalledTimes(1);
  });
});
