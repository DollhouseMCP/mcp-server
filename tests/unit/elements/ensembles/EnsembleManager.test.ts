import {TemplateManager} from '../../../../src/elements/templates/TemplateManager.js';
import { SessionActivationRegistry } from '../../../../src/state/SessionActivationState.js';
import type { ElementManagerLookup } from '../../../../src/elements/ElementManagerLookup.js';
/**
 * Unit tests for EnsembleManager implementation
 */

import { ActivationMetricsTracker } from '../../../../src/metrics/ActivationMetricsTracker.js';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { promises as fs, realpathSync } from 'fs';
import * as path from 'path';
import * as os from 'os';

// Mock the security modules before importing anything that uses them
jest.mock('../../../../src/security/fileLockManager.js');
jest.mock('../../../../src/security/securityMonitor.js');
jest.mock('../../../../src/utils/logger.js');

// Import after mocking
import { EnsembleManager, MAX_LEGACY_FIELD_WARNINGS } from '../../../../src/elements/ensembles/EnsembleManager.js';
import { resolveElementTypes } from '../../../../src/utils/elementTypeResolver.js';
import { Ensemble } from '../../../../src/elements/ensembles/Ensemble.js';
import type { EnsembleMetadata } from '../../../../src/elements/ensembles/types.js';
import { ElementType } from '../../../../src/portfolio/types.js';
import { FileLockManager } from '../../../../src/security/fileLockManager.js';
import { FileOperationsService } from '../../../../src/services/FileOperationsService.js';
import { SerializationService } from '../../../../src/services/SerializationService.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { createTestMetadataService } from '../../../helpers/di-mocks.js';
import { ValidationRegistry } from '../../../../src/services/validation/ValidationRegistry.js';
import { TriggerValidationService } from '../../../../src/services/validation/TriggerValidationService.js';
import { ValidationService } from '../../../../src/services/validation/ValidationService.js';
import { ElementEventDispatcher } from '../../../../src/events/ElementEventDispatcher.js';
import { createTestStorageFactory } from '../../../helpers/createTestStorageFactory.js';
import { logger } from '../../../../src/utils/logger.js';

const LEGACY_SKILL_NAME = 'legacy-skill';

function atomicReadFileMock(manager: FileLockManager): jest.MockedFunction<FileLockManager['atomicReadFile']> {
  return manager.atomicReadFile as jest.MockedFunction<FileLockManager['atomicReadFile']>;
}

function atomicWriteFileMock(manager: FileLockManager): jest.MockedFunction<FileLockManager['atomicWriteFile']> {
  return manager.atomicWriteFile as jest.MockedFunction<FileLockManager['atomicWriteFile']>;
}

