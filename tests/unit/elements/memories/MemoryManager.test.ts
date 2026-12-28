/**
 * Unit tests for MemoryManager
 */

import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { ValidationError } from '../../../../src/security/errors.js';
import { MEMORY_SECURITY_EVENTS } from '../../../../src/elements/memories/constants.js';
import { jest } from '@jest/globals';
import { MemoryManager } from '../../../../src/elements/memories/MemoryManager.js';
import { Memory } from '../../../../src/elements/memories/Memory.js';
import { MemorySaveHandler } from '../../../../src/handlers/mcp-aql/MemorySaveHandler.js';
import { ElementType } from '../../../../src/portfolio/types.js';
import { PortfolioSyncManager } from '../../../../src/portfolio/PortfolioSyncManager.js';
import { GitHubPortfolioIndexer } from '../../../../src/portfolio/GitHubPortfolioIndexer.js';
import { PortfolioManager } from '../../../../src/portfolio/PortfolioManager.js';
import { FileLockManager } from '../../../../src/security/fileLockManager.js';
import { FileOperationsService } from '../../../../src/services/FileOperationsService.js';
import { SerializationService } from '../../../../src/services/SerializationService.js';
import { DollhouseContainer } from '../../../../src/di/Container.js';
import { ValidationRegistry } from '../../../../src/services/validation/ValidationRegistry.js';
import { TriggerValidationService } from '../../../../src/services/validation/TriggerValidationService.js';
import { ValidationService } from '../../../../src/services/validation/ValidationService.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createTestMetadataService } from '../../../helpers/di-mocks.js';
import { ElementEventDispatcher } from '../../../../src/events/ElementEventDispatcher.js';
import { createTestStorageFactory } from '../../../helpers/createTestStorageFactory.js';

// Create a shared MetadataService instance for all tests
const metadataService = createTestMetadataService();

