import { expect, it, jest } from '@jest/globals';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MemoryType } from '../../../src/elements/memories/types.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { SecurityMonitor } from '../../../src/security/securityMonitor.js';
import { createRealManagerSuite } from '../../helpers/di-mocks.js';
import { backupNameCases, exclusiveCreateCases } from '../../helpers/exclusiveCreateCases.js';

for (const { label, concurrent, equivalent, intervening, published } of exclusiveCreateCases()) {
  it(`${label} publishes exactly one concurrent candidate and refuses the other`, concurrent);
  it(`${label} refuses equivalent spellings concurrently and after publication`, equivalent);
  it(`${label} preserves the independent winner and emits no creation event for the loser`, intervening);
  it(`${label} announces creation exactly once after save`, published);
}

async function withPortfolio(check: (suite: ReturnType<typeof createRealManagerSuite>) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), 'occupied-target-'));
  const suite = createRealManagerSuite(root);
  try {
    await check(suite);
  } finally {
    jest.restoreAllMocks();
    await Promise.all([suite.skillManager, suite.templateManager, suite.personaManager, suite.ensembleManager,
      suite.agentManager, suite.memoryManager].map(manager => manager.dispose()));
    await rm(root, { recursive: true, force: true });
  }
}

it('announces each successful memory creation even when portfolios reuse a name', async () => {
  const name = 'Event-Spelling';
  for (const description of ['First portfolio memory', 'Second portfolio memory']) {
    await withPortfolio(async ({ memoryManager }) => {
      const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
      await memoryManager.create({ name, description });
      expect(events).toHaveBeenCalledWith(expect.objectContaining({
        type: 'MEMORY_CREATED', source: 'MemoryManager.create', details: expect.stringContaining(name),
      }));
    });
  }
});

it('preserves a filesystem failure when a file blocks the memory directory', async () => {
  await withPortfolio(async ({ memoryManager, portfolioManager }) => {
    const dir = portfolioManager.getElementDir(ElementType.MEMORY);
    await mkdir(dir, { recursive: true });
    const blocker = path.join(dir, 'system');
    await writeFile(blocker, 'Occupied');
    const result = memoryManager.create({ name: 'blocked', description: 'Blocked memory', memoryType: MemoryType.SYSTEM });
    await expect(result).rejects.toMatchObject({ syscall: 'mkdir' });
    await expect(result).rejects.not.toThrow('A memory named "blocked" already exists');
    expect(await readdir(dir)).toEqual(['system']);
    expect(await readFile(blocker, 'utf8')).toBe('Occupied');
  });
});

it('omits a stored spelling when the occupied persona cannot be read', async () => {
  await withPortfolio(async ({ personaManager, portfolioManager }) => {
    const dir = portfolioManager.getElementDir(ElementType.PERSONA);
    const target = path.join(dir, 'occupied.md');
    const save = personaManager.save.bind(personaManager);
    jest.spyOn(personaManager, 'save').mockImplementationOnce(async (...args) => {
      await mkdir(dir, { recursive: true });
      await writeFile(target, '---\nname: [\n---\n');
      return save(...args);
    });
    await expect(personaManager.create({ name: 'Occupied', description: 'Occupied fixture', instructions: 'Follow clear instructions.' }))
      .rejects.toMatchObject({ code: 'EEXIST', message: 'A persona named "Occupied" already exists' });
    expect(await readFile(target, 'utf8')).toBe('---\nname: [\n---\n');
  });
});

it('refuses a duplicate before checking the size of its serialized memory', async () => {
  await withPortfolio(async ({ memoryManager }) => {
    const data = { name: 'size-check', description: 'Memory size validation' };
    const instructions = 'a'.repeat(256 * 1024);
    await memoryManager.create(data);
    await expect(memoryManager.create({ ...data, instructions })).rejects.toThrow('A memory named "size-check" already exists');
    await expect(memoryManager.create({ ...data, instructions, name: 'free-name' })).rejects.toThrow(/maximum serialized size/i);
  });
});

const backups = backupNameCases();
it('refuses a backup spelling when the repaired memory is already stored', backups.occupied);
it('publishes and audits a free repaired memory name once', backups.free);
it('refuses stacked backup suffixes when the fully repaired memory name is taken', backups.stackedOccupied);
it('repairs stacked backup suffixes in one audited create', backups.stackedFree);
it('serializes competing plain and backup spellings of one memory', backups.race);

it('does not announce agent creation when the save fails', async () => {
  await withPortfolio(async ({ agentManager }) => {
    const events = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const save = jest.spyOn(agentManager, 'save').mockRejectedValueOnce(new Error('Agent save failed'));
    const result = await agentManager.create('failed-agent', 'Save failure fixture', 'Follow these detailed instructions.');
    expect(save).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ success: false, message: 'Agent save failed' });
    expect(events).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'ELEMENT_CREATED', source: 'AgentManager.create' }));
  });
});