describe('EnsembleManager', () => {
  let ensembleManager: EnsembleManager;
  let testDir: string;
  let portfolioPath: string;
  let mockPortfolioManager: {
    listElements: jest.MockedFunction<() => Promise<string[]>>;
    getElementDir: jest.MockedFunction<(type: ElementType) => string>;
    getBaseDir: jest.MockedFunction<() => string>;
  };
  let fileLockManager: FileLockManager;

  beforeEach(async () => {
    // Create temporary test directory
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ensemble-test-'));
    portfolioPath = testDir;

    mockPortfolioManager = {
      listElements: jest.fn<() => Promise<string[]>>().mockResolvedValue([]),
      getElementDir: jest.fn<(type: ElementType) => string>((type: ElementType) => path.join(portfolioPath, type)),
      getBaseDir: jest.fn<() => string>(() => portfolioPath)
    };

    fileLockManager = new FileLockManager();
    const fileOperationsService = new FileOperationsService(fileLockManager);
    const serializationService = new SerializationService();
    const metadataService = createTestMetadataService();
    const validationRegistry = new ValidationRegistry(
      new ValidationService(),
      new TriggerValidationService(),
      metadataService
    );
    ensembleManager = new EnsembleManager({
      activationRegistry: new SessionActivationRegistry('unit-session'),
      activationMetricsTracker: new ActivationMetricsTracker(() => 'local-user'),
      portfolioManager: mockPortfolioManager as any,
      fileLockManager,
      fileOperationsService,
      validationRegistry,
      serializationService,
      metadataService,
      eventDispatcher: new ElementEventDispatcher(),
    storageLayerFactory: createTestStorageFactory(fileOperationsService),
    });

    // Set up mocks
    jest.clearAllMocks();

    // Set default mock implementations
    fileLockManager.atomicWriteFile = jest.fn(() => Promise.resolve()) as any;
    fileLockManager.atomicReadFile = jest.fn(() => Promise.resolve('')) as any;
    fileLockManager.withLock = jest.fn((resource: string, operation: () => Promise<any>) => operation()) as any;
    (SecurityMonitor as any).logSecurityEvent = jest.fn();

    // Create ensembles directory
    await fs.mkdir(path.join(portfolioPath, 'ensembles'), { recursive: true });
  });

  afterEach(async () => {
    // Clean up test directory
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it('shares manager-local state between receipts and live keys', () => {
    Object.assign(ensembleManager, {activationRegistry: undefined});
    const first = ensembleManager['resolveSessionState']();
    expect(ensembleManager['resolveSessionState']()).toBe(first);
    expect(ensembleManager['getActivationSet']()).toBe(first.ensembles);
  });

  describe('Create', () => {
    it('omits an optional null condition when creating an ensemble', async () => {
      const created = await ensembleManager.create({
        name: 'Optional condition', description: 'Optional member condition',
        elements: [{ element_name: 'member', element_type: 'skill', condition: null }]
      } as unknown as Partial<EnsembleMetadata>);
      expect(created.getElements()[0].condition).toBeUndefined();
    });

    it.each([
      { activation: 'always', condition: '' },
      { activation: 'on-demand', condition: '   ' },
      { activation: 'always', condition: 0 },
      { activation: 'always', condition: 'code review' },
      { activation: 'always', condition: 'true ||' },
      { activation: 'conditional', condition: null }
    ])('rejects $activation condition $condition on create and edit', async fields => {
      const metadata = { name: 'Condition test', description: 'Authored condition check' };
      const elements = [{ element_name: 'member', element_type: 'skill', ...fields }];
      const existing = await ensembleManager.create(metadata);
      const create = await ensembleManager.validateCreateRequest({ ...metadata, elements });
      const edit = await ensembleManager.validateEditRequest(existing, { elements });
      for (const result of [create, edit]) {
        expect(result.isValid).toBe(false);
        expect(result.errors.join(' ')).toMatch(/condition/i);
      }
    });

    it.each([
      ['always', 'security review requested'],
      ['on-demand', 'role = primary'],
      ['conditional', '   ']
    ])('refuses invalid authored conditions for %s members', async (activation, condition) => {
      const result = await ensembleManager.validateCreateRequest({
        name: 'Condition test', description: 'Authored condition check',
        elements: [{ element_name: 'member', element_type: 'skill', activation, condition }]
      });
      expect(result.isValid).toBe(false);
      expect(result.errors.join(' ')).toMatch(/invalid condition|no condition specified/i);
    });

    it('honors an extended condition length during create and rejects a shorter limit', async () => {
      const condition = `"${'x'.repeat(200)}" != ""`;
      const metadata: Partial<EnsembleMetadata> = {
        name: 'Long condition', description: 'Custom condition length',
        elements: [{ element_name: 'member', element_type: 'skill', activation: 'conditional',
          condition, priority: 50, role: 'support' }]
      };
      await expect(ensembleManager.create(metadata)).rejects.toThrow(/invalid condition/i);
      const created = await ensembleManager.create({
        ...metadata, resourceLimits: { maxConditionLength: condition.length }
      });
      expect(created.getElements()[0].condition).toBe(condition);
      const edit = await ensembleManager.validateEditRequest(created, { elements: metadata.elements });
      expect(edit.isValid).toBe(true);
      const shorter = await ensembleManager.validateEditRequest(created, { resource_limits: { max_condition_length: 100 } });
      expect(shorter.errors.join(' ')).toMatch(/invalid condition/i);
    });

    it('should create a new ensemble', async () => {
      const metadata: Partial<EnsembleMetadata> = {
        name: 'Test Ensemble',
        description: 'A test ensemble',
        activationStrategy: 'sequential',
        conflictResolution: 'last-write',
        elements: [
          {
            element_name: 'skill1',
            element_type: 'skills',
            role: 'primary',
            priority: 80,
            activation: 'always'
          }
        ]
      };

      const ensemble = await ensembleManager.create(metadata);

      expect(ensemble).toBeInstanceOf(Ensemble);
      expect(ensemble.metadata.name).toBe('Test Ensemble');
      expect(ensemble.metadata.activationStrategy).toBe('sequential');
      expect(ensemble.metadata.elements).toHaveLength(1);

      // CRITICAL: Verify file was saved to disk
      expect(fileLockManager.atomicWriteFile).toHaveBeenCalled();
      const writeCall = atomicWriteFileMock(fileLockManager).mock.calls[0];
      const [actualPath, content] = writeCall as [string, string];

      // Verify the filename
      expect(actualPath).toMatch(/test-ensemble\.md$/);

      // Verify content
      expect(content).toContain('name: Test Ensemble');
    });

    it('should throw error when name is missing', async () => {
      await expect(ensembleManager.create({})).rejects.toThrow(/name/i);
    });

    it('should apply default values', async () => {
      const ensemble = await ensembleManager.create({ name: 'Minimal', description: 'A minimal test ensemble' });

      expect(ensemble.metadata.activationStrategy).toBe('sequential');
      expect(ensemble.metadata.conflictResolution).toBe('last-write');
      expect(ensemble.metadata.contextSharing).toBe('selective');
    });

    it('should migrate legacy name/type fields to element_name/element_type', async () => {
      // Test backwards compatibility: using legacy 'name' and 'type' fields
      const metadata: any = {
        name: 'Legacy Test Ensemble',
        description: 'Testing legacy field migration',
        elements: [
          {
            name: LEGACY_SKILL_NAME,  // Legacy field
            type: 'skill',         // Legacy field
            role: 'primary',
            priority: 80,
            activation: 'always'
          }
        ]
      };

      const ensemble = await ensembleManager.create(metadata);

      expect(ensemble).toBeInstanceOf(Ensemble);
      expect(ensemble.metadata.elements).toHaveLength(1);
      // Verify migration happened - element should have element_name/element_type
      expect(ensemble.metadata.elements[0].element_name).toBe(LEGACY_SKILL_NAME);
      expect(ensemble.metadata.elements[0].element_type).toBe('skill');
    });

    it('warns once for repeated legacy fields in each namespace', async () => {
      let namespace = 'alice';
      const namespaceSpy = jest.spyOn(ensembleManager as any, 'getCacheNamespace').mockImplementation(() => namespace);
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const legacyMetadata = {
        name: 'Legacy Parse Ensemble',
        elements: [
          {
            name: LEGACY_SKILL_NAME,
            type: 'skill',
            role: 'primary',
            priority: 80,
            activation: 'always'
          }
        ]
      };

      await (ensembleManager as any).parseMetadata(legacyMetadata);
      await (ensembleManager as any).parseMetadata(legacyMetadata);

      // Alice emits one warning for each of the two legacy fields, then suppresses repeats.
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenNthCalledWith(
        1,
        "Ensemble 'Legacy Parse Ensemble' element at index 0 uses deprecated 'name' field. Use 'element_name' instead."
      );
      expect(warnSpy).toHaveBeenNthCalledWith(
        2,
        "Ensemble 'Legacy Parse Ensemble' element at index 0 uses deprecated 'type' field. Use 'element_type' instead."
      );
      namespace = 'bob';
      await (ensembleManager as any).parseMetadata(legacyMetadata);
      await (ensembleManager as any).parseMetadata(legacyMetadata);
      // Bob adds two warnings; Alice returning below adds none.
      expect(warnSpy).toHaveBeenCalledTimes(4);
      namespace = 'alice';
      await (ensembleManager as any).parseMetadata(legacyMetadata);
      expect(warnSpy).toHaveBeenCalledTimes(4);
      namespaceSpy.mockRestore();
      warnSpy.mockRestore();
    });

    it('resets legacy warning suppression for every namespace on clearCache', async () => {
      let namespace = 'alice';
      const scope = jest.spyOn(ensembleManager as any, 'getCacheNamespace').mockImplementation(() => namespace);
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const metadata = { name: 'Legacy Reset Ensemble', elements: [{ name: LEGACY_SKILL_NAME, type: 'skill' }] };
      try {
        await ensembleManager['parseMetadata'](metadata);
        namespace = 'bob';
        await ensembleManager['parseMetadata'](metadata);
        // Both callers have emitted two warnings before the reset.
        expect(warn).toHaveBeenCalledTimes(4);
        ensembleManager.clearCache();
        namespace = 'alice';
        await ensembleManager['parseMetadata'](metadata);
        // Alice adds two fresh warnings after reset.
        expect(warn).toHaveBeenCalledTimes(6);
        namespace = 'bob';
        await ensembleManager['parseMetadata'](metadata);
        // Bob also adds two fresh warnings after reset.
        expect(warn).toHaveBeenCalledTimes(8);
      } finally {
        scope.mockRestore();
        warn.mockRestore();
      }
    });

    it('bounds legacy warning history and warns again after eviction', () => {
      let namespace = 'first';
      const scope = jest.spyOn(ensembleManager as any, 'getCacheNamespace').mockImplementation(() => namespace);
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        ensembleManager['warnOnceForLegacyElementField']('Legacy', 0, 'name');
        for (let index = 0; index < MAX_LEGACY_FIELD_WARNINGS; index++) {
          namespace = `user-${index}`;
          ensembleManager['warnOnceForLegacyElementField']('Legacy', 0, 'name');
        }
        expect(ensembleManager['legacyElementFieldWarnings'].size).toBe(MAX_LEGACY_FIELD_WARNINGS);
        namespace = 'first';
        ensembleManager['warnOnceForLegacyElementField']('Legacy', 0, 'name');
        expect(warn).toHaveBeenCalledTimes(MAX_LEGACY_FIELD_WARNINGS + 2);
      } finally {
        scope.mockRestore();
        warn.mockRestore();
      }
    });

    it('should not re-warn for the same legacy fields across create and parse paths', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const metadata: any = {
        name: 'Legacy Shared Warning Ensemble',
        description: 'Testing bounded legacy warnings',
        elements: [
          {
            name: LEGACY_SKILL_NAME,
            type: 'skill',
            role: 'primary',
            priority: 80,
            activation: 'always'
          }
        ]
      };

      await ensembleManager.create(metadata);
      await (ensembleManager as any).parseMetadata(metadata);

      expect(warnSpy).toHaveBeenCalledTimes(2);
      warnSpy.mockRestore();
    });

    it('should allow warning history to be cleared for long-running managers', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const metadata: any = {
        name: 'Legacy Resettable Warning Ensemble',
        elements: [
          {
            name: LEGACY_SKILL_NAME,
            type: 'skill',
            role: 'primary',
            priority: 80,
            activation: 'always'
          }
        ]
      };

      await (ensembleManager as any).parseMetadata(metadata);
      ensembleManager.clearLegacyElementWarningHistory();
      await (ensembleManager as any).parseMetadata(metadata);

      expect(warnSpy).toHaveBeenCalledTimes(4);
      warnSpy.mockRestore();
    });

    it('should reject duplicate metadata name even with different filename (Issue #613)', async () => {
      // A stored ensemble named "My Ensemble" under another filename; the selector certifies its metadata name.
      jest.spyOn((ensembleManager as any).storageLayer, 'readIndexedPath').mockResolvedValue({ path: 'first-ensemble.md',
        indexComplete: true, authoritative: true, unindexed: [], failures: new Map(),
        candidates: [{ reference: 'first-ensemble.md', name: 'My Ensemble' }] });

      // Try to create another ensemble with the same metadata name
      await expect(
        ensembleManager.create({ name: 'My Ensemble', description: 'Duplicate ensemble' })
      ).rejects.toThrow(/already exists/);

      // Should NOT have attempted file write
      expect(fileLockManager.atomicWriteFile).not.toHaveBeenCalled();
    });
  });

  describe('Import/Export', () => {
    it('should import ensemble from YAML', async () => {
      const yamlContent = `---
name: Imported Ensemble
description: Imported from YAML
instructions: Coordinate the imported elements.
activationStrategy: all
conflictResolution: priority
elements:
  - name: element1
    type: skill
    role: primary
    priority: 90
    activation: always
  - name: element2
    type: persona
    role: support
    priority: 50
    activation: on-demand
---

# Documentation
This is ensemble documentation.
`;

      const ensemble = await ensembleManager.importElement(yamlContent, 'yaml');

      expect(ensemble.metadata.name).toBe('Imported Ensemble');
      expect(ensemble.metadata.activationStrategy).toBe('all');
      expect(ensemble.metadata.elements).toHaveLength(2);
      expect(ensemble.metadata.elements[0].element_name).toBe('element1');
      expect(ensemble.instructions).toBe('Coordinate the imported elements.');
      expect(ensemble.metadata.instructions).toBeUndefined();
      expect(ensemble.content).toContain('This is ensemble documentation.');

      const exported = await ensembleManager.exportElement(ensemble, 'yaml');
      expect(exported).toContain('instructions: Coordinate the imported elements.');
      expect(exported).toContain('This is ensemble documentation.');
    });

    it('should import ensemble from JSON', async () => {
      const jsonContent = JSON.stringify({
        name: 'JSON Ensemble',
        description: 'Imported from JSON',
        activationStrategy: 'priority',
        conflictResolution: 'merge',
        elements: [
          {
            name: 'json-element',
            element_type: 'template',
            role: 'support',
            priority: 60,
            activation: 'conditional',
            condition: 'test == true'
          }
        ]
      });

      const ensemble = await ensembleManager.importElement(jsonContent, 'json');

      expect(ensemble.metadata.name).toBe('JSON Ensemble');
      expect(ensemble.metadata.activationStrategy).toBe('priority');
      expect(ensemble.metadata.elements[0].condition).toBe('test == true');
    });

    it('preserves comparisons, quotes and false literals through metadata import', async () => {
      const conditions = ["priority < 80 && role === 'support'", false];
      const data = JSON.stringify({
        name: 'Condition Import',
        activationStrategy: 'conditional',
        elements: conditions.map((condition, i) => ({
          element_name: `member-${i}`, element_type: 'skill', activation: 'conditional', condition
        }))
      });
      const imported = await ensembleManager.importElement(data, 'json');
      expect(imported.getElements().map(member => member.condition)).toEqual([conditions[0], 'false']);
      const result = await imported.runActivation(async () => {});
      expect(result.activatedElements).toEqual(['member-0']);
    });

    it.each([undefined, 'always', 'on-demand'])('omits an imported null condition with activation %s', async activation => {
      const data = JSON.stringify({
        name: 'Optional condition',
        elements: [{ element_name: 'member', element_type: 'skill', activation, condition: null }]
      });
      const imported = await ensembleManager.importElement(data, 'json');
      expect(imported.getElements()[0].condition).toBeUndefined();
      expect(await ensembleManager.exportElement(imported)).not.toContain('condition:');
    });

    it.each(['', '   ', 0, 'true ||'])('rejects invalid optional imported condition %j', async condition => {
      const data = JSON.stringify({
        name: 'Invalid optional condition',
        elements: [{ element_name: 'member', element_type: 'skill', condition }]
      });
      await expect(ensembleManager.importElement(data, 'json')).rejects.toThrow(/invalid condition/i);
    });

    it.each(['fn()', 'array[0]', 'true ||', '', '   ', null, 1, 'code review', 'context.class == 1'])('rejects invalid imported condition %j', async condition => {
      const data = JSON.stringify({
        name: 'Invalid Condition',
        elements: [{ element_name: 'member', element_type: 'skill', activation: 'conditional', condition }]
      });
      await expect(ensembleManager.importElement(data, 'json')).rejects.toThrow(/invalid condition/i);
    });

    it('checks supplied conditions even on members without conditional activation', async () => {
      const data = JSON.stringify({
        name: 'Invalid Condition',
        elements: [{ element_name: 'member', element_type: 'skill', activation: 'always', condition: 'code review' }]
      });
      await expect(ensembleManager.importElement(data, 'json')).rejects.toThrow(/invalid condition/i);
    });

    it('honors the same length limit during import and activation', async () => {
      const data = (maxConditionLength: number) => JSON.stringify({
        name: 'Condition length', resourceLimits: { maxConditionLength }, activationStrategy: 'conditional',
        elements: [{ element_name: 'member', element_type: 'skill', activation: 'conditional',
          condition: 'true'.padEnd(210) }]
      });
      await expect(ensembleManager.importElement(data(200), 'json')).rejects.toThrow(/invalid condition/i);
      const ensemble = await ensembleManager.importElement(data(210), 'json');
      const result = await ensemble.runActivation(async () => {});
      expect(result.activatedElements).toEqual(['member']);
    });

    it('should export ensemble to YAML', async () => {
      const ensemble = await ensembleManager.create({
        name: 'Export Test',
        description: 'A test ensemble for export',
        activationStrategy: 'sequential',
        elements: [
          {
            element_name: 'export-element',
            element_type: 'skills',
            role: 'primary',
            priority: 75,
            activation: 'always'
          }
        ]
      });

      const yaml = await ensembleManager.exportElement(ensemble, 'yaml');

      expect(yaml).toContain('name: Export Test');
      expect(yaml).toContain('activationStrategy: sequential');
      expect(yaml).toContain('export-element');
    });

    it('should export ensemble to JSON', async () => {
      const ensemble = await ensembleManager.create({
        name: 'JSON Export',
        description: 'A test ensemble for JSON export',
        elements: []
      });

      const json = await ensembleManager.exportElement(ensemble, 'json');
      const parsed = JSON.parse(json);

      expect(parsed.metadata.name).toBe('JSON Export');
      expect(parsed.type).toBe(ElementType.ENSEMBLE);
    });
  });

  describe('Save and Load', () => {
    it('should save ensemble to file', async () => {
      const ensemble = await ensembleManager.create({
        name: 'Save Test',
        description: 'A test ensemble for save operations',
        activationStrategy: 'all',
        elements: []
      });

      const filePath = 'save-test.md';
      const fullPath = path.join(portfolioPath, 'ensembles', filePath);

      // Mock successful save
      atomicWriteFileMock(fileLockManager).mockImplementationOnce(() => Promise.resolve());

      await ensembleManager.save(ensemble, filePath);

      const calls = atomicWriteFileMock(fileLockManager).mock.calls;
      expect(calls.length).toBeGreaterThan(0);

      const [actualPath, content, options] = calls.at(-1) as [string, string, { encoding: string }];

      // Normalize paths for cross-platform comparison (handles /var → /private/var on macOS)
      // Since the file hasn't been written yet (mocked), normalize parent directories
      const actualDir = path.dirname(actualPath);
      const expectedDir = path.dirname(fullPath);
      const actualFilename = path.basename(actualPath);
      const expectedFilename = path.basename(fullPath);

      expect(realpathSync(actualDir)).toBe(realpathSync(expectedDir));
      expect(actualFilename).toBe(expectedFilename);

      // Verify content and options
      expect(content).toContain('name: Save Test');
      expect(options).toEqual({ encoding: 'utf-8' });
    });

    it('retains legacy text for repair and audits invalid conditions without logging them', async () => {
      const conditions = ['  code review  ', 'a_flag AND b_flag', 'role = primary', '3d_requested',
        'context.class == 1', 'true'.padEnd(201)];
      const elements = [...conditions, 1].map((condition, index) => ({
        element_name: `member-${index}`, element_type: 'skill', activation: 'conditional', condition
      }));
      const content = `---
name: Legacy conditions
description: Test condition handling
activationStrategy: conditional
elements: ${JSON.stringify(elements)}
---
`;
      const file = 'legacy-conditions.md';
      await fs.writeFile(path.join(portfolioPath, 'ensembles', file), content);
      atomicReadFileMock(fileLockManager).mockResolvedValue(content);
      const loaded = await ensembleManager.load(file);
      expect(loaded.getElements().map(member => member.condition)).toEqual([...conditions, '1']);
      const events = jest.mocked(SecurityMonitor.logSecurityEvent).mock.calls
        .filter(([event]) => event.type === 'ENSEMBLE_SUSPICIOUS_CONDITION');
      expect(events).toHaveLength(conditions.length);
      for (const condition of conditions) expect(JSON.stringify(events)).not.toContain(condition.trim());
      const result = await loaded.runActivation(async () => {});
      expect(result.activatedElements).toEqual([]);
    });

    it('falls back to the default for an invalid stored limit but refuses it during import', async () => {
      const content = `---
name: Invalid length
description: Stored override
resource_limits:
  max_condition_length: bad-limit
activationStrategy: conditional
elements:
  - element_name: member
    element_type: skill
    activation: conditional
    priority: 50
    condition: priority > 40
---
`;
      const file = 'invalid-length.md';
      await fs.writeFile(path.join(portfolioPath, 'ensembles', file), content);
      atomicReadFileMock(fileLockManager).mockResolvedValue(content);
      const loaded = await ensembleManager.load(file);
      expect(loaded.metadata.resourceLimits?.maxConditionLength).toBeUndefined();
      expect(loaded.getEffectiveLimits().MAX_CONDITION_LENGTH).toBe(200);
      expect(SecurityMonitor.logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({
        type: 'ENSEMBLE_SUSPICIOUS_CONDITION'
      }));
      expect(JSON.stringify(jest.mocked(SecurityMonitor.logSecurityEvent).mock.calls)).not.toContain('bad-limit');
      expect((await loaded.runActivation(async () => {})).activatedElements).toEqual(['member']);
      await expect(ensembleManager.importElement(content)).rejects.toThrow(/invalid condition length/i);
    });

    it('should load ensemble from file', async () => {
      const fileContent = `---
name: Load Test
description: Test loading
activationStrategy: priority
conflictResolution: first-write
contextSharing: full
elements:
  - name: loaded-element
    type: skill
    role: primary
    priority: 85
    activation: always
---

# Ensemble Instructions
Test instructions.
`;

      const filePath = 'load-test.md';
      const fullPath = path.join(portfolioPath, 'ensembles', filePath);

      // Create the file
      await fs.writeFile(fullPath, fileContent, 'utf-8');

      // Mock file read
      atomicReadFileMock(fileLockManager).mockResolvedValue(fileContent);

      const ensemble = await ensembleManager.load(filePath);

      expect(ensemble.metadata.name).toBe('Load Test');
      expect(ensemble.metadata.activationStrategy).toBe('priority');
      expect(ensemble.metadata.elements).toHaveLength(1);
      expect(ensemble.metadata.elements[0].element_name).toBe('loaded-element');
    });

    it('should warn once when the same legacy ensemble file is loaded repeatedly', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const fileContent = `---
name: Repeated Legacy Load
type: ensemble
version: 1.0.0
author: tester
description: Test repeated legacy warning suppression
elements:
  - name: loaded-element
    type: skill
    role: primary
    priority: 85
    activation: always
---
`;

      const filePath = 'repeated-legacy-load.md';
      const fullPath = path.join(portfolioPath, 'ensembles', filePath);
      await fs.writeFile(fullPath, fileContent, 'utf-8');
      mockPortfolioManager.listElements.mockResolvedValue([filePath]);
      atomicReadFileMock(fileLockManager).mockImplementation((targetPath: string) =>
        fs.readFile(targetPath, 'utf-8'));

      await ensembleManager.load(filePath);
      await ensembleManager.load(filePath);

      expect(warnSpy).toHaveBeenCalledTimes(2);
      warnSpy.mockRestore();
    });

    it('should repair legacy element fields by resaving canonical ensemble metadata', async () => {
      const fileContent = `---
name: Repair Legacy Ensemble
type: ensemble
version: 1.0.0
author: tester
description: Repair old nested field names
elements:
  - name: repair-skill
    type: skill
    role: primary
    priority: 90
    activation: always
---
`;

      const filePath = 'repair-legacy-ensemble.md';
      const fullPath = path.join(portfolioPath, 'ensembles', filePath);
      await fs.writeFile(fullPath, fileContent, 'utf-8');
      atomicReadFileMock(fileLockManager).mockImplementation((targetPath: string) =>
        fs.readFile(targetPath, 'utf-8'));

      const result = await ensembleManager.repairLegacyElementFields();
      // The repair iterates the layer's collection; the manager lists no directory of its own.
      expect(mockPortfolioManager.listElements).not.toHaveBeenCalled();

      expect(result).toEqual({
        scanned: 1,
        repaired: 1,
        errors: 0,
        repairedEnsembles: [
          {
            name: 'Repair Legacy Ensemble',
            path: filePath,
          }
        ]
      });

      const writes = atomicWriteFileMock(fileLockManager).mock.calls;
      expect(writes.length).toBeGreaterThan(0);
      const [, content] = writes.at(-1) as [string, string];
      const contentLines = content.split('\n').map((line) => line.trim());
      expect(content).toContain('element_name: repair-skill');
      expect(content).toContain('element_type: skill');
      expect(contentLines).not.toContain('- name: repair-skill');
      expect(contentLines).not.toContain('type: skill');
    });
  });

  describe('Naming Convention Support', () => {
    it('should support snake_case in YAML', async () => {
      const yamlContent = `---
name: Snake Case Test
activation_strategy: sequential
conflict_resolution: last-write
context_sharing: selective
resource_limits:
  max_active_elements: 20
  max_execution_time_ms: 15000
allow_nested: true
max_nesting_depth: 3
elements:
  - name: test-element
    type: skill
    role: primary
    priority: 80
    activation: always
---
`;

      const ensemble = await ensembleManager.importElement(yamlContent, 'yaml');

      expect(ensemble.metadata.activationStrategy).toBe('sequential');
      expect(ensemble.metadata.conflictResolution).toBe('last-write');
      expect(ensemble.metadata.contextSharing).toBe('selective');
      expect(ensemble.metadata.resourceLimits?.maxActiveElements).toBe(20);
      expect(ensemble.metadata.allowNested).toBe(true);
      expect(ensemble.metadata.maxNestingDepth).toBe(3);
    });

    it('should support camelCase in YAML', async () => {
      const yamlContent = `---
name: Camel Case Test
activationStrategy: all
conflictResolution: priority
contextSharing: full
resourceLimits:
  maxActiveElements: 30
  maxExecutionTimeMs: 20000
allowNested: false
maxNestingDepth: 2
elements: []
---
`;

      const ensemble = await ensembleManager.importElement(yamlContent, 'yaml');

      expect(ensemble.metadata.activationStrategy).toBe('all');
      expect(ensemble.metadata.conflictResolution).toBe('priority');
      expect(ensemble.metadata.contextSharing).toBe('full');
      expect(ensemble.metadata.resourceLimits?.maxActiveElements).toBe(30);
      expect(ensemble.metadata.allowNested).toBe(false);
      expect(ensemble.metadata.maxNestingDepth).toBe(2);
    });
  });

  describe('Validation', () => {
    it('should validate ensemble before saving', async () => {
      const invalidEnsemble = await ensembleManager.create({ name: 'Test', description: 'A test ensemble' });
      // Corrupt the ensemble
      (invalidEnsemble as any).metadata.name = '';

      const filePath = 'invalid.md';

      await expect(ensembleManager.save(invalidEnsemble, filePath)).rejects.toThrow();
    });

    it('should reject invalid activation strategy', async () => {
      const yamlContent = `---
name: Invalid Strategy
activationStrategy: invalid_strategy
elements: []
---
`;

      await expect(ensembleManager.importElement(yamlContent, 'yaml')).rejects.toThrow(/activation strategy/i);
    });

    it('should reject invalid conflict resolution', async () => {
      const yamlContent = `---
name: Invalid Conflict
conflictResolution: invalid_resolution
elements: []
---
`;

      await expect(ensembleManager.importElement(yamlContent, 'yaml')).rejects.toThrow(/conflict resolution/i);
    });

    it('should reject invalid element role', async () => {
      const yamlContent = `---
name: Invalid Role
elements:
  - name: bad-element
    type: skill
    role: invalid_role
    priority: 50
    activation: always
---
`;

      await expect(ensembleManager.importElement(yamlContent, 'yaml')).rejects.toThrow(/element role/i);
    });

    it('should reject too many elements', async () => {
      const tooManyElements = Array.from({ length: 51 }, (_, i) => ({
        name: `element-${i}`,
        element_type: 'skill',
        role: 'support',
        priority: 50,
        activation: 'always'
      }));

      const yamlContent = `---
name: Too Many Elements
elements:
${tooManyElements.map(e => `  - name: ${e.name}
    type: ${e.element_type}
    role: ${e.role}
    priority: ${e.priority}
    activation: ${e.activation}`).join('\n')}
---
`;

      await expect(ensembleManager.importElement(yamlContent, 'yaml')).rejects.toThrow(/more than 50 elements/i);
    });
  });

  describe('Security', () => {
    it('should sanitize inputs during import', async () => {
      const maliciousYaml = `---
name: Safe Name Test
description: Test description without HTML
elements:
  - name: safe-element-name
    type: skill
    role: primary
    priority: 80
    activation: always
---
`;

      const ensemble = await ensembleManager.importElement(maliciousYaml, 'yaml');

      // Verify the ensemble was created successfully with sanitized inputs
      expect(ensemble.metadata.name).toBe('Safe Name Test');
      expect(ensemble.metadata.description).toBe('Test description without HTML');
      expect(ensemble.metadata.elements[0].element_name).toBe('safe-element-name');
    });

    it('should log security events', async () => {
      await ensembleManager.create({ name: 'Security Test', description: 'A test ensemble for security event logging' });

      expect(SecurityMonitor.logSecurityEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: expect.any(String),
          source: expect.stringContaining('EnsembleManager')
        })
      );
    });

    it('should validate path for security', () => {
      expect(ensembleManager.validatePath('../../../etc/passwd')).toBe(false);
      expect(ensembleManager.validatePath('/absolute/path.md')).toBe(false);
      expect(ensembleManager.validatePath('valid-ensemble.md')).toBe(true);
    });
  });

  describe('File Extension', () => {
    it('should return correct file extension', () => {
      expect(ensembleManager.getFileExtension()).toBe('.md');
    });
  });

  describe('Element Type', () => {
    it('should return correct element type', () => {
      expect(ensembleManager.getElementType()).toBe(ElementType.ENSEMBLE);
    });
  });

  describe('resolveElementTypes (#466)', () => {
    it('should pass through elements that already have element_type', async () => {
      const elements = [
        { element_name: 'my-skill', element_type: 'skill', role: 'primary', priority: 80, activation: 'always' }
      ];

      const result = await resolveElementTypes(elements, {});
      expect(result.resolved).toHaveLength(1);
      expect(result.resolved[0].element_type).toBe('skill');
      expect(result.ambiguous).toHaveLength(0);
      expect(result.notFound).toHaveLength(0);
    });

    it('should pass through elements with legacy type field', async () => {
      const elements = [
        { element_name: 'my-skill', type: 'template', role: 'primary', priority: 80, activation: 'always' }
      ];

      const result = await resolveElementTypes(elements, {});
      expect(result.resolved).toHaveLength(1);
      expect(result.resolved[0].type).toBe('template');
    });

    it('should resolve element_type when found in exactly one manager', async () => {
      const mockManagers = {
        skillManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockResolvedValue({ metadata: { name: 'found-skill' } }) },
        templateManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockReturnValue(Promise.resolve()) },
      };

      const elements = [
        { element_name: 'found-skill', role: 'primary', priority: 80, activation: 'always' }
      ];

      const result = await resolveElementTypes(elements, mockManagers);
      expect(result.resolved).toHaveLength(1);
      expect(result.resolved[0].element_type).toBe('skill');
      expect(result.resolved[0].element_name).toBe('found-skill');
    });

    it('should report ambiguous elements found in multiple types', async () => {
      const mockManagers = {
        skillManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockResolvedValue({ metadata: { name: 'ambiguous' } }) },
        templateManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockResolvedValue({ metadata: { name: 'ambiguous' } }) },
      };

      const elements = [
        { element_name: 'ambiguous', role: 'primary', priority: 80, activation: 'always' }
      ];

      const result = await resolveElementTypes(elements, mockManagers);
      expect(result.resolved).toHaveLength(0);
      expect(result.ambiguous).toHaveLength(1);
      expect(result.ambiguous[0].element_name).toBe('ambiguous');
      expect(result.ambiguous[0].found_in).toEqual(['skill', 'template']);
    });

    it('preserves the invalid reference if the canonical name selects a different element', async () => {
      const displayNamed = { id: 'display', metadata: { name: 'Review Code', description: '' } };
      const canonicalNamed = { id: 'canonical', metadata: { name: 'review-code', description: '' } };
      const skillManager = {
        findByName: async (name: string) => name === 'Review Code' ? displayNamed : canonicalNamed,
      };
      const member = { element_name: 'Review Code', element_type: 'skill' };
      const result = await resolveElementTypes([member], { skillManager });

      expect(result.resolved).toEqual([member]);
    });

    it('should report elements not found in any manager', async () => {
      const mockManagers = {
        skillManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockReturnValue(Promise.resolve()) },
        templateManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockReturnValue(Promise.resolve()) },
      };

      const elements = [
        { element_name: 'ghost-element', role: 'primary', priority: 80, activation: 'always' }
      ];

      const result = await resolveElementTypes(elements, mockManagers);
      expect(result.resolved).toHaveLength(0);
      expect(result.notFound).toEqual(['ghost-element']);
    });

    it('should resolve persona via findPersonaAsync method', async () => {
      const mockManagers = {
        skillManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockReturnValue(Promise.resolve()) },
        personaManager: { findPersonaAsync: jest.fn<(name: string) => Promise<any>>().mockResolvedValue({ metadata: { name: 'my-persona' } }) },
      };

      const elements = [
        { element_name: 'my-persona', role: 'primary', priority: 80, activation: 'always' }
      ];

      const result = await resolveElementTypes(elements, mockManagers);
      expect(result.resolved).toHaveLength(1);
      expect(result.resolved[0].element_type).toBe('persona');
    });

    it('should handle mixed elements: some with type, some needing resolution', async () => {
      const mockManagers = {
        skillManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockReturnValue(Promise.resolve()) },
        templateManager: {
          findByName: jest.fn<(name: string) => Promise<any>>().mockImplementation((name: string) =>
            Promise.resolve(name === 'found-template' ? { metadata: { name: 'found-template' } } : undefined)),
        },
      };

      const elements = [
        { element_name: 'explicit-skill', element_type: 'skill', role: 'primary', priority: 80, activation: 'always' },
        { element_name: 'found-template', role: 'support', priority: 50, activation: 'always' },
        { element_name: 'not-found', role: 'support', priority: 30, activation: 'always' },
      ];

      const result = await resolveElementTypes(elements, mockManagers);
      expect(result.resolved).toHaveLength(2);
      expect(result.resolved[0].element_name).toBe('explicit-skill');
      expect(result.resolved[0].element_type).toBe('skill');
      expect(result.resolved[1].element_name).toBe('found-template');
      expect(result.resolved[1].element_type).toBe('template');
      expect(result.notFound).toEqual(['not-found']);
    });

    it('should handle manager errors gracefully', async () => {
      const mockManagers = {
        skillManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockRejectedValue(new Error('manager error')) },
        templateManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockResolvedValue({ metadata: { name: 'found' } }) },
      };

      const elements = [
        { element_name: 'found', role: 'primary', priority: 80, activation: 'always' }
      ];

      await expect(resolveElementTypes(elements, mockManagers)).rejects.toMatchObject({ cause: expect.objectContaining({ message: 'manager error' }) });
    });

    it('should validate resolved types against canonical element type map', async () => {
      const mockManagers = {
        skillManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockResolvedValue({ metadata: { name: 'valid-skill' } }) },
        templateManager: { findByName: jest.fn<(name: string) => Promise<any>>().mockReturnValue(Promise.resolve()) },
      };

      const elements = [
        { element_name: 'valid-skill', role: 'primary', priority: 80, activation: 'always' }
      ];

      const result = await resolveElementTypes(elements, mockManagers);
      expect(result.resolved).toHaveLength(1);
      expect(result.resolved[0].element_type).toBe('skill');
    });
  });

  describe('Create with pre-resolved elements (#466)', () => {
    it('should accept elements with pre-resolved element_type', async () => {
      const metadata: any = {
        name: 'Pre-Resolved Ensemble',
        description: 'Tests that create accepts pre-resolved elements',
        elements: [
          {
            element_name: 'resolved-skill',
            element_type: 'skill',
            role: 'primary',
            priority: 80,
            activation: 'always'
          }
        ]
      };

      const ensemble = await ensembleManager.create(metadata);
      expect(ensemble.metadata.elements[0].element_type).toBe('skill');
    });

    it('should throw when element has no element_type', async () => {
      const metadata: any = {
        name: 'No Type',
        description: 'Should throw because no type provided',
        elements: [
          {
            element_name: 'typeless-element',
            role: 'primary',
            priority: 80,
            activation: 'always'
          }
        ]
      };

      await expect(ensembleManager.create(metadata)).rejects.toThrow(/missing required.*element_type/);
    });
  });

  describe('List', () => {
    beforeEach(() => {
      jest.spyOn(ensembleManager['storageLayer'], 'readCollection').mockImplementation(async () => ({
        entries: (await mockPortfolioManager.listElements()).map(filePath => ({ filePath })),
        unindexed: new Map(), authoritative: true, complete: true, includesPublic: false,
        diff: { added: [], modified: [], removed: [], unchanged: [] },
      } as any));
    });
    it('should list all ensembles', async () => {
      const testFiles = ['ensemble1.md', 'ensemble2.md'];
      mockPortfolioManager.listElements.mockResolvedValue(testFiles);

      // Mock file reads
      const fileContent1 = `---
name: Ensemble 1
elements: []
---
`;
      const fileContent2 = `---
name: Ensemble 2
elements: []
---
`;

      // Use mockImplementation to return based on filename for deterministic ordering
      // BaseElementManager.list() uses Promise.all() which executes in parallel,
      // so mockResolvedValueOnce may return in unpredictable order
      atomicReadFileMock(fileLockManager).mockImplementation((filePath: string) => {
        if (filePath.includes('ensemble1')) return Promise.resolve(fileContent1);
        if (filePath.includes('ensemble2')) return Promise.resolve(fileContent2);
        return Promise.reject(new Error('Unknown file'));
      });

      const ensembles = await ensembleManager.list();

      expect(ensembles).toHaveLength(2);
      expect(ensembles[0].metadata.name).toBe('Ensemble 1');
      expect(ensembles[1].metadata.name).toBe('Ensemble 2');
    });

    it('should return empty array when directory does not exist', async () => {
      mockPortfolioManager.listElements.mockResolvedValue([]);

      const ensembles = await ensembleManager.list();

      expect(ensembles).toEqual([]);
    });
  });

  describe('Delete', () => {
    it('should delete ensemble file', async () => {
      const filePath = 'delete-test.md';
      const fullPath = path.join(portfolioPath, 'ensembles', filePath);

      // Create dummy file
      await fs.writeFile(fullPath, '# Test', 'utf-8');

      await ensembleManager.delete(filePath);

      const exists = await fs.access(fullPath).then(() => true).catch(() => false);
      expect(exists).toBe(false);
    });

    it('should log deletion', async () => {
      const filePath = 'log-test.md';
      const fullPath = path.join(portfolioPath, 'ensembles', filePath);

      await fs.writeFile(fullPath, '# Test', 'utf-8');
      await ensembleManager.delete(filePath);

      expect(SecurityMonitor.logSecurityEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'EnsembleManager.afterDelete'
        })
      );
    });
  });

  describe('Activation — stale cache regression (#1895)', () => {
    const absentMembers = {managerFor: () => ({
      refreshForFreshness: async () => {}, findPolicySnapshot: async () => undefined,
      resolveForEnsemble: async () => undefined, list: async () => [],
    })} as unknown as ElementManagerLookup;
    it('should return fresh element count after external file edit', async () => {
      const ensemblesDir = path.join(portfolioPath, 'ensembles');
      const fileName = 'dqm-stack.md';
      const filePath = path.join(ensemblesDir, fileName);

      const originalContent = `---
name: DQM Stack
description: Test ensemble
elements:
  - element_name: skill1
    element_type: skills
    role: primary
    priority: 80
    activation: always
  - element_name: skill2
    element_type: skills
    role: support
    priority: 50
    activation: always
---
`;
      const updatedContent = `---
name: DQM Stack
description: Test ensemble
elements:
  - element_name: skill1
    element_type: skills
    role: primary
    priority: 80
    activation: always
  - element_name: skill2
    element_type: skills
    role: support
    priority: 50
    activation: always
  - element_name: new-skill
    element_type: skills
    role: support
    priority: 30
    activation: always
---
`;

      // Write initial file and warm the cache
      await fs.writeFile(filePath, originalContent, 'utf-8');
      mockPortfolioManager.listElements.mockResolvedValue([fileName]);
      atomicReadFileMock(fileLockManager).mockResolvedValue(originalContent);

      // list() triggers a scan that stores the mtime and populates the LRU cache
      const initial = await ensembleManager.list();
      expect(initial[0].metadata.elements).toHaveLength(2);

      // Simulate external edit: overwrite file on disk (changing mtime) and update mock
      await fs.writeFile(filePath, updatedContent, 'utf-8');
      // Advance mtime explicitly to guarantee the scan sees a change
      const futureTime = new Date(Date.now() + 5000);
      await fs.utimes(filePath, futureTime, futureTime);
      atomicReadFileMock(fileLockManager).mockResolvedValue(updatedContent);

      // activateEnsemble must call scanAndEvict() so the LRU entry is flushed
      const result = await ensembleManager.activateEnsemble('DQM Stack', absentMembers);

      expect(result.success).toBe(true);
      // Without the fix, this returns 2 (stale cache). With the fix, it returns 3.
      expect(result.ensemble?.metadata.elements).toHaveLength(3);
    });

    it('should not return stale data on repeated activate-deactivate-activate cycle', async () => {
      const ensemblesDir = path.join(portfolioPath, 'ensembles');
      const fileName = 'cycle-ensemble.md';
      const filePath = path.join(ensemblesDir, fileName);

      const v1 = `---\nname: Cycle Ensemble\nelements:\n  - element_name: a\n    element_type: skills\n    role: primary\n    priority: 80\n    activation: always\n---\n`;
      const v2 = `---\nname: Cycle Ensemble\nelements:\n  - element_name: a\n    element_type: skills\n    role: primary\n    priority: 80\n    activation: always\n  - element_name: b\n    element_type: skills\n    role: support\n    priority: 50\n    activation: always\n---\n`;

      await fs.writeFile(filePath, v1, 'utf-8');
      mockPortfolioManager.listElements.mockResolvedValue([fileName]);
      atomicReadFileMock(fileLockManager).mockResolvedValue(v1);
      await ensembleManager.list();

      // First activation: should get v1 (1 element)
      const r1 = await ensembleManager.activateEnsemble('Cycle Ensemble', absentMembers);
      expect(r1.ensemble?.metadata.elements).toHaveLength(1);

      await ensembleManager.deactivateEnsemble('Cycle Ensemble', absentMembers);

      // External edit between cycles
      await fs.writeFile(filePath, v2, 'utf-8');
      const futureTime = new Date(Date.now() + 5000);
      await fs.utimes(filePath, futureTime, futureTime);
      atomicReadFileMock(fileLockManager).mockResolvedValue(v2);

      // Second activation: must NOT serve stale 1-element cache
      const r2 = await ensembleManager.activateEnsemble('Cycle Ensemble', absentMembers);
      expect(r2.ensemble?.metadata.elements).toHaveLength(2);
    });
  });

  describe('element quality — markdown body (#696)', () => {
    it('generated file contains a markdown body section', async () => {
      const ensemble = await ensembleManager.create({
        name: 'Body Test',
        description: 'Tests that ensembles get a markdown body',
        elements: [
          { element_name: 'test-skill', element_type: 'skill', role: 'primary', priority: 50, activation: 'always' }
        ]
      });

      expect(ensemble.metadata.name).toBe('Body Test');

      // Verify the written content includes a markdown body
      const writeCall = atomicWriteFileMock(fileLockManager).mock.calls.at(
        -1
      );
      const [, content] = writeCall as [string, string];

      // File should have content after the closing ---
      const closingDelimiter = content.indexOf('\n---\n');
      expect(closingDelimiter).toBeGreaterThan(0);
      expect(content.slice(closingDelimiter + 5).trim()).not.toBe('');
      expect(content).toContain('Body Test');
    });

    it('loads ensemble with legacy role "core" (#695)', async () => {
      const fileContent = `---
name: Legacy Ensemble
description: An older ensemble using the core role
version: 1.0.0
author: test
activationStrategy: sequential
conflictResolution: priority
contextSharing: none
allowNested: false
maxNestingDepth: 1
elements:
  - element_name: my-skill
    element_type: skill
    role: core
    priority: 50
    activation: always
---

# Legacy Ensemble
`;
      const ensemblesDir = path.join(portfolioPath, 'ensembles');
      await fs.writeFile(path.join(ensemblesDir, 'legacy-ensemble.md'), fileContent, 'utf-8');
      atomicReadFileMock(fileLockManager).mockResolvedValue(fileContent);

      // Should load without throwing
      const loaded = await ensembleManager.load('legacy-ensemble.md');
      expect(loaded.metadata.name).toBe('Legacy Ensemble');
      expect(loaded.metadata.elements[0].role).toBe('core');
    });

    it.each([
      ['foundation', 'primary'],
      ['coordinator', 'primary'],
      ['output', 'support'],
    ])('loads legacy role %s, warns once, and saves it as %s', async (alias, canonical) => {
      const filename = 'legacy-role.md';
      const content = `---
name: Legacy Role Ensemble
elements:
  - element_name: starter-member
    element_type: skill
    role: ${alias}
---
`;
      await fs.writeFile(path.join(portfolioPath, 'ensembles', filename), content, 'utf-8');
      atomicReadFileMock(fileLockManager).mockResolvedValue(content);
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const ensemble = await ensembleManager.load(filename);
        expect(ensemble.metadata.elements[0].role).toBe(canonical);
        ensembleManager['uncacheByPath'](filename);
        await ensembleManager.load(filename);
        expect(warn.mock.calls.filter(([message]) => String(message).includes('uses deprecated role'))).toEqual([[
          `Ensemble 'Legacy Role Ensemble' element 'starter-member' uses deprecated role '${alias}'. Use '${canonical}' instead.`,
        ]]);

        await ensembleManager.save(ensemble, filename);
        const [, saved] = atomicWriteFileMock(fileLockManager).mock.calls.at(-1) as [string, string];
        expect(saved).toContain(`role: ${canonical}`);
        expect(saved).not.toContain(`role: ${alias}`);
      } finally {
        warn.mockRestore();
      }
    });

    it('rejects an unknown role in a portfolio ensemble', async () => {
      const filename = 'unknown-role.md';
      const content = `---
name: Unknown Role Ensemble
elements:
  - element_name: starter-member
    element_type: skill
    role: spectator
---
`;
      await fs.writeFile(path.join(portfolioPath, 'ensembles', filename), content, 'utf-8');
      atomicReadFileMock(fileLockManager).mockResolvedValue(content);
      await expect(ensembleManager.load(filename)).rejects.toMatchObject({
        cause: { message: 'Invalid element role: spectator' },
      });
    });

    it('loads ensemble with em-dash in description (#695)', async () => {
      const fileContent = `---
name: Em-Dash Test
description: "Business advisor — strategic planning"
version: 1.0.0
author: test
activationStrategy: sequential
conflictResolution: priority
contextSharing: none
allowNested: false
maxNestingDepth: 1
elements:
  - element_name: my-skill
    element_type: skill
    role: primary
    priority: 50
    activation: always
---
`;
      const ensemblesDir = path.join(portfolioPath, 'ensembles');
      await fs.writeFile(path.join(ensemblesDir, 'emdash-ensemble.md'), fileContent, 'utf-8');
      atomicReadFileMock(fileLockManager).mockResolvedValue(fileContent);

      const loaded = await ensembleManager.load('emdash-ensemble.md');
      expect(loaded.metadata.description).toContain('—');
    });
  });
  describe('receipt orchestration', () => {
    async function receiptFixture(failed = false) {
      const ensemble = new Ensemble({name: 'outer'}, [{element_name: 'member-x', element_type: 'skills',
        role: 'primary', priority: 50, activation: 'always'}], createTestMetadataService());
      jest.spyOn(ensembleManager, 'scanAndEvict').mockResolvedValue(undefined);
      jest.spyOn(ensembleManager, 'findByName').mockResolvedValue(ensemble);
      jest.spyOn(ensembleManager, 'storageReferenceOf').mockReturnValue('outer.md');
      const skills = {
        refreshForFreshness: async () => {},
        findPolicySnapshot: (name: string) => skills.findByName(name),
        findByName: jest.fn(async (_name: string) => ({metadata: {name: 'member-x'}})),
        storageReferenceOf: jest.fn((_item: {metadata: {name: string}}) => 'member-x.md'),
        activateSkill: jest.fn(async () => ({success: !failed, message: failed ? 'Member refused' : 'Activated'})),
        deactivateSkill: jest.fn(async () => ({success: true, message: 'Deactivated'})),
      };
      Object.assign(skills, {
        resolveForEnsemble: (name: string) => skills.findByName(name),
        activationReferenceOf: (element: {metadata: {name: string}}) => skills.storageReferenceOf(element),
        activationKeyOf: (element: {metadata: {name: string}}) => element.metadata.name,
        activateForEnsemble: async (_element: unknown, fence: import('../../../../src/elements/base/BaseElementManager.js').MemberActivationFence) => {
          const result = await skills.activateSkill();
          if (result.success) {
            const active = ensembleManager['resolveSessionState']().skills;
            const previous = active.lifetimeOf('member-x');
            active.add('member-x');
            fence.onPublished?.({introduced: previous === undefined, previous, lifetime: active.lifetimeOf('member-x')!});
          }
          return result;
        },
        deactivateByActivationKey: async (key: string) => {
          const result = await (skills.deactivateSkill as any)(key);
          if (result.success) ensembleManager['resolveSessionState']().skills.delete(key);
          return {...result, outcome: result.success ? 'released' : 'failed'};
        },
        isActivationKeyActive: (key: string) => ensembleManager['resolveSessionState']().skills.has(key),
      });
      const lookup = {managerFor: () => skills} as unknown as ElementManagerLookup;
      const result = await ensembleManager.activateEnsemble('outer', lookup);
      return {ensemble, skills, lookup, result};
    }

    it('refreshes before resolving the restored owner and reuses the index for nested policy reads', async () => {
      const owner = new Ensemble({name: 'outer', allowNested: true}, [{
        element_name: 'inner', element_type: 'ensemble', role: 'primary', priority: 50, activation: 'always',
      }], createTestMetadataService());
      const inner = new Ensemble({name: 'inner'}, [], createTestMetadataService());
      const refresh = jest.spyOn(ensembleManager, 'scanAndEvict').mockResolvedValue(undefined);
      const find = jest.spyOn(ensembleManager, 'findByName').mockResolvedValue(owner);
      const reindex = jest.spyOn(ensembleManager, 'refreshForFreshness').mockResolvedValue(undefined);
      const snapshot = jest.spyOn(ensembleManager, 'findPolicySnapshot').mockResolvedValue(inner);

      await expect(ensembleManager.restoreEnsemble('outer', {managerFor: () => ensembleManager})).resolves.toEqual({success: true});
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(find.mock.invocationCallOrder[0]);
      expect(snapshot).toHaveBeenCalledWith('inner');
      expect(reindex).not.toHaveBeenCalled();
      expect(owner.getStatus()).toBe('active');
    });

    it('restores own status without orchestration or pending activation records', async () => {
      const {ensemble, lookup} = await receiptFixture();
      await ensembleManager.deactivateEnsemble('outer', lookup);
      const pending = jest.spyOn(ensembleManager, 'recordPendingActivation');
      const run = jest.spyOn(ensemble, 'runActivation');
      expect(await ensembleManager.restoreEnsemble('outer', lookup)).toEqual({success: true});
      expect(ensemble.getStatus()).toBe('active');
      expect(ensembleManager['getActivationSet']().has('outer')).toBe(true);
      expect(pending).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(ensembleManager['resolveSessionState']().ensembleReceipts.size).toBe(0);
    });

    it('lists available members only when resolution fails', async () => {
      const {skills, lookup} = await receiptFixture();
      const list = jest.fn(async () => [{metadata: {name: 'available-skill'}}]);
      Object.assign(skills, {list});
      await ensembleManager.activateEnsemble('outer', lookup);
      expect(list).not.toHaveBeenCalled();
      skills.findByName.mockResolvedValue(undefined as any);
      const result = await ensembleManager.activateEnsemble('outer', lookup);
      expect(result.activation!.elementResults[0].error?.message).toContain('Available skills: available-skill');
      expect(list).toHaveBeenCalledTimes(1);
    });

    it('lists available ensembles for a missing nested member', async () => {
      const {ensemble, skills} = await receiptFixture();
      ensemble.metadata.elements[0].element_name = 'missing-inner';
      ensemble.metadata.elements[0].element_type = 'ensemble';
      jest.spyOn(ensembleManager, 'findByName').mockImplementation(async name => name === 'outer' ? ensemble : undefined);
      const list = jest.spyOn(ensembleManager, 'list').mockResolvedValue([ensemble]);
      const lookup = {managerFor: (type: ElementType) => type === ElementType.ENSEMBLE ? ensembleManager : skills} as unknown as ElementManagerLookup;
      const result = await ensembleManager.activateEnsemble('outer', lookup);
      expect(result.activation!.elementResults[0].error?.message).toContain('Available ensembles: outer');
      expect(list).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])('preserves template preparation, including failures (%s)', async fails => {
      const prepare = jest.fn(async () => { if (fails) throw new Error('Invalid template'); });
      const template = {metadata: {name: 'template'}, activate: prepare, deactivate: jest.fn(async () => {})};
      const action = TemplateManager.prototype.activateForEnsemble.call({activateResolved: async (element: typeof template) => element.activate()} as any, template as any, {assertCurrent() {}});
      if (fails) await expect(action).rejects.toThrow('Invalid template');
      else await expect(action).resolves.toMatchObject({success: true});
      expect(prepare).toHaveBeenCalledTimes(1);
    });

    it('cleans receipts even after an activation record was removed externally', async () => {
      const {skills, lookup, result} = await receiptFixture();
      expect(result.receipt!.members.size).toBe(1);
      ensembleManager['getActivationSet']().delete('outer');
      expect((await ensembleManager.deactivateEnsemble('outer', lookup)).success).toBe(true);
      expect(skills.deactivateSkill).toHaveBeenCalledTimes(1);
      expect(skills.deactivateSkill).toHaveBeenCalledWith('member-x');
      expect(ensembleManager['resolveSessionState']().ensembleReceipts.size).toBe(0);
    });

    it('records cleanup authority before an unsuccessful member activation', async () => {
      const {skills, lookup, result} = await receiptFixture(true);
      expect(result.activation!.failedElements).toEqual(['member-x']);
      expect(result.receipt!.members.size).toBe(1);
      await ensembleManager.deactivateEnsemble('outer', lookup);
      expect(skills.deactivateSkill).toHaveBeenCalledWith('member-x');
    });

    it('cleans a member that throws after adding live state', async () => {
      const {skills, lookup} = await receiptFixture();
      await ensembleManager.deactivateEnsemble('outer', lookup);
      const live = new Set<string>();
      skills.activateSkill.mockImplementation(async () => { live.add('member-x'); throw new Error('after add'); });
      skills.deactivateSkill.mockImplementation(async () => { live.delete('member-x'); return {success: true, message: 'Removed'}; });
      const result = await ensembleManager.activateEnsemble('outer', lookup);
      expect(result.activation!.failedElements).toEqual(['member-x']);
      expect(live.size).toBe(1);
      await ensembleManager.deactivateEnsemble('outer', lookup);
      expect(live.size).toBe(0);
    });


    it('passes the parent lock for identifier-only cleanup', async () => {
      const {lookup} = await receiptFixture();
      jest.spyOn(ensembleManager, 'findByName').mockResolvedValue(undefined);
      const queue = jest.spyOn(ensembleManager['resolveSessionState']().ensembleOperations, 'run');
      await ensembleManager['lifecycle']['deactivateNested']('unknown-reference', lookup, new Set(), undefined, 'parent-reference');
      expect(queue).toHaveBeenCalledWith('unknown-reference', 'parent-reference', expect.any(Function));
    });


    it('preserves a newer activation that completes during an older cleanup walk', async () => {
      const {ensemble, skills, lookup, result: first} = await receiptFixture();
      const live = new Set(['member-x']);
      let finishCleanup!: () => void;
      let started!: () => void;
      const blocked = new Promise<void>(resolve => { finishCleanup = resolve; });
      const entered = new Promise<void>(resolve => { started = resolve; });
      skills.deactivateSkill.mockImplementation(async () => { live.delete('member-x'); return {success: true, message: 'Removed'}; });
      skills.deactivateSkill.mockImplementationOnce(async () => {
        live.delete('member-x'); started(); await blocked; return {success: true, message: 'Removed'};
      });
      skills.activateSkill.mockImplementation(async () => { live.add('member-x'); return {success: true, message: 'Activated'}; });
      const deactivate = jest.spyOn(ensemble, 'deactivate');
      const forget = jest.spyOn(ensembleManager['activationMetricsTracker'], 'forget');
      const cleanup = ensembleManager.deactivateEnsemble('outer', lookup);
      await entered;
      const pending = ensembleManager.activateEnsemble('outer', lookup);
      finishCleanup();
      expect((await cleanup).success).toBe(true);
      const newer = await pending;
      expect(newer.activation!.success).toBe(true);
      expect(newer.receipt).not.toBe(first.receipt);
      expect(ensembleManager['getActivationSet']().has('outer')).toBe(true);
      expect(ensembleManager['resolveSessionState']().ensembleReceipts.get('outer.md')).toBe(newer.receipt);
      expect(live.has('member-x')).toBe(true);
      expect(ensemble.getStatus()).toBe('active');
      expect(deactivate).toHaveBeenCalledTimes(1);
      expect(forget).toHaveBeenCalled();
      await ensembleManager.deactivateEnsemble('outer', lookup);
      expect(live.size).toBe(0);
      expect(ensembleManager['getActivationSet']().size).toBe(0);
      expect(ensembleManager['resolveSessionState']().ensembleReceipts.size).toBe(0);
      expect(deactivate).toHaveBeenCalledTimes(2);
    });

    it.each(['findByName', 'storageReferenceOf'])('contains restore %s failures per ensemble and member', async failure => {
      const {ensemble, skills, lookup} = await receiptFixture();
      jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const unreadable = new Ensemble({name: 'unreadable'}, [], createTestMetadataService());
      const healthy = new Ensemble({name: 'healthy'}, ensemble.metadata.elements, createTestMetadataService());
      ensemble.metadata.elements.unshift({...ensemble.metadata.elements[0], element_name: 'unreadable-member'});
      const state = ensembleManager['resolveSessionState']();
      state.ensembleReceipts.clear();
      state.ensembles.clear();
      ['unreadable', 'outer', 'healthy'].forEach(name => state.ensembles.add(name));
      state.skills.add('member-x');
      state.skills.add('unreadable-member');
      jest.spyOn(ensembleManager, 'findByName').mockImplementation(async name => {
        if (name === 'unreadable' && failure === 'findByName') throw new Error('ensemble unreadable');
        return name === 'outer' ? ensemble : name === 'healthy' ? healthy : unreadable;
      });
      jest.spyOn(ensembleManager, 'storageReferenceOf').mockImplementation(item => {
        if (item.metadata.name === 'unreadable') throw new Error('ensemble identity missing');
        return `${item.metadata.name}.md`;
      });
      skills.findByName.mockImplementation(async name => {
        if (name === 'unreadable-member' && failure === 'findByName') throw new Error('member unreadable');
        return {metadata: {name}};
      });
      skills.storageReferenceOf.mockImplementation(item => {
        if (item.metadata.name === 'unreadable-member') throw new Error('member identity missing');
        return `${item.metadata.name}.md`;
      });
      await expect(ensembleManager.rebuildRestoredReceipts(lookup)).resolves.toBeUndefined();
      expect(state.ensembleReceipts.has('unreadable.md')).toBe(false);
      expect(state.ensembleReceipts.has('outer.md')).toBe(false);
      expect([...state.ensembleReceipts.get('healthy.md')!.members.values()].map(member => member.name)).toEqual(['member-x']);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("ensemble 'unreadable'"), expect.any(Error));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("member 'unreadable-member'"), expect.any(Error));
    });

    it('returns timeout with rollback notices for a never-settling member and releases the lock', async () => {
      const {ensemble, skills, lookup} = await receiptFixture();
      await ensembleManager.deactivateEnsemble('outer', lookup);
      skills.activateSkill.mockImplementationOnce(() => new Promise(() => {}));

      jest.spyOn(ensemble as any, 'getEffectiveLimits').mockReturnValue({...ensemble['getEffectiveLimits'](), MAX_ACTIVATION_TIME: 20});
      const bounded = <T>(work: Promise<T>) => Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Call hung')), 200))]);
      const result = await bounded(ensembleManager.activateEnsemble('outer', lookup));
      expect(result.orchestrationError).toEqual(new Error('Ensemble activation timeout after 20ms'));
      expect(result.notices).toEqual([]);
      expect(ensembleManager['resolveSessionState']().ensembleReceipts.size).toBe(0);
      expect((await bounded(ensembleManager.activateEnsemble('outer', lookup))).success).toBe(true);
      expect((await bounded(ensembleManager.deactivateEnsemble('outer', lookup))).success).toBe(true);
      expect(ensembleManager['getActivationSet']().size).toBe(0);
    });


    it('reports a nested rollback lock failure and still cleans the outer additions', async () => {
      const {ensemble, skills, result} = await receiptFixture();
      const receipts = ensembleManager['resolveSessionState']().ensembleReceipts;
      const receipt = result.receipt!;
      const child = {...receipt, reference: 'inner.md', name: 'inner'};
      const queue = ensembleManager['resolveSessionState']().ensembleOperations;
      jest.spyOn(queue, 'run').mockRejectedValueOnce(new Error('Ensemble operation cycle'));
      const invocation = {changes: [] as any[], activeBefore: new Set<string>(), owned: new Map()};
      const change = {ensemble, receipt, alreadyActive: false, rolledBack: false, invocation};
      const member = [...receipt.members.values()][0];
      invocation.owned.set('skills/member-x', {manager: skills, member,
        lifetime: ensembleManager['resolveSessionState']().skills.lifetimeOf('member-x'), touchers: new Set([change])});
      invocation.changes.push(change, {ensemble, receipt: child, alreadyActive: false, invocation, parent: change});
      const notices: string[] = [];
      await ensembleManager['lifecycle']['rollback'](change, notices);
      expect(notices).toEqual(["Failed to roll back ensemble 'inner': Ensemble operation cycle"]);
      expect(skills.deactivateSkill).toHaveBeenCalledWith('member-x');
      expect(receipts.size).toBe(0);
    });

    it('cleans receipt members after the ensemble definition disappears', async () => {
      const {skills, lookup} = await receiptFixture();
      jest.spyOn(ensembleManager, 'findByName').mockResolvedValue(undefined);
      const result = await ensembleManager.deactivateEnsemble('outer', lookup);
      expect(result.success).toBe(true);
      expect(result.message).toContain('activation receipt');
      expect(skills.deactivateSkill).toHaveBeenCalledWith('member-x');
      expect(ensembleManager['getActivationSet']().size).toBe(0);
    });
  });

});