describe('MemoryManager', () => {
  beforeEach(() => SecurityMonitor.clearAllEventsForTesting());
  let container: InstanceType<typeof DollhouseContainer>;
  let manager: InstanceType<typeof MemoryManager>;
  let testDir: string;
  let memoriesDir: string;

  beforeAll(async () => {
    // Create test directory
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-manager-test-'));
    process.env.DOLLHOUSE_PORTFOLIO_DIR = testDir;

    // Create DI container
    container = new DollhouseContainer();

    // Register PortfolioManager, FileLockManager, FileOperationsService, and MemoryManager in DI container
    container.replace('FileLockManager', () => new FileLockManager());
    container.replace('FileOperationsService', () => new FileOperationsService(container.resolve('FileLockManager')));
    container.replace('PortfolioManager', () => new PortfolioManager(container.resolve('FileOperationsService'), { baseDir: testDir }));
    container.replace('SerializationService', () => new SerializationService());
    container.replace('ValidationRegistry', () => new ValidationRegistry(
      new ValidationService(),
      new TriggerValidationService(),
      metadataService
    ));
    container.replace('MemoryManager', () => new MemoryManager({
      portfolioManager: container.resolve('PortfolioManager'),
      fileLockManager: container.resolve('FileLockManager'),
      fileOperationsService: container.resolve('FileOperationsService'),
      validationRegistry: container.resolve('ValidationRegistry'),
      serializationService: container.resolve('SerializationService'),
      metadataService,
      eventDispatcher: new ElementEventDispatcher(),
    storageLayerFactory: createTestStorageFactory(),
    }));

    // Resolve instances from container
    manager = container.resolve('MemoryManager');

    memoriesDir = path.join(testDir, 'memories');
    await fs.mkdir(memoriesDir, { recursive: true });
  });

  afterAll(async () => {
    // Dispose DI container
    await container.dispose();

    // Clean up
    await fs.rm(testDir, { recursive: true, force: true });
    delete process.env.DOLLHOUSE_PORTFOLIO_DIR;
  });
  
  afterEach(async () => {
    // Clean memories directory between tests (including date folders)
    try {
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
      // Ignore cleanup errors
    }

    // Clear manager caches to avoid stale data between tests
    manager.clearCache();
  });

  it('skips repeat downloads of a corrected indexed memory even when equivalent duration text changes', async () => {
    const indexer = new GitHubPortfolioIndexer();
    const type = ElementType.MEMORY;
    const files = ['notes.md', 'notes.yaml'].map(name => ({type: 'file', path: 'memories/' + name, name}));
    const report = await indexer['createIndexEntriesBatch'](type, files);
    expect(report.items.map(item => item.path)).toEqual(['memories/notes.md']);
    const sync = new PortfolioSyncManager({
      managerLookup: {managerFor: () => manager},
      configManager: {getConfig: () => ({sync: {individual: {require_confirmation: true}}})},
      indexer: {getIndex: async () => ({elements: new Map([[type, report.items]])})},
    } as never);
    const pathName = path.join(memoriesDir, 'notes.yaml');
    const source = 'name: notes\ndescription: Stored memory\nretentionDays: 30d\nentries: []\n';
    await fs.writeFile(pathName, source.replace('30d', '30'));
    const fetchSource = jest.spyOn(sync as any, 'fetchRemoteElementContent').mockResolvedValue(source);
    const write = jest.spyOn(manager, 'writeDefinitionContent');
    try {
      const download = (force: boolean) => sync['downloadElement']('notes', type, undefined, force, 'token');
      expect(await download(true)).toMatchObject({success: true});
      expect(await fs.readFile(pathName, 'utf8')).toContain('retentionDays: 999999');
      manager.clearCache();
      expect(await download(false)).toMatchObject({success: true, skipped: true});
      fetchSource.mockResolvedValue(source.replace('30d', '1y'));
      expect(await download(true)).toMatchObject({success: true, skipped: true});
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      fetchSource.mockRestore();
      write.mockRestore();
    }
  });

  it.each([false, true])('imports stored configuration before appending markdown with nested metadata=%s', async nested => {
    const fields = ['name: Imported legacy', 'description: Imported notes', 'privacy_level: invalid',
      'storage_backend: indexed', 'on_full: typo', 'retentionDays: "30"', 'maxEntries: .nan'];
    const header = nested ? ['metadata:', ...fields.map(field => '  ' + field)] : fields;
    const raw = ['---', ...header, 'entries:', '  - id: old', '    content: Stored note',
      '    timestamp: "2026-09-28T12:00:00.000Z"', '    expiresAt: "2030-05-15T12:00:00.000Z"', '---', 'New note'].join('\n');
    const memory = await manager.importElement(raw);
    expect(memory.metadata).toMatchObject({privacyLevel: 'private', storageBackend: 'indexed', onFull: 'error',
      retentionDays: 30, maxEntries: 1000});
    expect(memory.getEntries().size).toBe(2);
    expect((await memory.getEntry('old'))?.expiresAt?.toISOString()).toBe('2030-05-15T12:00:00.000Z');
    await expect(manager.importElement(raw.replace('.nan', '-42'))).rejects.toThrow('maxEntries');
  });

  it.each(['30', '30d'])('loads stored direct retention %s without changing existing dates or source bytes', async retention => {
    const file = 'stored-retention.yaml';
    const location = path.join(memoriesDir, file);
    const source = ['name: Stored retention', 'description: Existing notes', 'maxEntries: .nan',
      'retentionDays: "' + retention + '"', 'entries:', '  - id: "old"', '    content: "Existing entry"',
      '    timestamp: "2026-09-28T12:00:00.000Z"'].join('\n');
    await fs.writeFile(location, source);
    const loaded = await manager.load(file);
    expect(await fs.readFile(location, 'utf8')).toBe(source);
    expect(loaded.metadata.maxEntries).toBe(1000);
    expect(loaded.getOnFullPolicy()).toBe(retention === '30' ? 'evict_oldest' : 'error');
    const added = await loaded.addEntry('Added after load');
    const expiry = new Date(added.timestamp);
    expiry.setDate(expiry.getDate() + (retention === '30' ? 30 : 999999));
    expect(Math.abs(added.expiresAt!.getTime() - expiry.getTime())).toBeLessThan(1000);
    await manager.save(loaded);
    const stored = await fs.readFile(location, 'utf8');
    expect(stored).toContain('maxEntries: 1000');
    await manager.assertGuardedReadFidelity(stored, file, 'Stored retention', true);
    manager.clearCache();
    const fresh = await manager.load(file);
    expect(fresh.getOnFullPolicy()).toBe(loaded.getOnFullPolicy());
    expect((await fresh.getEntry('old'))?.timestamp.toISOString()).toBe('2026-09-28T12:00:00.000Z');
  });

  it.each(['', 'maxEntries: .nan', 'priority: .inf'])('preserves the guarded hydration of a stored head with %s', async config => {
    const raw = [config, 'name: Example', 'description: Test memory Example', 'author: test-author', 'version: 1.0.0',
      'memoryType: user', 'autoLoad: false', 'tags:', '  - test', 'entries:', '  - id: "one"',
      '    content: "Preserved entry"', '    timestamp: "2026-09-28T12:00:00.000Z"'].join('\n');
    await manager.assertGuardedReadFidelity(raw, 'example.yaml', 'Example', true);
    if (config) await expect(manager.assertGuardedReadFidelity(raw, 'example.yaml', 'Example')).rejects.toThrow();
  });

  it('returns a rejected promise instead of throwing for guarded findForUpdate', async () => {
    const original = (manager as any).guardedUpdateAdapter;
    (manager as any).guardedUpdateAdapter = {};
    try {
      let pending!: ReturnType<typeof manager.findForUpdate>;
      expect(() => { pending = manager.findForUpdate('guarded-memory'); }).not.toThrow();
      await expect(pending.catch(cause => cause.message)).resolves.toBe('Memory updates require the memory head contract');
    } finally { (manager as any).guardedUpdateAdapter = original; }
  });

  it('propagates a denied system probe without trying later memory locations', async () => {
    const denied = Object.assign(new Error('system access denied'), { code: 'EACCES' });
    const fileOperations = container.resolve<FileOperationsService>('FileOperationsService');
    const exists = jest.spyOn(fileOperations, 'exists').mockRejectedValue(denied);
    const dates = jest.spyOn(manager as unknown as { getDateFolders(): Promise<string[]> }, 'getDateFolders');
    try {
      await expect(manager['resolveMemoryPath']('missing.yaml')).rejects.toBe(denied);
      expect(exists).toHaveBeenCalledTimes(1);
      expect(exists).toHaveBeenCalledWith(path.join(memoriesDir, 'system', 'missing.yaml'));
      expect(dates).not.toHaveBeenCalled();
    } finally {
      exists.mockRestore();
      dates.mockRestore();
    }
  });

  it('audits the stored parse reason without reloading an unindexed memory', async () => {
    await fs.writeFile(path.join(memoriesDir, 'parse-reason.yaml'), 'metadata: [unfinished');
    const audit = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    const load = jest.spyOn(manager, 'load');
    try {
      expect(await manager.listReport()).toMatchObject({ items: [], complete: false });
      expect(load).not.toHaveBeenCalled();
      const failures = audit.mock.calls.filter(([event]) => event.type === MEMORY_SECURITY_EVENTS.MEMORY_LIST_ITEM_FAILED);
      expect(failures).toHaveLength(1);
      expect(failures[0][0].details).toContain('parse-reason.yaml');
      expect(failures[0][0].details).toContain('content is not valid memory YAML');
      expect(failures[0][0].details).not.toContain('unfinished');
      expect(failures[0][0].details).not.toContain(memoriesDir);
    } finally {
      load.mockRestore();
      audit.mockRestore();
    }
  });

  it('emits a memory-list failure once for each caller sharing a path', async () => {
    await fs.writeFile(path.join(memoriesDir, 'broken.yaml'), 'metadata: [unfinished');
    let namespace = 'alice';
    const scope = jest.spyOn(manager as any, 'getCacheNamespace').mockImplementation(() => namespace);
    const failures = () => SecurityMonitor.getEventsByType(MEMORY_SECURITY_EVENTS.MEMORY_LIST_ITEM_FAILED);
    try {
      await manager.listReport();
      // Per-user suppression prevents another event for this caller's repeated failure.
      await manager.listReport();
      expect(failures()).toHaveLength(1);
      namespace = 'bob';
      await manager.listReport();
      await manager.listReport();
      expect(failures()).toHaveLength(2);
      namespace = 'alice';
      await manager.listReport();
      expect(failures()).toHaveLength(2);
    } finally {
      scope.mockRestore();
    }
  });

  describe('save and load', () => {
    it('should save and load a memory', async () => {
      const memory = new Memory({
        name: 'Test Memory',
        description: 'A test memory'
      }, metadataService);
      
      await memory.addEntry('First entry', ['test']);
      await memory.addEntry('Second entry', ['test', 'important']);
      
      await manager.save(memory, 'test-memory.yaml');
      
      const loaded = await manager.load('test-memory.yaml');
      expect(loaded.metadata.name).toBe('Test Memory');
      expect(loaded.metadata.description).toBe('A test memory');
      
      const entries = await loaded.search({});
      expect(entries).toHaveLength(2);
      // Entries should be sorted newest first
      const contents = entries.map(e => e.content);
      expect(contents).toContain('First entry');
      expect(contents).toContain('Second entry');
    });
    
    it('should keep an explicit onFull policy across save and load (#2859)', async () => {
      const cache = new Memory({ name: 'Cache Memory', onFull: 'evict_oldest' }, metadataService);
      await cache.addEntry('Cached value');
      await manager.save(cache, 'cache-memory.yaml');

      const loaded = await manager.load('cache-memory.yaml');

      expect(loaded.getOnFullPolicy()).toBe('evict_oldest');
      expect(loaded.metadata.onFull).toBe('evict_oldest');
    });

    it('should default a reloaded permanent memory to onFull error (#2859)', async () => {
      const log = new Memory({ name: 'Permanent Memory' }, metadataService);
      await log.addEntry('Logged value');
      await manager.save(log, 'permanent-memory.yaml');

      const loaded = await manager.load('permanent-memory.yaml');

      expect(loaded.getOnFullPolicy()).toBe('error');
    });

    it('fails closed for invalid policies at create, import, and legacy load boundaries', async () => {
      for (const key of ['onFull', 'on_full']) {
        await expect(manager.create({
          name: 'Invalid Create Policy', description: 'Create-boundary policy test',
          retentionDays: 30, maxEntries: 1, [key]: 'errorr',
        })).rejects.toThrow('onFull');
      }

      const imported = await manager.importElement(JSON.stringify({
        metadata: { name: 'Invalid Import Alias', retentionDays: 30, maxEntries: 1, on_full: 123 },
        entries: [{ id: 'imported-entry', content: 'Imported kept', timestamp: new Date().toISOString() }],
      }), 'json');
      expect(imported.metadata.onFull).toBe('error');
      await expect(imported.addEntry('Blocked')).rejects.toThrow('is full');
      expect(imported.getEntries().has('imported-entry')).toBe(true);

      const relativePath = '2026-09-28/invalid-legacy-policy.yaml';
      const fullPath = path.join(memoriesDir, relativePath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, `metadata:\n  name: Invalid Legacy Policy\n  retentionDays: 30\n  maxEntries: 1\n  onFull: null\n  on_full: evict_oldest\nentries:\n  - id: legacy-entry\n    content: Legacy kept\n    timestamp: ${new Date().toISOString()}\n`);
      const loaded = await manager.load(relativePath);
      expect(loaded.metadata.onFull).toBe('error');
      await expect(loaded.addEntry('Blocked')).rejects.toThrow('is full');
      expect(loaded.getEntries().has('legacy-entry')).toBe(true);
    });

    it('should handle file not found', async () => {
      await expect(manager.load('non-existent.yaml')).rejects.toThrow();
    });
    
    it('should validate memory before saving', async () => {
      // retentionDays: -1 is invalid (MIN is 1)
      const invalidMemory = new Memory({ retentionDays: -1 }, metadataService);
      await expect(manager.save(invalidMemory, 'invalid.yaml')).rejects.toThrow('Invalid memory');
    });
    
    it('should prevent path traversal in load', async () => {
      await expect(manager.load('../../../etc/passwd')).rejects.toThrow('Path traversal detected');
      await expect(manager.load('/absolute/path/memory.yaml')).rejects.toThrow('Path traversal detected');
    });
    
    it('should prevent path traversal in save', async () => {
      const memory = new Memory({}, metadataService);
      await expect(manager.save(memory, '../../../etc/passwd')).rejects.toThrow('Path traversal detected');
    });

    it('should reject saving memory YAML with top-level externalRestrictions in metadata', async () => {
      const memory = new Memory({
        name: 'Broken Memory Policy',
        description: 'Misnested external restrictions',
      }, metadataService);

      (memory.metadata as any).externalRestrictions = {
        description: 'misnested',
        denyPatterns: ['Bash:rm *'],
      };

      await expect(manager.save(memory, 'broken-memory.yaml'))
        .rejects.toThrow('externalRestrictions must be nested under gatekeeper.externalRestrictions');
    });

    it('should reject saving memory YAML with malformed gatekeeper externalRestrictions', async () => {
      const memory = new Memory({
        name: 'Invalid Memory Policy',
        description: 'Missing external restriction description',
        gatekeeper: {
          externalRestrictions: {
            denyPatterns: ['Bash:rm *'],
          },
        } as any,
      }, metadataService);

      await expect(manager.save(memory, 'invalid-memory.yaml'))
        .rejects.toThrow('externalRestrictions.description is required');
    });
    
    it('should cache loaded memories', async () => {
      const memory = new Memory({ name: 'Cached Memory' }, metadataService);
      await manager.save(memory, 'cached.yaml');
      
      const loaded1 = await manager.load('cached.yaml');
      const loaded2 = await manager.load('cached.yaml');
      
      // Should be the same instance
      expect(loaded1).toBe(loaded2);
    });

    it('should save loaded memory back to its existing path when save path is omitted (Issue #699)', async () => {
      const existingRelativePath = '2025-09-17/project-context.yaml';

      const memory = new Memory({ name: 'Project Context' }, metadataService);
      await memory.addEntry('Original entry', ['test']);
      await manager.save(memory, existingRelativePath);

      const loaded = await manager.load(existingRelativePath);
      await loaded.addEntry('Updated entry', ['test']);

      // Simulates addEntry debounce path: manager.save(memory) without explicit filePath
      await manager.save(loaded);

      expect(loaded.getFilePath().replaceAll('\\', '/')).toBe(existingRelativePath);

      const dateFolders = (await fs.readdir(memoriesDir, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
        .map(entry => entry.name);

      let copies = 0;
      for (const folder of dateFolders) {
        const folderFiles = await fs.readdir(path.join(memoriesDir, folder));
        if (folderFiles.includes('project-context.yaml')) {
          copies += 1;
        }
      }

      // Must remain a single on-disk file, not one copy per day
      expect(copies).toBe(1);

      const reloaded = await manager.load(existingRelativePath);
      const entries = await reloaded.search({});
      expect(entries.some(entry => entry.content === 'Updated entry')).toBe(true);
    });

    it('should preserve instructions through save/load round-trip (#918)', async () => {
      const memory = new Memory({
        name: 'Guided Memory',
        description: 'A memory with behavioral instructions'
      }, metadataService);
      memory.instructions = 'Always summarize entries in bullet points. Prioritize recent information.';
      await memory.addEntry('First data point', ['research']);

      await manager.save(memory, 'guided-memory.yaml');

      // Clear cache to force a real file read
      manager.clearCache();

      const loaded = await manager.load('guided-memory.yaml');
      expect(loaded.instructions).toBe('Always summarize entries in bullet points. Prioritize recent information.');
      expect(loaded.metadata.name).toBe('Guided Memory');

      const loadedEntries = await loaded.search({});
      expect(loadedEntries).toHaveLength(1);
      expect(loadedEntries[0].content).toBe('First data point');
    });

    it('should include format_version in serialized output (#912/#918)', async () => {
      const memory = new Memory({
        name: 'Versioned Memory',
        description: 'Tests format marker'
      }, metadataService);
      await memory.addEntry('test entry', []);

      // Access serializeElement directly to check output
      const serialized = await (manager as any).serializeElement(memory);
      expect(serialized).toContain('format_version: v2');

      // After load, format_version should be stripped from runtime metadata
      await manager.save(memory, 'versioned-memory.yaml');
      manager.clearCache();
      const loaded = await manager.load('versioned-memory.yaml');
      expect((loaded.metadata as any).format_version).toBeUndefined();
    });
  });
  
  describe('list', () => {
    it('should list all memory files', async () => {
      const memory1 = new Memory({ name: 'Memory 1' }, metadataService);
      const memory2 = new Memory({ name: 'Memory 2' }, metadataService);
      
      await manager.save(memory1, 'memory1.yaml');
      await manager.save(memory2, 'memory2.yaml');
      
      const memories = await manager.list();
      expect(memories).toHaveLength(2);
      expect(memories.map(m => m.metadata.name).sort()).toEqual(['Memory 1', 'Memory 2']);
    });
    
    it('should handle empty directory', async () => {
      const memories = await manager.list();
      expect(memories).toHaveLength(0);
    });
    
    it('should skip non-memory files', async () => {
      const memory = new Memory({ name: 'Valid Memory' }, metadataService);
      await manager.save(memory, 'valid.yaml');
      
      // Create non-memory file
      await fs.writeFile(path.join(memoriesDir, 'readme.txt'), 'Not a memory');
      
      const memories = await manager.list();
      expect(memories).toHaveLength(1);
      expect(memories[0].metadata.name).toBe('Valid Memory');
    });
    
    it('should continue on corrupted files', async () => {
      const memory = new Memory({ name: 'Good Memory' }, metadataService);
      await manager.save(memory, 'good.yaml');
      
      // Create corrupted file that will fail metadata validation
      await fs.writeFile(path.join(memoriesDir, 'bad.yaml'), `
metadata:
  # Missing required name field
  description: Corrupted memory
data:
  entries: []
`);
      
      const memories = await manager.list();
      // Should only load memories with valid metadata
      const validMemories = memories.filter(m => m.metadata.name && m.metadata.name !== 'Unnamed Memory');
      expect(validMemories).toHaveLength(1);
      expect(validMemories[0].metadata.name).toBe('Good Memory');
    });

    // Regression test for v1.9.4 bug fix
    it('should parse memory names correctly from SecureYamlParser data property', async () => {
      // This tests the specific bug where parseMemoryFile was looking for
      // parsed.metadata instead of parsed.data, causing all memories to show
      // as "Unnamed Memory"

      // Create a memory with a specific name
      const testMemory = new Memory({
        name: 'Test Memory Name',
        description: 'Testing that names are parsed correctly'
      }, metadataService);
      await manager.save(testMemory, 'regression-test.yaml');

      // Load the memories using list() which internally uses parseMemoryFile
      const memories = await manager.list();

      // The bug would cause this to be "Unnamed Memory" instead of the actual name
      expect(memories).toHaveLength(1);
      expect(memories[0].metadata.name).toBe('Test Memory Name');
      expect(memories[0].metadata.name).not.toBe('Unnamed Memory');

      // Also test that the description was parsed correctly
      expect(memories[0].metadata.description).toBe('Testing that names are parsed correctly');
    });

    // Test for pure YAML format handling (v1.9.5 fix)
    it('should handle pure YAML files without frontmatter markers', async () => {
      // Create a pure YAML memory file (simulating v1.9.3+ format)
      const pureYaml = `entries:
  - content: Test entry
    id: test-1
    timestamp: ${new Date().toISOString()}
metadata:
  name: Pure YAML Memory
  description: Memory saved as pure YAML
  version: 1.0.0
extensions:
  storageBackend: memory
stats:
  entryCount: 1`;

      // Write the pure YAML directly to test the parsing
      const dateFolder = new Date().toISOString().split('T')[0];
      const folderPath = path.join(memoriesDir, dateFolder);
      await fs.mkdir(folderPath, { recursive: true });
      await fs.writeFile(path.join(folderPath, 'pure-yaml-test.yaml'), pureYaml);

      // Load the memory
      const loaded = await manager.load(`${dateFolder}/pure-yaml-test.yaml`);

      expect(loaded.metadata.name).toBe('Pure YAML Memory');
      expect(loaded.metadata.description).toBe('Memory saved as pure YAML');
      expect(loaded.metadata.version).toBe('1.0.0');
    });

    // Test for frontmatter format handling (backward compatibility)
    it('should handle markdown files with YAML frontmatter', async () => {
      // Create a memory file with frontmatter markers
      const frontmatterYaml = `---
metadata:
  name: Frontmatter Memory
  description: Memory with frontmatter markers
  version: 2.0.0
entries:
  - content: Frontmatter entry
    id: fm-1
    timestamp: ${new Date().toISOString()}
---

# Optional markdown content`;

      // Write the frontmatter YAML
      const dateFolder = new Date().toISOString().split('T')[0];
      const folderPath = path.join(memoriesDir, dateFolder);
      await fs.mkdir(folderPath, { recursive: true });
      await fs.writeFile(path.join(folderPath, 'frontmatter-test.yaml'), frontmatterYaml);

      // Load the memory
      const loaded = await manager.load(`${dateFolder}/frontmatter-test.yaml`);

      expect(loaded.metadata.name).toBe('Frontmatter Memory');
      expect(loaded.metadata.description).toBe('Memory with frontmatter markers');
      expect(loaded.metadata.version).toBe('2.0.0');
    });

    it('preserves a full legacy memory body above the ordinary entry limit through save and reload', async () => {
      const body = 'Legacy body content. '.repeat(8_000); // >100KB, <256KB serialized
      const relativePath = '2026-09-28/full-legacy-body.yaml';
      const fullPath = path.join(memoriesDir, relativePath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, `---\nmetadata:\n  name: Full Legacy Body\n  maxEntries: 1\n  onFull: error\nentries:\n  - id: original\n    content: original entry\n    timestamp: 2026-09-28T00:00:00.000Z\n---\n\n${body}`);

      const loaded = await manager.load(relativePath);
      expect(loaded.getEntries().size).toBe(2);
      expect(loaded.getAllEntries().find(entry => entry.source === 'file')?.content).toBe(body.trim());
      expect(loaded.getAllEntries().find(entry => entry.source === 'file')?.trustLevel).toBe('untrusted');
      await expect(loaded.addEntry('new entry')).rejects.toThrow('is full');

      await manager.save(loaded);
      manager.clearCache();
      const reloaded = await manager.load(relativePath);
      expect(reloaded.getEntries().size).toBe(2);
      expect(reloaded.getAllEntries().find(entry => entry.source === 'file')?.content).toBe(body.trim());
      expect(reloaded.getAllEntries().some(entry => entry.id === 'original')).toBe(true);

      const ordinary = new Memory({ name: 'Ordinary limit' }, metadataService);
      const added = await ordinary.addEntry('x'.repeat(120 * 1024));
      expect(added.content).toHaveLength(100 * 1024);
    });

    it('restores an eviction when the real YAML-size preflight rejects a new entry', async () => {
      const memory = new Memory({ name: 'Near YAML limit', maxEntries: 2, onFull: 'evict_oldest' }, metadataService);
      const oldest = await memory.addEntry('oldest');
      memory.appendLoadedMarkdownBody('b'.repeat(200 * 1024));
      await manager.assertPersistable(memory);
      const save = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
      const handler = new MemorySaveHandler({
        memoryManager: {
          find: async () => memory,
          assertPersistable: manager.assertPersistable.bind(manager),
          save,
        },
      } as unknown as ConstructorParameters<typeof MemorySaveHandler>[0], name => name);

      await expect(handler.dispatch('addEntry', {
        element_name: 'Near YAML limit',
        content: 'n'.repeat(100 * 1024),
      })).rejects.toThrow('maximum serialized size');
      expect(memory.getEntries().size).toBe(2);
      expect(memory.getEntries().has(oldest.id)).toBe(true);
      expect(memory.getPolicyRemovedCount()).toBe(0);
      expect(save).not.toHaveBeenCalled();
    });

    // Test edge case: empty file
    it('should handle empty memory files gracefully', async () => {
      const dateFolder = new Date().toISOString().split('T')[0];
      const folderPath = path.join(memoriesDir, dateFolder);
      await fs.mkdir(folderPath, { recursive: true });
      await fs.writeFile(path.join(folderPath, 'empty.yaml'), '');

      const loaded = await manager.load(`${dateFolder}/empty.yaml`);
      expect(loaded.metadata.name).toBe('Unnamed Memory');
    });

    // Test mixed format scenario
    it('should handle both pure YAML and frontmatter files in same directory', async () => {
      const dateFolder = new Date().toISOString().split('T')[0];
      const folderPath = path.join(memoriesDir, dateFolder);
      await fs.mkdir(folderPath, { recursive: true });

      // Save pure YAML file with full structure
      const pureYaml = `metadata:
  name: Pure Format
  version: 1.0.0
entries: []`;
      await fs.writeFile(path.join(folderPath, 'pure.yaml'), pureYaml);

      // Save frontmatter file with full structure
      const frontmatterYaml = `---
metadata:
  name: Frontmatter Format
  version: 1.0.0
entries: []
---`;
      await fs.writeFile(path.join(folderPath, 'frontmatter.yaml'), frontmatterYaml);

      // List should find both
      const memories = await manager.list();
      const names = memories.map(m => m.metadata.name).sort();

      // Debug output if test fails
      if (names.length === 0) {
        console.log('No memories found. Date folder:', dateFolder);
        console.log('Folder path:', folderPath);
        const files = await fs.readdir(folderPath);
        console.log('Files in folder:', files);
      }

      expect(names).toContain('Frontmatter Format');
      expect(names).toContain('Pure Format');
    });
  });
  
  describe('find and findMany', () => {
    beforeEach(async () => {
      const memory1 = new Memory({ name: 'Work Memory', tags: ['work'] }, metadataService);
      const memory2 = new Memory({ name: 'Personal Memory', tags: ['personal'] }, metadataService);
      const memory3 = new Memory({ name: 'Work Notes', tags: ['work', 'important'] }, metadataService);
      
      await manager.save(memory1, 'work-memory.yaml');
      await manager.save(memory2, 'personal-memory.yaml');
      await manager.save(memory3, 'work-notes.yaml');
    });
    
    it('should find single memory matching predicate', async () => {
      const found = await manager.find(m => m.metadata.name === 'Personal Memory');
      expect(found).toBeDefined();
      expect(found?.metadata.name).toBe('Personal Memory');
    });
    
    it('should return undefined when no match', async () => {
      const found = await manager.find(m => m.metadata.name === 'Non-existent');
      expect(found).toBeUndefined();
    });
    
    it('should find multiple memories matching predicate', async () => {
      const found = await manager.findMany(m => 
        m.metadata.tags?.includes('work') || false
      );
      expect(found).toHaveLength(2);
      expect(found.map(m => m.metadata.name).sort()).toEqual(['Work Memory', 'Work Notes']);
    });
  });
  
  describe('delete', () => {
    it('should delete memory file', async () => {
      const memory = new Memory({ name: 'To Delete' }, metadataService);
      await manager.save(memory, 'delete-me.yaml');
      
      await manager.delete('delete-me.yaml');
      
      const exists = await manager.exists('delete-me.yaml');
      expect(exists).toBe(false);
    });
    
    it('should not throw when deleting non-existent file', async () => {
      // Should not throw
      await expect(manager.delete('non-existent.yaml')).resolves.not.toThrow();
    });
    
    it('should remove from cache on delete', async () => {
      const memory = new Memory({ name: 'Cached' }, metadataService);
      await manager.save(memory, 'cached.yaml');
      
      // Load to cache
      await manager.load('cached.yaml');
      
      // Delete
      await manager.delete('cached.yaml');
      
      // Should fail to load
      await expect(manager.load('cached.yaml')).rejects.toThrow();
    });
  });
  
  describe('exists', () => {
    it('should return true for existing file', async () => {
      const memory = new Memory({}, metadataService);
      await manager.save(memory, 'exists.yaml');
      
      const exists = await manager.exists('exists.yaml');
      expect(exists).toBe(true);
    });
    
    it('should return false for non-existent file', async () => {
      const exists = await manager.exists('does-not-exist.yaml');
      expect(exists).toBe(false);
    });

    it('answers absence by construction for a non-memory extension and refuses a caller traversal directly', async () => {
      await expect(manager.exists('note.txt')).resolves.toBe(false);
      const refusal = await manager.exists(path.join('..', 'outside.yaml')).then(() => undefined, (error: Error) => error);
      expect(refusal?.message).toContain('Path traversal detected');
      expect(refusal?.name).not.toBe('ElementUnreadableError');
    });
  });

  describe('delete by name', () => {
    it('resolves a stored name containing dots through the index instead of refusing it as a path', async () => {
      const memory = new Memory({ name: 'v1..2' }, metadataService);
      await manager.save(memory, 'v1-2.yaml');
      await manager.delete('v1..2');
      await expect(manager.exists('v1-2.yaml')).resolves.toBe(false);
    });
  });
  
  describe('create', () => {
    it('should create new memory instance', async () => {
      const memory = await manager.create({
        name: 'New Memory',
        description: 'Created by manager'
      });
      
      expect(memory).toBeInstanceOf(Memory);
      expect(memory.metadata.name).toBe('New Memory');
      expect(memory.metadata.description).toBe('Created by manager');
    });
  });
  
  describe('import and export', () => {
    it('should export memory to YAML', async () => {
      const memory = new Memory({ name: 'Export Test' }, metadataService);
      await memory.addEntry('Test entry', ['export']);
      
      const exported = await manager.exportElement(memory);
      expect(exported).toContain('name: Export Test');
      expect(exported).toContain('Test entry');
      expect(exported).toContain('export');
    });
    
    it('should import memory from YAML', async () => {
      const yaml = `
metadata:
  name: Imported Memory
  description: From YAML
  tags:
    - imported
data:
  entries:
    - id: entry-1
      content: Imported content
      tags:
        - test
      timestamp: ${new Date().toISOString()}
`;
      
      const memory = await manager.importElement(yaml);
      expect(memory.metadata.name).toBe('Imported Memory');
      expect(memory.metadata.description).toBe('From YAML');
      
      const entries = await memory.search({});
      expect(entries).toHaveLength(1);
      expect(entries[0].content).toBe('Imported content');
    });
    
    it('should import memory from JSON', async () => {
      const json = JSON.stringify({
        metadata: {
          name: 'JSON Memory'
        },
        entries: [{
          id: 'json-1',
          content: 'From JSON',
          timestamp: new Date().toISOString()
        }]
      });
      
      const memory = await manager.importElement(json, 'json');
      expect(memory.metadata.name).toBe('JSON Memory');
      
      const entries = await memory.search({});
      expect(entries).toHaveLength(1);
      expect(entries[0].content).toBe('From JSON');
    });
    
    it('should reject import without name', async () => {
      const yaml = 'metadata:\n  description: No name';
      await expect(manager.importElement(yaml)).rejects.toThrow('must have metadata with name');
    });
  });
  
  describe('validate', () => {
    it('should validate memory element', () => {
      const validMemory = new Memory({ name: 'Valid', retentionDays: 30 }, metadataService);
      const result = manager.validate(validMemory);
      expect(result.valid).toBe(true);

      // retentionDays: -1 is invalid (MIN is 1)
      const invalidMemory = new Memory({ retentionDays: -1 }, metadataService);
      const invalidResult = manager.validate(invalidMemory);
      expect(invalidResult.valid).toBe(false);
    });
  });

  describe('validatePath', () => {
    it('should validate safe paths', () => {
      expect(manager.validatePath('memory.yaml')).toBe(true);
      expect(manager.validatePath('subfolder/memory.yaml')).toBe(true); // Subfolders are allowed
      expect(manager.validatePath('memory.md')).toBe(true);
    });

    it('should reject dangerous paths', () => {
      expect(manager.validatePath('../../../etc/passwd')).toBe(false);
      expect(manager.validatePath('/absolute/path')).toBe(false);
      expect(manager.validatePath('memory.txt')).toBe(false); // Wrong extension
    });
  });
  
  describe('getElementType and getFileExtension', () => {
    it('should return correct element type', () => {
      expect(manager.getElementType()).toBe(ElementType.MEMORY);
    });
    
    it('should return correct file extension', () => {
      expect(manager.getFileExtension()).toBe('.yaml');
    });
  });
  
  describe('Security Tests', () => {
    it('should prevent YAML bombs', async () => {
      const yamlBomb = `
a: &a ["lol","lol","lol","lol","lol","lol","lol","lol","lol"]
b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]
c: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]
`;
      await expect(manager.importElement(yamlBomb)).rejects.toThrow();
    });
    
    it('should handle malformed YAML safely', async () => {
      const badYaml = `
metadata:
  name: Test
  invalid: *undefined_anchor
`;
      await expect(manager.importElement(badYaml)).rejects.toThrow();
    });
    
    it('should sanitize imported data', async () => {
      const yaml = `
metadata:
  name: <script>alert('xss')</script>Test Memory
data:
  entries:
    - id: test
      content: <img src=x onerror=alert('xss')>Some content
      timestamp: ${new Date().toISOString()}
`;
      
      const memory = await manager.importElement(yaml);
      expect(memory.metadata.name).not.toContain('<script>');
      
      const entries = await memory.search({});
      expect(entries[0].content).not.toContain('<img');
    });
  });

  describe('date folder structure', () => {
    beforeEach(async () => {
      // Ensure clean state for each test in this group
      try {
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
        // Ignore cleanup errors
      }
    });

    it('should create date-based folders when saving', async () => {
      const memory = new Memory({
        name: 'Test Memory',
        description: 'Testing date folders'
      }, metadataService);

      await manager.save(memory);

      // Check that a date folder was created
      const entries = await fs.readdir(memoriesDir, { withFileTypes: true });
      const dateFolders = entries.filter(e => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name));
      expect(dateFolders).toHaveLength(1);

      // Check file exists in date folder
      const dateFolder = dateFolders[0].name;
      const files = await fs.readdir(path.join(memoriesDir, dateFolder));
      expect(files.some(f => f.includes('test-memory'))).toBe(true);
    });

    it('should handle collisions by moving existing file to backup (Issue #49)', async () => {
      // Issue #49: When saving a memory with the same name, the existing file
      // should be moved to backup instead of creating a -v2 versioned file

      const memoryName = 'Same Name';

      // Save first memory
      const memory1 = new Memory({ name: memoryName, description: 'First version' }, metadataService);
      await memory1.addEntry('First entry', ['test']);
      await manager.save(memory1);

      // Check that a date folder was created
      const entries = await fs.readdir(memoriesDir, { withFileTypes: true });
      const dateFolders = entries.filter(e => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name));
      expect(dateFolders).toHaveLength(1);
      const dateFolder = dateFolders[0].name;

      // Verify first file exists
      let files = await fs.readdir(path.join(memoriesDir, dateFolder));
      let yamlFiles = files.filter(f => f.endsWith('.yaml') && !f.includes('.backup-'));
      expect(yamlFiles).toHaveLength(1);
      expect(yamlFiles[0]).toBe('same-name.yaml');

      // Save second memory with same name
      const memory2 = new Memory({ name: memoryName, description: 'Second version' }, metadataService);
      await memory2.addEntry('Second entry', ['test']);
      await manager.save(memory2);

      // Verify only ONE file exists in main folder (no -v2.yaml)
      files = await fs.readdir(path.join(memoriesDir, dateFolder));
      yamlFiles = files.filter(f => f.endsWith('.yaml') && !f.includes('.backup-'));
      expect(yamlFiles).toHaveLength(1);
      expect(yamlFiles[0]).toBe('same-name.yaml');

      // Verify backup file exists in backup folder
      const backupDir = path.join(memoriesDir, 'backups', 'user', dateFolder);
      const backupFiles = await fs.readdir(backupDir);
      const backupYamlFiles = backupFiles.filter(f => f.endsWith('.yaml') && f.includes('.backup-'));
      expect(backupYamlFiles).toHaveLength(1);
      expect(backupYamlFiles[0]).toMatch(/^same-name\.backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.yaml$/);

      // Verify the current file has the second memory's content
      const loadedMemory = await manager.load('same-name.yaml');
      expect(loadedMemory.metadata.description).toBe('Second version');
      const entries2 = loadedMemory.getAllEntries();
      expect(entries2).toHaveLength(1);
      expect(entries2[0].content).toBe('Second entry');
    });

    it('should find memories across date folders', async () => {
      // Clear cache to ensure fresh state
      manager.clearCache();

      // Create memories in different date folders
      const date1 = '2025-09-17';
      const date2 = '2025-09-18';

      await fs.mkdir(path.join(memoriesDir, date1), { recursive: true });
      await fs.mkdir(path.join(memoriesDir, date2), { recursive: true });

      const memory1 = new Memory({ name: 'Memory 1' }, metadataService);
      const memory2 = new Memory({ name: 'Memory 2' }, metadataService);

      // Manually save to specific date folders for testing
      await manager.save(memory1, `${date1}/memory1.yaml`);
      await manager.save(memory2, `${date2}/memory2.yaml`);

      // Clear cache again after saves to ensure fresh folder scan
      manager.clearCache();

      const memories = await manager.list();
      expect(memories).toHaveLength(2);
      expect(memories.map(m => m.metadata.name)).toContain('Memory 1');
      expect(memories.map(m => m.metadata.name)).toContain('Memory 2');
    });

    it('should detect duplicate content', async () => {
      const memory1 = new Memory({ name: 'Original' }, metadataService);
      await memory1.addEntry('Same content', ['test']);

      const memory2 = new Memory({ name: 'Duplicate' }, metadataService);
      await memory2.addEntry('Same content', ['test']);

      // Save both memories - the second should detect a duplicate
      await manager.save(memory1);
      await expect(manager.save(memory2)).resolves.toBeUndefined();
    });
  });

  describe('Whitespace Detection Optimization', () => {
    it('should efficiently detect whitespace at the beginning of content', async () => {
      // Test various whitespace combinations
      const testCases = [
        { content: '   ---\ndata: test', expectedStart: '---' },
        { content: '\t\t---\ndata: test', expectedStart: '---' },
        { content: '\n\n---\ndata: test', expectedStart: '---' },
        { content: '\r\n---\ndata: test', expectedStart: '---' },
        { content: ' \t\n\r---\ndata: test', expectedStart: '---' },
        { content: 'no-whitespace---', expectedStart: 'no-' },
        { content: '', expectedStart: '' }
      ];
      const loadSpy = jest.spyOn(manager, 'load');

      for (const testCase of testCases) {
        // Create a temporary file to test
        const testFile = path.join(testDir, `whitespace-test-${Date.now()}.yaml`);
        await fs.writeFile(testFile, testCase.content);

        // The load function uses the optimized whitespace detection
        try {
          if (testCase.content && testCase.content.includes('data:')) {
            await manager.load(path.basename(testFile));
          }
        } catch {
          // Some test cases might fail to parse, which is expected
        }

        // Clean up
        await fs.unlink(testFile);
      }

      expect(loadSpy).toHaveBeenCalledTimes(5);
    });

    it('should handle large files with leading whitespace efficiently', async () => {
      // Create a large file with lots of leading whitespace
      const largeWhitespace = ' '.repeat(1000) + '\t'.repeat(500) + '\n'.repeat(100);
      const content = largeWhitespace + '---\ndata: test\n---';

      const testFile = path.join(testDir, 'large-whitespace-test.yaml');
      await fs.writeFile(testFile, content);

      const startTime = Date.now();
      try {
        await manager.load(path.basename(testFile));
      } catch {
        // Parsing might fail, which is ok for this test
      }
      const endTime = Date.now();

      // Should process even large whitespace efficiently (under 100ms)
      expect(endTime - startTime).toBeLessThan(100);

      await fs.unlink(testFile);
    });
  });

  describe('Path Traversal Security', () => {
    it('should prevent path traversal with .. sequences', async () => {
      const maliciousPaths = [
        '../../../etc/passwd',
        '../../sensitive.yaml',
        './../../../etc/shadow',
        'normal/../../../etc/hosts',
        '..\\..\\..\\windows\\system32\\config\\sam'  // Windows style
      ];

      for (const maliciousPath of maliciousPaths) {
        await expect(manager.load(maliciousPath)).rejects.toThrow('Path traversal detected');
        await expect(manager.save(new Memory({}, metadataService), maliciousPath)).rejects.toThrow('Path traversal detected');
        await expect(manager.delete(maliciousPath)).rejects.toThrow('Path traversal detected');
      }
    });

    it('accepts every storage reference shape the memory layer owns, .yml included', async () => {
      const folder = path.join(memoriesDir, '2026-01-01');
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, 'legacy.yml'), 'metadata:\n  name: legacy-notes\n  description: legacy\nentries: []\n');
      const found = await manager.findByStorageIdentity('2026-01-01/legacy.yml');
      expect(found?.metadata.name).toBe('legacy-notes');
    });

    it('refuses path-shaped caller text by name with the validation error every type raises', async () => {
      const refusal = await manager.findByName('../../../etc/passwd').then(() => undefined, (error: Error) => error);
      expect(refusal).toBeInstanceOf(ValidationError);
      expect(refusal?.message).toBe('Invalid memory path: Invalid file path: Path traversal detected');
    });

    it('should prevent absolute path access', async () => {
      // Only test Unix-style absolute paths on Unix systems
      const absolutePaths = process.platform === 'win32' ?
        [
          'C:\\Windows\\System32\\config\\sam.yaml',
          '\\\\server\\share\\file.yaml'
        ] : [
          '/etc/passwd.yaml',
          '/home/user/secrets.yaml'
        ];

      for (const absolutePath of absolutePaths) {
        await expect(manager.load(absolutePath)).rejects.toThrow('Path traversal detected');
        await expect(manager.save(new Memory({}, metadataService), absolutePath)).rejects.toThrow('Path traversal detected');
        await expect(manager.delete(absolutePath)).rejects.toThrow('Path traversal detected');
      }
    });

    it('should allow legitimate relative paths', async () => {
      const legitimatePaths = [
        'memory.yaml',
        'subfolder/memory.yaml',
        '2024-03-20/session-notes.yaml',
        './current-memory.yaml'
      ];

      for (const legitimatePath of legitimatePaths) {
        // These should not throw path traversal errors
        // They might throw other errors (file not found, etc) which is fine
        try {
          await manager.load(legitimatePath);
        } catch (error: any) {
          expect(error.message).not.toContain('Path traversal detected');
        }
      }
    });

    it('should validate both original and normalized paths', async () => {
      // Test cases where normalization might hide traversal attempts
      const sneakyPaths = [
        './../../etc/passwd',  // Normalized would remove ./
        'valid/../../../etc/shadow',  // Looks like it starts valid
        'memories/../../private/data.yaml'  // Appears to be in memories
      ];

      for (const sneakyPath of sneakyPaths) {
        await expect(manager.load(sneakyPath)).rejects.toThrow('Path traversal detected');
      }
    });
  });

  describe('Backup File Filtering (Issue #13)', () => {
    it('should filter out backup files from system/ folder', async () => {
      // Create system/ folder
      const systemDir = path.join(memoriesDir, 'system');
      await fs.mkdir(systemDir, { recursive: true });

      // Create normal memory file
      await fs.writeFile(
        path.join(systemDir, 'system-memory.yaml'),
        'name: system-memory\ndescription: Normal system memory\nentries: []'
      );

      // Create backup files with different patterns
      await fs.writeFile(
        path.join(systemDir, 'system-memory.backup-2025-11-14-22-40-57-303.yaml'),
        'name: system-memory-backup\ndescription: Backup file\nentries: []'
      );
      await fs.writeFile(
        path.join(systemDir, 'old-backup.yaml'),
        'name: old-backup\ndescription: Old backup file\nentries: []'
      );

      const memories = await manager.list();
      const memoryNames = memories.map(m => m.metadata.name);

      // Should only include the normal memory, not backups
      expect(memoryNames).toContain('system-memory');
      expect(memoryNames).not.toContain('system-memory-backup');
      expect(memoryNames).not.toContain('old-backup');
    });

    it('should filter out backup files from adapters/ folder', async () => {
      // Create adapters/ folder
      const adaptersDir = path.join(memoriesDir, 'adapters');
      await fs.mkdir(adaptersDir, { recursive: true });

      // Create normal adapter memory
      await fs.writeFile(
        path.join(adaptersDir, 'adapter-memory.yaml'),
        'name: adapter-memory\ndescription: Normal adapter memory\nentries: []'
      );

      // Create backup file in adapters/
      await fs.writeFile(
        path.join(adaptersDir, 'adapter-memory.backup-2025-11-14.yaml'),
        'name: adapter-backup\ndescription: Backup file\nentries: []'
      );

      const memories = await manager.list();
      const memoryNames = memories.map(m => m.metadata.name);

      expect(memoryNames).toContain('adapter-memory');
      expect(memoryNames).not.toContain('adapter-backup');
    });

    it('should filter out backup files from root folder', async () => {
      // Create normal root memory
      await fs.writeFile(
        path.join(memoriesDir, 'root-memory.yaml'),
        'name: root-memory\ndescription: Normal root memory\nentries: []'
      );

      // Create backup file in root
      await fs.writeFile(
        path.join(memoriesDir, 'root-memory.backup-2025-11-14.yaml'),
        'name: root-backup\ndescription: Backup file\nentries: []'
      );

      const memories = await manager.list();
      const memoryNames = memories.map(m => m.metadata.name);

      expect(memoryNames).toContain('root-memory');
      expect(memoryNames).not.toContain('root-backup');
    });

    it('should filter out backup files from date folders', async () => {
      // Create date folder
      const dateFolder = '2025-11-14';
      const dateFolderPath = path.join(memoriesDir, dateFolder);
      await fs.mkdir(dateFolderPath, { recursive: true });

      // Create normal memory in date folder
      await fs.writeFile(
        path.join(dateFolderPath, 'date-memory.yaml'),
        'name: date-memory\ndescription: Normal date memory\nentries: []'
      );

      // Create backup file in date folder
      await fs.writeFile(
        path.join(dateFolderPath, 'date-memory.backup-2025-11-14.yaml'),
        'name: date-backup\ndescription: Backup file\nentries: []'
      );

      const memories = await manager.list();
      const memoryNames = memories.map(m => m.metadata.name);

      expect(memoryNames).toContain('date-memory');
      expect(memoryNames).not.toContain('date-backup');
    });

    it('should filter files with "backup" in name case-insensitively', async () => {
      // Create system/ folder
      const systemDir = path.join(memoriesDir, 'system');
      await fs.mkdir(systemDir, { recursive: true });

      // Create normal memory
      await fs.writeFile(
        path.join(systemDir, 'normal-memory.yaml'),
        'name: normal-memory\ndescription: Normal memory\nentries: []'
      );

      // Create files with "backup" in various cases
      const backupVariants = [
        'a-backup-file.yaml',
        'b-BACKUP-file.yaml',
        'c-Backup-file.yaml',
        'myBackupFile.yaml'
      ];

      for (const filename of backupVariants) {
        await fs.writeFile(
          path.join(systemDir, filename),
          `name: ${filename.replace('.yaml', '')}\ndescription: Backup variant\nentries: []`
        );
      }

      const memories = await manager.list();
      const memoryNames = memories.map(m => m.metadata.name);

      // Should only have the normal memory
      expect(memoryNames).toContain('normal-memory');
      expect(memoryNames).toHaveLength(1);
    });

    it('should not load backup files even if marked as auto-load', async () => {
      // Create system/ folder with files
      const systemDir = path.join(memoriesDir, 'system');
      await fs.mkdir(systemDir, { recursive: true });

      // Create normal file
      await fs.writeFile(
        path.join(systemDir, 'normal-file.yaml'),
        'name: normal-file\ndescription: Normal file\nentries: []'
      );

      // Create backup with similar name (should be filtered by list())
      await fs.writeFile(
        path.join(systemDir, 'normal-file.backup-2025-11-14.yaml'),
        'name: normal-file-backup\ndescription: Backup file\nentries: []'
      );

      // list() should filter out the backup
      const allMemories = await manager.list();
      const allNames = allMemories.map(m => m.metadata.name);

      // Verify backup is not in the list
      expect(allNames).toContain('normal-file');
      expect(allNames).not.toContain('normal-file-backup');

      // Since backups are filtered from list(), they won't appear in auto-load either
      // (getAutoLoadMemories calls list() internally)
      expect(allNames.filter(name => name.includes('backup'))).toHaveLength(0);
    });
  });
});
