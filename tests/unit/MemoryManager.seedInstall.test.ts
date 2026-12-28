import { refuseMemoryPublication } from '../helpers/refuseMemoryPublication.js';
import { SecurityMonitor } from '../../src/security/securityMonitor.js';
/**
 * Unit tests for Memory seed installation functionality
 *
 * Tests the installSeedMemories() method to ensure:
 * 1. Seed memories are installed correctly
 * 2. Content is preserved (not just metadata)
 * 3. Memories are functional after installation
 *
 * IMPORTANT: This test prevents regression of the bug where memory content
 * was lost during import/save (only metadata was preserved).
 *
 * See: InstallMemoryBug.md for details
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, jest } from '@jest/globals';
import { STORAGE_LAYER_CONFIG } from '../../src/config/performance-constants.js';
import { ElementLoader } from '../../src/elements/base/ElementLoader.js';
import { PortfolioManager } from '../../src/portfolio/PortfolioManager.js';
import { FileLockManager } from '../../src/security/fileLockManager.js';
import { FileOperationsService } from '../../src/services/FileOperationsService.js';
import { createRealMemoryManager } from '../helpers/di-mocks.js';
import type { MemoryManager } from '../../src/elements/memories/MemoryManager.js';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const SEED_MEMORY_NAME = 'dollhousemcp-baseline-knowledge';
const SEED_MEMORY_FILE = `${SEED_MEMORY_NAME}.yaml`;
const SEED_BACKUP_PREFIX = `${SEED_MEMORY_NAME}.backup-`;

function requireDefined<T>(value: T | undefined, label: string = 'baseline memory'): T {
  expect(value).toBeDefined();
  if (value === undefined) throw new Error(`Expected ${label} to be defined`);
  return value;
}

describe('MemoryManager - Seed Installation', () => {
  let memoryManager: MemoryManager;
  let portfolioManager: PortfolioManager;
  let testDir: string;
  let memoriesDir: string;
  let originalPortfolioDir: string | undefined;

  beforeAll(async () => {
    // Create test directory
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-seed-test-'));
    memoriesDir = path.join(testDir, 'memories');
    await fs.mkdir(memoriesDir, { recursive: true });

    // Save original portfolio dir
    originalPortfolioDir = process.env.DOLLHOUSE_PORTFOLIO_DIR;

    // Set test directory as portfolio dir
    process.env.DOLLHOUSE_PORTFOLIO_DIR = testDir;

    // Reset PortfolioManager singleton
    (PortfolioManager as any).instance = null;
  });

  afterAll(async () => {
    // Restore original portfolio dir
    if (originalPortfolioDir) {
      process.env.DOLLHOUSE_PORTFOLIO_DIR = originalPortfolioDir;
    } else {
      delete process.env.DOLLHOUSE_PORTFOLIO_DIR;
    }

    // Reset PortfolioManager singleton
    (PortfolioManager as any).instance = null;

    // Clean up test directory
    await fs.rm(testDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    // Clear memories directory between tests
    try {
      await fs.mkdir(memoriesDir, { recursive: true });
      const entries = await fs.readdir(memoriesDir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(memoriesDir, entry.name);
        if (entry.isDirectory()) {
          await fs.rm(fullPath, { recursive: true, force: true });
        } else {
          await fs.unlink(fullPath);
        }
      }
    } catch {
      await fs.mkdir(memoriesDir, { recursive: true });
    }

    // Create fresh instances using factory function
    const fileLockManager = new FileLockManager();
    const fileOperationsService = new FileOperationsService(fileLockManager);
    portfolioManager = new PortfolioManager(fileOperationsService, { baseDir: testDir });
    await portfolioManager.initialize();
    memoryManager = createRealMemoryManager(testDir, {
      portfolioManager,
      fileLockManager,
      fileOperationsService
    });
  });

  afterEach(async () => {
    await memoryManager.dispose();
  });

  it.each(['conversation-history', 'project-context', 'learning-progress', 'github-label-correction-memory'])(
    'loads the shipped %s memory and preserves its intended retention', async file => {
      const source = await fs.readFile(path.join(__dirname, '../../data/memories', file + '.yaml'), 'utf8');
      const memory = await memoryManager.importElement(source);
      const conversation = file === 'conversation-history';
      expect(memory.metadata).toMatchObject({retentionDays: conversation ? 30 : 999999, privacyLevel: 'private'});
      expect(memory.getOnFullPolicy()).toBe(conversation ? 'evict_oldest' : 'error');
      expect(source).not.toMatch(/retention: "(?:1 year|6 months|until_complete)"/u);
      expect(source).toContain('privacy_level: private');
      if (conversation) {
        const old = source.replace('privacy_level: private', 'privacy_level: confidential');
        const target = path.join(memoriesDir, 'conversation-history.yaml');
        await fs.writeFile(target, old);
        const installed = await memoryManager.load('conversation-history.yaml');
        expect(installed.getOnFullPolicy()).toBe('evict_oldest');
        expect(installed.metadata.retentionDays).toBe(30);
        expect(await fs.readFile(target, 'utf8')).toBe(old);
      }
    });

  it.each(['.nan', '-3'])('checks capacity %s before replacing the installed seed', async capacity => {
    const files = memoryManager['fileOperations'];
    const read = files.readFile.bind(files);
    const target = path.join(memoriesDir, 'system', SEED_MEMORY_FILE);
    const old = 'name: ' + SEED_MEMORY_NAME + '\ndescription: Installed seed\nentries: []\n';
    await fs.mkdir(path.dirname(target), {recursive: true});
    await fs.writeFile(target, old);
    const shipped = ['---', 'name: ' + SEED_MEMORY_NAME, 'description: New seed', 'extra: 9007199254740993', 'maxEntries: ' + capacity,
      'privacy_level: unknown', 'retentionDays: "30"', 'entries: []', '---', 'New shipped body'].join('\n');
    const source = jest.spyOn(files, 'readFile').mockImplementation((file, options) =>
      file.includes('seed-elements') ? Promise.resolve(shipped) : read(file, options));
    const save = jest.spyOn(memoryManager, 'save');
    try {
      await memoryManager.installSeedMemories();
      expect(source.mock.calls.some(([file]) => file.includes('seed-elements'))).toBe(true);
      const bytes = await fs.readFile(target, 'utf8');
      if (capacity === '-3') {
        expect(save).not.toHaveBeenCalled();
        expect(bytes).toBe(old);
      } else {
        expect(save).toHaveBeenCalledTimes(1);
        expect(bytes).toContain('New shipped body');
        expect(bytes).toContain('maxEntries: 1000');
        expect(bytes).toContain('privacyLevel: private');
        expect(bytes).toContain('retentionDays: 30');
      }
    } finally {
      source.mockRestore();
      save.mockRestore();
    }
  });

  describe('installSeedMemories', () => {
    it('skips installation on an unclassified ENOENT instead of treating it as proven absence', async () => {
      const cause = Object.assign(new Error('Auxiliary dependency missing'), { code: 'ENOENT' });
      const read = jest.spyOn(memoryManager, 'loadStoredReference').mockRejectedValue(cause);
      const save = jest.spyOn(memoryManager, 'save');
      try {
        await memoryManager.installSeedMemories();
        expect(read).toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
        await expect(fs.readdir(memoriesDir)).resolves.not.toContain('system');
      } finally { read.mockRestore(); save.mockRestore(); }
    });

    it.each(['valid', 'refused'])('publishes seed eviction and body notices only after removal for %s input', async phase => {
      const files = memoryManager['fileOperations'];
      const read = files.readFile.bind(files);
      const target = path.join(memoriesDir, 'system', SEED_MEMORY_FILE);
      await fs.mkdir(path.dirname(target), {recursive: true});
      await fs.writeFile(target, `name: ${SEED_MEMORY_NAME}\nentries: []\n`);
      const shipped = `---\nname: ${SEED_MEMORY_NAME}\nmaxEntries: 1\nonFull: evict_oldest\nentries:\n  - id: old\n    content: Old entry\n    timestamp: 2026-02-01T00:00:00Z\n---\nNew shipped body`;
      jest.spyOn(files, 'readFile').mockImplementation((source, options) =>
        source.includes('seed-elements') ? Promise.resolve(shipped) : read(source, options));
      const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
      const mutations = () => audit.mock.calls
        .filter(([event]) => event.type === 'MEMORY_ADDED' || event.type === 'RETENTION_POLICY_ENFORCED')
        .map(([event]) => event.type + '/' + event.severity);
      const remove = memoryManager.delete.bind(memoryManager);
      const save = memoryManager.save.bind(memoryManager);
      let beforeSave: string[] = [];
      const deletion = jest.spyOn(memoryManager, 'delete').mockImplementation(async (...args) => {
        await remove(...args);
        expect(mutations()).toEqual([]);
      });
      jest.spyOn(memoryManager, 'save').mockImplementation((...args) => {
        beforeSave = mutations();
        return save(...args);
      });
      if (phase === 'refused') jest.spyOn(memoryManager, 'assertPersistable').mockRejectedValue(new Error('seed rejected'));
      try {
        await memoryManager.installSeedMemories();
        if (phase === 'refused') {
          expect(deletion).not.toHaveBeenCalled();
          expect(mutations()).toEqual([]);
          expect(audit.mock.calls.some(([event]) => event.type === 'MEMORY_LOAD_FAILED' && event.details.includes('seed rejected'))).toBe(true);
        } else {
          expect(beforeSave).toEqual(['RETENTION_POLICY_ENFORCED/MEDIUM', 'RETENTION_POLICY_ENFORCED/LOW', 'MEMORY_ADDED/LOW']);
          expect(mutations()).toEqual(beforeSave);
          expect(await fs.readFile(target, 'utf8')).toContain('New shipped body');
        }
      } finally { jest.restoreAllMocks(); }
    });

    it.each(['read', 'parse', 'retention', 'copy', 'verify', 'valid'])('protects the selected file during %s', async phase => {
      const files = memoryManager['fileOperations'];
      const destination = path.join(memoriesDir, 'system', SEED_MEMORY_FILE);
      await fs.mkdir(path.dirname(destination), {recursive: true});
      const original = `name: ${SEED_MEMORY_NAME}\ninstructions: Keep my instructions\nentries: []\n`;
      await fs.writeFile(destination, original);
      const read = files.readFile.bind(files);
      const replacement = `name: ${SEED_MEMORY_NAME}\ndescription: Replacement\nretentionDays: ${phase === 'retention' ? 1000000 : 30}\nentries: []\n`;
      const copy = jest.spyOn(files, 'copyFile');
      if (phase === 'copy') copy.mockRejectedValue(new Error('copy unavailable'));
      if (phase === 'verify') copy.mockImplementation((_source, target) => fs.writeFile(target, 'incomplete'));
      jest.spyOn(files, 'readFile').mockImplementation((source, options) => {
        if (!source.includes('seed-elements')) return read(source, options);
        if (phase === 'read') return Promise.reject(new Error('read unavailable'));
        return Promise.resolve(phase === 'parse' ? 'name: [' : replacement);
      });
      const remove = jest.spyOn(memoryManager, 'delete');
      const save = jest.spyOn(memoryManager, 'save');
      try {
        await memoryManager.installSeedMemories();
        if (phase === 'valid') {
          expect(copy).toHaveBeenCalledTimes(1);
          expect(await fs.readFile(copy.mock.calls[0][1], 'utf8')).toBe(original);
          expect(await fs.readFile(destination, 'utf8')).toContain('Replacement');
          expect(remove).toHaveBeenCalledTimes(1);
          return;
        }
        await memoryManager.installSeedMemories();
        expect(await fs.readFile(destination, 'utf8')).toBe(original);
        expect(remove).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
        if (phase === 'verify') {
          for (const [, target] of copy.mock.calls) expect(await fs.readdir(path.dirname(target))).not.toContain(path.basename(target));
        }
        expect(copy).toHaveBeenCalledTimes(['copy','verify'].includes(phase) ? 2 : 0);
      } finally { jest.restoreAllMocks(); }
    });

    it('chooses another backup on a non-YAML collision', async () => {
      const source = path.join(memoriesDir, 'source.yaml');
      const occupied = path.join(memoriesDir, 'taken.yml');
      await fs.writeFile(source, 'checked bytes');
      await fs.writeFile(occupied, 'prior bytes');
      const files = memoryManager['fileOperations'];
      const copy = files.copyFile.bind(files);
      const attempts = new Set<string>();
      const spy = jest.spyOn(files, 'copyFile').mockImplementation((from, to, options) => {
        if (attempts.has(to)) throw new Error('Collision repeated');
        attempts.add(to);
        return copy(from, to, options);
      });
      try {
        const target = await memoryManager['copySeedBackup'](source, memoriesDir, 'taken.yml');
        expect(await fs.readFile(path.join(memoriesDir, target), 'utf8')).toBe('checked bytes');
        expect(await fs.readFile(occupied, 'utf8')).toBe('prior bytes');
      } finally { spy.mockRestore(); }
    });

    it.each([0, 1])('keeps the verified seed backup at limit %i after a collision and final refusal', async limit => {
      const date = new Date(2026, 3, 5, 12);
      const directory = path.join(memoriesDir, 'backups', 'user', '2026-04-05');
      const destination = path.join(memoriesDir, 'system', SEED_MEMORY_FILE);
      const original = `name: ${SEED_MEMORY_NAME}\nentries: []\n`;
      await fs.mkdir(directory, {recursive: true});
      await fs.mkdir(path.dirname(destination), {recursive: true});
      await fs.writeFile(destination, original);
      const timestamp = date.toISOString().replaceAll(/[:.]/g, '-');
      await fs.writeFile(path.join(directory, `${SEED_MEMORY_NAME}.backup-${timestamp}.yaml`), 'collision');
      await fs.writeFile(path.join(directory, `${SEED_MEMORY_NAME}.backup-2099.yaml`), 'future');
      jest.useFakeTimers({doNotFake: ['nextTick', 'setImmediate', 'setTimeout']});
      jest.setSystemTime(date);
      try {
        jest.replaceProperty(STORAGE_LAYER_CONFIG, 'MAX_BACKUPS_PER_MEMORY', limit);
        jest.replaceProperty(STORAGE_LAYER_CONFIG, 'BACKUPS_ENABLED', Boolean(limit));
        const check = refuseMemoryPublication(memoryManager, new Error('final refusal'), (_, ref) => ref.endsWith(SEED_MEMORY_FILE));
        await memoryManager.installSeedMemories();
        expect(check.rejected()).toContain(SEED_MEMORY_NAME);
        const backups = await fs.readdir(directory);
        expect(backups).toHaveLength(1);
        expect(backups[0]).toContain(timestamp + '-');
        expect(await fs.readFile(path.join(directory, backups[0]), 'utf8')).toBe(original);
        await expect(fs.stat(destination)).rejects.toMatchObject({code: 'ENOENT'});
      } finally { jest.restoreAllMocks(); jest.useRealTimers(); }
    });

    it('checks the repaired destination before removal and only reports repair on publication', async () => {
      const files = memoryManager['fileOperations'];
      const read = files.readFile.bind(files);
      const backupName = SEED_MEMORY_NAME + '.backup-2026-01-01-12-34-56-789';
      const replacement = `name: ${backupName}\ndescription: Checked name\nentries: []\n`;
      const destination = path.join(memoriesDir, 'system', SEED_MEMORY_FILE);
      await fs.mkdir(path.dirname(destination), {recursive: true});
      await fs.writeFile(destination, `name: ${SEED_MEMORY_NAME}\nentries: []\n`);
      jest.spyOn(files, 'readFile').mockImplementation((source, options) =>
        source.includes('seed-elements') ? Promise.resolve(replacement) : read(source, options));
      const trial = jest.spyOn(ElementLoader.prototype, 'assertDefinitionReadable');
      const repair = jest.spyOn(memoryManager as unknown as {recordLegacyNameRepair(old: string, next: string): void}, 'recordLegacyNameRepair');
      const remove = jest.spyOn(memoryManager, 'delete');
      try {
        await memoryManager.installSeedMemories();
        expect(new Set(trial.mock.calls.map(call => call[1].replaceAll('\\', '/')))).toEqual(new Set(['system/' + SEED_MEMORY_FILE]));
        expect(trial.mock.calls[0][0]).not.toContain(backupName);
        expect(trial.mock.invocationCallOrder[0]).toBeLessThan(remove.mock.invocationCallOrder[0]);
        expect(repair).toHaveBeenCalledTimes(1);
        expect(repair.mock.invocationCallOrder[0]).toBeGreaterThan(remove.mock.invocationCallOrder[0]);
        expect(await fs.readFile(destination, 'utf8')).toContain('Checked name');
      } finally { jest.restoreAllMocks(); }
    });

    it('leaves rejected system bytes at the active path until the shipped content is admitted', async () => {
      const file = path.join(memoriesDir, 'system', SEED_MEMORY_FILE);
      await fs.mkdir(path.dirname(file), {recursive: true});
      await fs.writeFile(file, 'name: [invalid');
      const refused = jest.spyOn(memoryManager, 'assertPersistable').mockRejectedValue(new Error('invalid replacement'));
      try {
        await memoryManager.installSeedMemories();
        expect(refused).toHaveBeenCalledTimes(1);
        expect(await fs.readFile(file, 'utf8')).toBe('name: [invalid');
        await expect(fs.stat(path.join(memoriesDir, 'backups', 'user'))).rejects.toMatchObject({code: 'ENOENT'});
      } finally { refused.mockRestore(); }
    });

    it('should install seed memory successfully', async () => {
      // Install seed memories
      await memoryManager.installSeedMemories();

      // Verify memory was created
      const memories = await memoryManager.list();
      expect(memories.length).toBeGreaterThan(0);

      const baselineMemory = memories.find(m =>
        m.metadata.name === SEED_MEMORY_NAME
      );
      expect(baselineMemory).toBeDefined();
    });

    it('should preserve memory metadata correctly', async () => {
      await memoryManager.installSeedMemories();

      const memories = await memoryManager.list();
      const baselineMemory = requireDefined(
        memories.find(m => m.metadata.name === SEED_MEMORY_NAME)
      );

      expect(baselineMemory.metadata.name).toBe(SEED_MEMORY_NAME);
      expect(baselineMemory.metadata.description).toContain('Baseline knowledge');
      expect(baselineMemory.metadata.version).toBe('1.0.0');
      expect(baselineMemory.metadata.author).toBe('DollhouseMCP');
    });

    it('should preserve memory content (NOT empty entries)', async () => {
      await memoryManager.installSeedMemories();

      const memories = await memoryManager.list();
      const baselineMemory = requireDefined(
        memories.find(m => m.metadata.name === SEED_MEMORY_NAME)
      );

      // CRITICAL TEST: Verify entries exist and contain content
      const entries = baselineMemory.getAllEntries();
      expect(entries.length).toBeGreaterThan(0);

      // Verify the content is not empty
      const firstEntry = entries[0];
      expect(firstEntry.content).toBeDefined();
      expect(firstEntry.content.length).toBeGreaterThan(100); // Should have substantial content

      // Verify content contains expected information
      expect(firstEntry.content).toContain('DollhouseMCP');
      expect(firstEntry.content).toContain('MCP server');
    });

    it('should create searchable and accessible memory', async () => {
      await memoryManager.installSeedMemories();

      // Load the memory by name
      const loadedMemory = await memoryManager.load(SEED_MEMORY_FILE);

      expect(loadedMemory).toBeDefined();
      expect(loadedMemory.metadata.name).toBe(SEED_MEMORY_NAME);

      // Verify it has content
      const entries = loadedMemory.getAllEntries();
      expect(entries.length).toBeGreaterThan(0);
    });

    it('should have autoLoad metadata set correctly', async () => {
      await memoryManager.installSeedMemories();

      const memories = await memoryManager.list();
      const baselineMemory = requireDefined(
        memories.find(m => m.metadata.name === SEED_MEMORY_NAME)
      );

      expect((baselineMemory.metadata as any).autoLoad).toBe(true);
      expect((baselineMemory.metadata as any).priority).toBe(1);
    });

    it('should skip reinstallation if memory already exists (idempotency - Issue #1430)', async () => {
      // Install once
      await memoryManager.installSeedMemories();

      const firstInstallMemories = await memoryManager.list();
      const seeds1 = firstInstallMemories.filter(m => m.metadata.name === SEED_MEMORY_NAME);
      const backups1 = firstInstallMemories.filter(m => m.metadata.name.startsWith(SEED_BACKUP_PREFIX));

      // First install should NOT create a backup (nothing to backup)
      expect(seeds1).toHaveLength(1);
      expect(backups1).toHaveLength(0);

      // Install again (ISSUE #1430: Skip reinstallation to preserve cache)
      await memoryManager.installSeedMemories();

      const secondInstallMemories = await memoryManager.list();
      const seeds2 = secondInstallMemories.filter(m => m.metadata.name === SEED_MEMORY_NAME);
      const backups2 = secondInstallMemories.filter(m => m.metadata.name.startsWith(SEED_BACKUP_PREFIX));

      // Should still have only 1 seed (no duplication), NO backups (reinstallation skipped)
      expect(seeds2).toHaveLength(1);
      expect(seeds1).toHaveLength(seeds2.length); // Seed count stays the same
      expect(backups2).toHaveLength(0); // No backups when reinstallation is skipped
    });

    it('should handle content with markdown formatting', async () => {
      await memoryManager.installSeedMemories();

      const memories = await memoryManager.list();
      const baselineMemory = requireDefined(
        memories.find(m => m.metadata.name === SEED_MEMORY_NAME)
      );

      const entries = baselineMemory.getAllEntries();
      const content = entries[0].content;

      // Verify markdown elements are preserved
      expect(content).toMatch(/#.*DollhouseMCP/); // Headings
      expect(content).toMatch(/\*\*.*\*\*/); // Bold text
      expect(content).toContain('---'); // Horizontal rules
    });

    it('should create memory in system folder', async () => {
      await memoryManager.installSeedMemories();

      // Check that the system folder was created
      const systemDir = path.join(memoriesDir, 'system');
      const entries = await fs.readdir(systemDir);

      // Verify the seed memory file exists in the system folder
      const seedFile = requireDefined(
        entries.find(file => file.includes(SEED_MEMORY_NAME)),
        'seed memory file'
      );

      const memoryPath = path.join(systemDir, seedFile);
      await expect(fs.access(memoryPath)).resolves.not.toThrow();
    });

    it('should preserve all metadata fields from seed file', async () => {
      await memoryManager.installSeedMemories();

      const memories = await memoryManager.list();
      const baselineMemory = requireDefined(
        memories.find(m => m.metadata.name === SEED_MEMORY_NAME)
      );

      const metadata = baselineMemory.metadata as any;

      // Verify triggers
      expect(metadata.triggers).toBeDefined();
      expect(Array.isArray(metadata.triggers)).toBe(true);
      expect(metadata.triggers).toContain('what-is-dollhouse');

      // Verify tags
      expect(metadata.tags).toBeDefined();
      expect(Array.isArray(metadata.tags)).toBe(true);
      expect(metadata.tags).toContain('dollhousemcp');
      expect(metadata.tags).toContain('baseline-knowledge');
    });
  });

  describe('importElement - content preservation', () => {
    it('should preserve content when importing YAML with frontmatter', async () => {
      const yamlContent = `---
name: test-memory
type: memory
description: Test memory with content
version: 1.0.0
---

# Test Content

This is the markdown content that should be preserved.

## Section 1

Important information here.
`;

      const importedMemory = await memoryManager.importElement(yamlContent, 'yaml');

      expect(importedMemory).toBeDefined();
      expect(importedMemory.metadata.name).toBe('test-memory');

      // CRITICAL: Verify content was imported
      const entries = importedMemory.getAllEntries();
      expect(entries.length).toBeGreaterThan(0);
      expect(entries[0].content).toContain('Test Content');
      expect(entries[0].content).toContain('Important information');
    });

    it('should handle memory with only metadata (no content)', async () => {
      const yamlContent = `---
name: metadata-only
type: memory
description: Memory with no content
version: 1.0.0
---`;

      const importedMemory = await memoryManager.importElement(yamlContent, 'yaml');

      expect(importedMemory).toBeDefined();
      expect(importedMemory.metadata.name).toBe('metadata-only');

      // Should have zero entries when there's no content
      const entries = importedMemory.getAllEntries();
      expect(entries).toHaveLength(0);
    });

    it('should trim whitespace from content', async () => {
      const yamlContent = `---
name: whitespace-test
type: memory
description: Test whitespace handling
version: 1.0.0
---


# Content with extra whitespace


   `;

      const importedMemory = await memoryManager.importElement(yamlContent, 'yaml');

      const entries = importedMemory.getAllEntries();
      expect(entries.length).toBeGreaterThan(0);

      // Content should be trimmed
      const content = entries[0].content;
      expect(content.startsWith('# Content')).toBe(true);
      expect(content.endsWith('whitespace')).toBe(true);
    });
  });
});
