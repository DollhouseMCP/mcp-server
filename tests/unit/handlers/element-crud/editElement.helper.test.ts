import { ElementRequestValidationError } from '../../../../src/services/validation/ElementRequestValidationError.js';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const { editElement } = await import('../../../../src/handlers/element-crud/editElement.js');
const { ElementType } = await import('../../../../src/portfolio/PortfolioManager.js');
const { ElementNotFoundError } = await import('../../../../src/utils/ErrorHandler.js');
const { SECURITY_LIMITS } = await import('../../../../src/security/constants.js');
const { Ensemble } = await import('../../../../src/elements/ensembles/Ensemble.js');
const { Memory } = await import('../../../../src/elements/memories/Memory.js');
const { createTestMetadataService } = await import('../../../helpers/di-mocks.js');
import type { ElementCrudContext } from '../../../../src/handlers/element-crud/types.js';

const MISSING_OR_INVALID_INPUT = 'Missing or invalid input';
const TEST_SKILL_NAME = 'test-skill';
const TEST_TEMPLATE_NAME = 'test-template';
const TEST_AGENT_NAME = 'test-agent';
const TEST_MEMORY_NAME = 'test-memory';
const TEST_ENSEMBLE_NAME = 'test-ensemble';

describe('editElement helper', () => {
  let mockContext: ElementCrudContext;

  const createMockElement = (name: string, metadata: Record<string, any> = {}) => ({
    metadata: { name, version: '1.0.0', ...metadata },
    version: '1.0.0',
    validate: () => ({ valid: true }),
  });

  beforeEach(() => {
    mockContext = {
      skillManager: {
        findByName: jest.fn().mockResolvedValue(null),
        validatePreparedRequest: jest.fn().mockResolvedValue(undefined),
        validateEditRequest: jest.fn().mockResolvedValue({ isValid: true, errors: [], warnings: [] }),
        replaceEditedElement: jest.fn().mockResolvedValue(),
      },
      templateManager: {
        findByName: jest.fn().mockResolvedValue(null),
        validatePreparedRequest: jest.fn().mockResolvedValue(undefined),
        validateEditRequest: jest.fn().mockResolvedValue({ isValid: true, errors: [], warnings: [] }),
        replaceEditedElement: jest.fn().mockResolvedValue(),
      },
      agentManager: {
        findByName: jest.fn().mockResolvedValue(null),
        validatePreparedRequest: jest.fn().mockResolvedValue(undefined),
        validateEditRequest: jest.fn().mockResolvedValue({ isValid: true, errors: [], warnings: [] }),
        replaceEditedElement: jest.fn().mockResolvedValue(),
      },
      memoryManager: {
        findByName: jest.fn().mockResolvedValue(null),
        validatePreparedRequest: jest.fn().mockResolvedValue(undefined),
        validateEditRequest: jest.fn().mockResolvedValue({ isValid: true, errors: [], warnings: [] }),
        replaceEditedElement: jest.fn().mockResolvedValue(),
      },
      ensembleManager: {
        findByName: jest.fn().mockResolvedValue(null),
        validatePreparedRequest: jest.fn().mockResolvedValue(undefined),
        validateEditRequest: jest.fn().mockResolvedValue({ isValid: true, errors: [], warnings: [] }),
        replaceEditedElement: jest.fn().mockResolvedValue(),
      },
      personaManager: {
        findByName: jest.fn().mockResolvedValue(null),
        validatePreparedRequest: jest.fn().mockResolvedValue(undefined),
        validateEditRequest: jest.fn().mockResolvedValue({ isValid: true, errors: [], warnings: [] }),
        replaceEditedElement: jest.fn().mockResolvedValue(),

      },
      ensureInitialized: jest.fn().mockResolvedValue(),
      getPersonaIndicator: jest.fn().mockReturnValue('>> '),
    } as any;
    for (const key of ['skillManager', 'templateManager', 'agentManager', 'memoryManager', 'ensembleManager', 'personaManager']) {
      const manager = (mockContext as any)[key];
      manager.findForUpdate = jest.fn(async (name: string) => {
        const element = await manager.findByName(name);
        return element ? { element, path: element.filename ?? 'stored-reference.md', options: {}, observed: { name: element.metadata.name } } : undefined;
      });
    }
    mockContext.getManagerForType = (type: string) => ({
      [ElementType.PERSONA]: mockContext.personaManager, [ElementType.SKILL]: mockContext.skillManager,
      [ElementType.TEMPLATE]: mockContext.templateManager, [ElementType.AGENT]: mockContext.agentManager,
      [ElementType.MEMORY]: mockContext.memoryManager, [ElementType.ENSEMBLE]: mockContext.ensembleManager,
    } as Record<string, unknown>)[type];
  });

  describe('target observation', () => {
    it('maps a conflict during lookup to retry without publishing', async () => {
      const manager = mockContext.skillManager as any;
      manager.findForUpdate.mockRejectedValue(Object.assign(new Error('inode changed'), { code: 'ECONTENTCONFLICT' }));
      const result = await editElement(mockContext, { name: TEST_SKILL_NAME, type: ElementType.SKILL, input: { description: 'Edited' } });
      expect(result.content[0].text).toContain('changed since read; retry');
      expect(manager.replaceEditedElement).not.toHaveBeenCalled();
      expect(manager.findByName).not.toHaveBeenCalled();
    });

    it.each([true, false])('without a fork strategy only observes the target (exists=%s)', async exists => {
      const manager = mockContext.skillManager as any;
      const element = createMockElement(TEST_SKILL_NAME);
      manager.findForUpdate.mockResolvedValue(exists ? { element, path: 'captured.md', options: {}, observed: { name: TEST_SKILL_NAME } } : undefined);
      const operation = editElement(mockContext, { name: TEST_SKILL_NAME, type: ElementType.SKILL, input: { description: 'Edited' } });
      if (exists) expect((await operation).content[0].text).toContain('✅');
      else {
        await expect(operation).rejects.toBeInstanceOf(ElementNotFoundError);
        expect(manager.replaceEditedElement).not.toHaveBeenCalled();
      }
      expect(manager.findByName).not.toHaveBeenCalled();
      expect(manager.findForUpdate).toHaveBeenCalledTimes(1);
    });
  });

  describe('fork on edit', () => {
    it('fails when the post-fork lookup cannot certify the forked element instead of editing the shared original', async () => {
      const original = createMockElement(TEST_SKILL_NAME);
      (mockContext.skillManager as any).findByName = jest.fn<any>().mockResolvedValueOnce(original).mockResolvedValueOnce(undefined);
      mockContext.forkOnEditStrategy = { evaluateAndFork: jest.fn<any>().mockResolvedValue({ forked: true }) } as any;
      mockContext.portfolioManager = { getElementDir: jest.fn(() => 'skills') } as any;

      await expect(editElement(mockContext, { name: TEST_SKILL_NAME, type: ElementType.SKILL, input: { description: 'edited' } }))
        .rejects.toBeInstanceOf(ElementNotFoundError);
      expect((mockContext.skillManager as any).replaceEditedElement).not.toHaveBeenCalled();
    });
  });

  describe('input validation', () => {
    it('should return error for invalid element type', async () => {
      const result = await expectRequestRefusal(editElement(mockContext, {
        name: 'test',
        type: 'invalid-type',
        input: { description: 'test' },
      }));

      expect(result.content[0].text).toContain('❌ Invalid element type');
      expect(result.content[0].text).toContain('invalid-type');
    });

    it('should return error when input is missing', async () => {
      const result = await expectRequestRefusal(editElement(mockContext, {
        name: 'test',
        type: ElementType.SKILL,
        input: null as any,
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain(MISSING_OR_INVALID_INPUT);
    });

    it('should return error when input is undefined', async () => {
      const result = await expectRequestRefusal(editElement(mockContext, {
        name: 'test',
        type: ElementType.SKILL,
        input: undefined as any,
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain(MISSING_OR_INVALID_INPUT);
    });

    it('should return error when input is not an object (string)', async () => {
      const result = await expectRequestRefusal(editElement(mockContext, {
        name: 'test',
        type: ElementType.SKILL,
        input: 'not an object' as any,
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain(MISSING_OR_INVALID_INPUT);
    });

    it('should return error when input is not an object (number)', async () => {
      const result = await expectRequestRefusal(editElement(mockContext, {
        name: 'test',
        type: ElementType.SKILL,
        input: 123 as any,
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain(MISSING_OR_INVALID_INPUT);
    });

    // Issue #334: Old parameter format without input wrapper should be rejected
    it('should require input wrapper - passing description directly should fail', async () => {
      // This simulates the old format where fields were passed directly
      // instead of wrapped in an input object
      const result = await expectRequestRefusal(editElement(mockContext, {
        name: 'test',
        type: ElementType.SKILL,
        // Missing input wrapper - description passed at wrong level
        input: undefined as any,
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain(MISSING_OR_INVALID_INPUT);
      expect(result.content[0].text).toContain('nested object');
    });

    it('should accept valid element type: skills', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { description: 'Updated' },
      });

      expect(mockContext.skillManager.replaceEditedElement).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅');
    });

    it('should accept valid element type: templates', async () => {
      const element = createMockElement(TEST_TEMPLATE_NAME);
      mockContext.templateManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_TEMPLATE_NAME,
        type: ElementType.TEMPLATE,
        input: { description: 'Updated' },
      });

      expect(mockContext.templateManager.replaceEditedElement).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅');
    });

    it('should accept valid element type: agents', async () => {
      const element = createMockElement(TEST_AGENT_NAME);
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_AGENT_NAME,
        type: ElementType.AGENT,
        input: { description: 'Updated' },
      });

      expect(mockContext.agentManager.replaceEditedElement).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅');
    });

    it('should accept valid element type: memories', async () => {
      const element = createMockElement(TEST_MEMORY_NAME);
      mockContext.memoryManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_MEMORY_NAME,
        type: ElementType.MEMORY,
        input: { description: 'Updated' },
      });

      expect(mockContext.memoryManager.replaceEditedElement).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅');
    });

    it.each([{metadata: {onFull: 'evict_oldest'}}, {metadata: {on_full: 'evict_oldest'}}, {on_full: 'evict_oldest'}])(
      'applies the edited policy before the next add: %j', async input => {
        const element = new Memory({ name: TEST_MEMORY_NAME, maxEntries: 2 }, createTestMetadataService());
        const oldest = await element.addEntry('Oldest');
        await element.addEntry('Newer');
        await expect(element.addEntry('Blocked')).rejects.toThrow('is full');
        mockContext.memoryManager.findByName = jest.fn().mockResolvedValue(element);

        const result = await editElement(mockContext, {
          name: TEST_MEMORY_NAME,
          type: ElementType.MEMORY,
          input,
        });

        expect(result.content[0].text).toContain('✅');
        expect(result.content[0].text).not.toContain('Unrecognized');
        expect(mockContext.memoryManager.replaceEditedElement).toHaveBeenCalledWith(element, expect.objectContaining({ element, path: 'stored-reference.md' }));
        expect(element.getOnFullPolicy()).toBe('evict_oldest');
        await element.addEntry('Newest');
        expect(element.getEntries().has(oldest.id)).toBe(false);
      });

    it.each([
      { onFull: 'evict-oldest' },
      { metadata: { onFull: 'evict-oldest' } },
    ])('rejects invalid onFull edit input without saving or changing the policy: %j', async input => {
      const element = new Memory({ name: TEST_MEMORY_NAME, maxEntries: 1 }, createTestMetadataService());
      await element.addEntry('Kept');
      mockContext.memoryManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_MEMORY_NAME,
        type: ElementType.MEMORY,
        input,
      }));

      expect(result.content[0].text).toContain("Invalid onFull policy");
      expect(mockContext.memoryManager.replaceEditedElement).not.toHaveBeenCalled();
      expect(element.metadata.onFull).toBeUndefined();
      expect(element.getOnFullPolicy()).toBe('error');
      await expect(element.addEntry('Rejected')).rejects.toThrow('is full');
      expect(element.getEntries().size).toBe(1);
    });

    it.each([
      { on_full: 'error', onFull: 'evict_oldest' },
      { metadata: { on_full: 'error', onFull: 'evict_oldest' } },
      { onFull: 'evict_oldest', metadata: {on_full: 'error'} },
    ])('rejects conflicting policies before mutation: %j', async input => {
      const element = new Memory({ name: TEST_MEMORY_NAME, retentionDays: 30, maxEntries: 1 }, createTestMetadataService());
      mockContext.memoryManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_MEMORY_NAME,
        type: ElementType.MEMORY,
        input,
      }));

      expect(result.content[0].text).toContain("Conflicting onFull policies");
      expect(mockContext.memoryManager.replaceEditedElement).not.toHaveBeenCalled();
      expect(element.metadata.onFull).toBeUndefined();
    });

    // Issue #1591: Memory content is append-only
    it('should reject attempts to edit memory content field', async () => {
      const element = createMockElement(TEST_MEMORY_NAME);
      mockContext.memoryManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_MEMORY_NAME,
        type: ElementType.MEMORY,
        input: { content: 'Attempting to modify content directly' },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain('Memory content cannot be modified');
      expect(result.content[0].text).toContain('append-only');
      expect(result.content[0].text).toContain('addEntry');
      // Should NOT have called save since validation failed early
      expect(mockContext.memoryManager.replaceEditedElement).not.toHaveBeenCalled();
    });
  });

  describe('element not found', () => {
    it('should throw ElementNotFoundError when skill not found', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(null);

      await expect(
        editElement(mockContext, {
          name: 'missing-skill',
          type: ElementType.SKILL,
          input: { description: 'test' },
        })
      ).rejects.toThrow(ElementNotFoundError);
    });

    it('should throw ElementNotFoundError when template not found', async () => {
      mockContext.templateManager.findByName = jest.fn().mockResolvedValue(null);

      await expect(
        editElement(mockContext, {
          name: 'missing-template',
          type: ElementType.TEMPLATE,
          input: { description: 'test' },
        })
      ).rejects.toThrow(ElementNotFoundError);
    });

    it('should throw ElementNotFoundError when agent not found', async () => {
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(null);

      await expect(
        editElement(mockContext, {
          name: 'missing-agent',
          type: ElementType.AGENT,
          input: { description: 'test' },
        })
      ).rejects.toThrow(ElementNotFoundError);
    });

    it('should throw ElementNotFoundError when memory not found', async () => {
      mockContext.memoryManager.findByName = jest.fn().mockResolvedValue(null);

      await expect(
        editElement(mockContext, {
          name: 'missing-memory',
          type: ElementType.MEMORY,
          input: { description: 'test' },
        })
      ).rejects.toThrow(ElementNotFoundError);
    });
  });

  describe('deep merge behavior', () => {
    it('should deep merge nested metadata', async () => {
      const element = createMockElement(TEST_SKILL_NAME, {
        settings: { theme: 'light', verbose: false }
      });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: {
          metadata: {
            settings: { theme: 'dark' }  // Only update theme, keep verbose
          }
        },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.settings.theme).toBe('dark');
      expect(saved.metadata.settings.verbose).toBe(false);  // Preserved
    });

    it('should preserve nested metadata sibling objects during partial updates', async () => {
      const element = createMockElement(TEST_SKILL_NAME, {
        settings: {
          display: { theme: 'light', density: 'comfortable' },
          rules: { enabled: true, mode: 'strict' },
        },
      });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: {
          metadata: {
            settings: {
              display: { theme: 'dark' },
            },
          },
        },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.settings.display).toEqual({
        theme: 'dark',
        density: 'comfortable',
      });
      expect(saved.metadata.settings.rules).toEqual({
        enabled: true,
        mode: 'strict',
      });
    });

    it('should allow direct editing of ensemble.elements field (Issue #14)', async () => {
      const mockEnsemble = {
        metadata: {
          name: TEST_ENSEMBLE_NAME,
          version: '1.0.0',
          elements: []
        },
        version: '1.0.0',
        validate: () => ({ valid: true }),
      };
      mockContext.ensembleManager.findByName = jest.fn().mockResolvedValue(mockEnsemble);
      mockContext.ensembleManager.replaceEditedElement = jest.fn().mockResolvedValue(mockEnsemble);

      const result = await editElement(mockContext, {
        name: TEST_ENSEMBLE_NAME,
        type: ElementType.ENSEMBLE,
        input: {
          elements: [{ name: 'new-element', type: 'skill', role: 'primary', priority: 80, activation: 'always' }]
        },
      });

      expect(result.content[0].text).toContain('✅');
      expect(result.content[0].text).toContain('Updated');
      expect(mockContext.ensembleManager.replaceEditedElement).toHaveBeenCalled();
    });

    it('should reject non-string ensemble member identity fields instead of stringifying them', async () => {
      const mockEnsemble = {
        metadata: { name: TEST_ENSEMBLE_NAME, version: '1.0.0', elements: [] },
        version: '1.0.0',
        validate: () => ({ valid: true }),
      };
      mockContext.ensembleManager.findByName = jest.fn().mockResolvedValue(mockEnsemble);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_ENSEMBLE_NAME,
        type: ElementType.ENSEMBLE,
        input: {
          elements: {
            'bad-entry': { element_name: { nested: 'name' }, type: 42 },
          },
        },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain('must use string');
      expect(mockContext.ensembleManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('leaves cached ensemble state unchanged after preflight rejects a member', async () => {
      const ensemble = new Ensemble({name: TEST_ENSEMBLE_NAME, description: 'Test ensemble'}, [], createTestMetadataService());
      (ensemble.metadata as any).extensions = {kept: {value: true}};
      const before = structuredClone(ensemble);
      mockContext.ensembleManager.findByName = jest.fn().mockResolvedValue(ensemble);
      mockContext.ensembleManager.replaceEditedElement = jest.fn();
      const result = await expectRequestRefusal(editElement(mockContext, {name: TEST_ENSEMBLE_NAME, type: ElementType.ENSEMBLE,
        input: {extensions: {newField: true}, elements: [{element_name: 'invalid/name', element_type: 'skill'}]}}));
      expect(result.content[0].text).toContain('❌');
      expect(structuredClone(ensemble)).toEqual(before);
      expect(mockContext.ensembleManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should treat an empty ensemble.elements patch as an explicit sync request', async () => {
      const ensembleElements = [{
        element_name: 'old-skill',
        element_type: 'skill',
        role: 'support',
        priority: 50,
        activation: 'always',
      }] as any[];
      const ensemble = new Ensemble(
        { name: TEST_ENSEMBLE_NAME, description: 'Test ensemble', version: '1.0.0' },
        ensembleElements,
        createTestMetadataService()
      );
      const syncSpy = jest.spyOn(ensemble, 'syncElementsFromMetadata');
      mockContext.ensembleManager.findByName = jest.fn().mockResolvedValue(ensemble);
      mockContext.ensembleManager.replaceEditedElement = jest.fn().mockResolvedValue(ensemble);

      const result = await editElement(mockContext, {
        name: TEST_ENSEMBLE_NAME,
        type: ElementType.ENSEMBLE,
        input: { elements: [] },
      });

      expect(result.content[0].text).toContain('✅');
      expect(syncSpy).toHaveBeenCalled();
      expect(ensemble.metadata.elements.map((el: any) => el.element_name)).toEqual(['old-skill']);
      expect(ensemble.getElements().map((el: any) => el.element_name)).toEqual(['old-skill']);
    });

    it('should sync ensemble runtime elements after metadata.elements removes an item', async () => {
      const ensembleElements = [{
        element_name: 'old-skill',
        element_type: 'skill',
        role: 'support',
        priority: 50,
        activation: 'always',
      }] as any[];
      const ensemble = new Ensemble(
        { name: TEST_ENSEMBLE_NAME, description: 'Test ensemble', version: '1.0.0' },
        ensembleElements,
        createTestMetadataService()
      );
      const syncSpy = jest.spyOn(ensemble, 'syncElementsFromMetadata');
      mockContext.ensembleManager.findByName = jest.fn().mockResolvedValue(ensemble);
      mockContext.ensembleManager.replaceEditedElement = jest.fn().mockResolvedValue(ensemble);

      const result = await editElement(mockContext, {
        name: TEST_ENSEMBLE_NAME,
        type: ElementType.ENSEMBLE,
        input: {
          metadata: {
            elements: [{ element_name: 'old-skill', _remove: true }],
          },
        },
      });

      expect(result.content[0].text).toContain('✅');
      expect(syncSpy).toHaveBeenCalled();
      expect(ensemble.metadata.elements).toEqual([]);
      expect(ensemble.getElements()).toEqual([]);
    });

    it('should reject invalid metadata.elements even when the value is falsy', async () => {
      const ensemble = new Ensemble(
        { name: TEST_ENSEMBLE_NAME, description: 'Test ensemble', version: '1.0.0' },
        [],
        createTestMetadataService()
      );
      mockContext.ensembleManager.findByName = jest.fn().mockResolvedValue(ensemble);
      mockContext.ensembleManager.replaceEditedElement = jest.fn().mockResolvedValue(ensemble);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_ENSEMBLE_NAME,
        type: ElementType.ENSEMBLE,
        input: { metadata: { elements: null } },
      }));

      expect(result.content[0].text).toContain('❌ Invalid');
      expect(result.content[0].text).toContain("'elements'");
      expect(mockContext.ensembleManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should replace arrays entirely (not merge element-by-element)', async () => {
      const element = createMockElement(TEST_SKILL_NAME, {
        tags: ['old1', 'old2']
      });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: {
          tags: ['new1', 'new2', 'new3']
        },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.tags).toEqual(['new1', 'new2', 'new3']);
    });

    it('should update multiple fields in one call', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: {
          description: 'New description',
          author: 'New Author',
          tags: ['tag1', 'tag2']
        },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.description).toBe('New description');
      expect(saved.metadata.author).toBe('New Author');
      expect(saved.metadata.tags).toEqual(['tag1', 'tag2']);
    });
  });

  describe('persona editing', () => {
    it('should edit persona through standard BaseElementManager pattern', async () => {
      const mockPersona = {
        metadata: { name: 'Test Persona', version: '1.0.0' },
        content: 'Original content',
        filename: 'test-persona.md'
      };

      (mockContext.personaManager.findByName as jest.Mock).mockResolvedValue(mockPersona);
      (mockContext.personaManager.replaceEditedElement as jest.Mock).mockResolvedValueOnce();

      const result = await editElement(mockContext, {
        name: 'Test Persona',
        type: ElementType.PERSONA,
        input: { description: 'Updated description' },
      });

      expect(mockContext.personaManager.findByName).toHaveBeenCalled();
      expect(mockContext.personaManager.replaceEditedElement).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅');
      expect(result.content[0].text).toContain('Test Persona');
    });
  });

  describe('post-edit metadata normalization (#911)', () => {
    it('should default description to empty string when null after edit', async () => {
      const element = createMockElement(TEST_SKILL_NAME, { description: null });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { author: 'new-author' },
      });

      expect(element.metadata.description).toBe('');
    });

    it('should default tags to empty array when undefined after edit', async () => {
      const element = createMockElement(TEST_SKILL_NAME, { tags: undefined });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { author: 'new-author' },
      });

      expect(element.metadata.tags).toEqual([]);
    });

    it('should update modified timestamp on edit', async () => {
      const element = createMockElement(TEST_SKILL_NAME, { modified: '2020-01-01T00:00:00.000Z' });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { author: 'new-author' },
      });

      expect(element.metadata.modified).not.toBe('2020-01-01T00:00:00.000Z');
      expect(element.metadata.modified).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('should preserve existing description and tags when present', async () => {
      const element = createMockElement(TEST_SKILL_NAME, {
        description: 'Existing description',
        tags: ['tag1', 'tag2'],
      });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { author: 'new-author' },
      });

      expect(element.metadata.description).toBe('Existing description');
      expect(element.metadata.tags).toEqual(['tag1', 'tag2']);
    });
  });

  describe('version handling', () => {
    it('should auto-increment version when editing metadata without explicit version', async () => {
      const element = createMockElement(TEST_SKILL_NAME, { version: '1.0.0' });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { description: 'Updated description' },
      });

      expect(result.content[0].text).toContain('✅');
      expect(mockContext.skillManager.replaceEditedElement).toHaveBeenCalled();
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.version).toBe('1.0.1');
      expect(saved.metadata.version).toBe('1.0.1');
    });

    it('should accept explicit version updates without auto-incrementing', async () => {
      const element = createMockElement(TEST_SKILL_NAME, { version: '1.0.0' });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { version: '2.0.0' },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.version).toBe('2.0.0');
      expect(saved.metadata.version).toBe('2.0.0');
    });

    it('should reject invalid version format', async () => {
      const element = createMockElement(TEST_SKILL_NAME, { version: '1.0.0' });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { version: 'not-a-version' },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain('Invalid version format');
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should reject non-string versions instead of stringifying them', async () => {
      const element = createMockElement(TEST_SKILL_NAME, { version: '1.0.0' });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { version: { major: 2 } },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain("expects string or number, got object");
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should handle pre-release version auto-increment', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      element.version = '1.0.0-beta.1';
      element.metadata.version = '1.0.0-beta.1';
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { description: 'Updated' },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.version).toBe('1.0.0-beta.2');
    });
  });

  describe('value type handling', () => {
    it('should handle string values', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { description: 'string value' },
      });

      expect(result.content[0].text).toContain('✅');
    });

    it('should handle number values', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { metadata: { priority: 42 } },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.priority).toBe(42);
    });

    it('should handle boolean values', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { metadata: { enabled: true } },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.enabled).toBe(true);
    });

    it('should handle array values', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { tags: ['tag1', 'tag2'] },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.tags).toEqual(['tag1', 'tag2']);
    });

    it('should handle object values', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { metadata: { config: { setting1: 'value1', setting2: 'value2' } } },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.config).toEqual({ setting1: 'value1', setting2: 'value2' });
    });
  });

  describe('error handling', () => {
    it('should handle manager.find errors gracefully', async () => {
      mockContext.skillManager.findByName = jest.fn().mockRejectedValue(new Error('Find failed'));

      await expect(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { description: 'test' },
      })).rejects.toThrow('Find failed');
    });

    it('should handle manager.replaceEditedElement errors gracefully', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);
      mockContext.skillManager.replaceEditedElement = jest.fn().mockRejectedValue(new Error('Save failed'));

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { description: 'test' },
      });

      expect(result.content[0].text).toContain('❌ Failed to save element');
      expect(result.content[0].text).toContain('Save failed');
    });
  });

  describe('successful edits', () => {
    it('should edit skill successfully', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { description: 'Updated description' },
      });

      expect(mockContext.skillManager.findByName).toHaveBeenCalled();
      expect(mockContext.skillManager.replaceEditedElement).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅');
      expect(result.content[0].text).toContain(TEST_SKILL_NAME);
    });

    it('should edit template successfully', async () => {
      const element = createMockElement(TEST_TEMPLATE_NAME);
      mockContext.templateManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_TEMPLATE_NAME,
        type: ElementType.TEMPLATE,
        input: { description: 'Updated' },
      });

      expect(mockContext.templateManager.replaceEditedElement).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅');
    });

    it('should edit agent successfully', async () => {
      const element = createMockElement(TEST_AGENT_NAME);
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_AGENT_NAME,
        type: ElementType.AGENT,
        input: { description: 'Updated' },
      });

      expect(mockContext.agentManager.replaceEditedElement).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅');
    });

    it('should edit memory successfully', async () => {
      const element = createMockElement(TEST_MEMORY_NAME);
      mockContext.memoryManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_MEMORY_NAME,
        type: ElementType.MEMORY,
        input: { description: 'Updated' },
      });

      expect(mockContext.memoryManager.replaceEditedElement).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅');
    });
  });

  describe('captured storage reference', () => {
    it('passes the captured skill target to the base writer', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { description: 'Updated' },
      });

      expect(mockContext.skillManager.replaceEditedElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ element, path: 'stored-reference.md' })
      );
    });

    it('passes the captured memory target to the base writer', async () => {
      const element = createMockElement(TEST_MEMORY_NAME);
      mockContext.memoryManager.findByName = jest.fn().mockResolvedValue(element);

      await editElement(mockContext, {
        name: TEST_MEMORY_NAME,
        type: ElementType.MEMORY,
        input: { description: 'Updated' },
      });

      expect(mockContext.memoryManager.replaceEditedElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ element, path: 'stored-reference.md' })
      );
    });

    it('uses the captured path without deriving it from the display name', async () => {
      const element = createMockElement('Test Skill With Spaces!');
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      await editElement(mockContext, {
        name: 'Test Skill With Spaces!',
        type: ElementType.SKILL,
        input: { description: 'Updated' },
      });

      expect(mockContext.skillManager.replaceEditedElement).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ element, path: 'stored-reference.md' })
      );
    });
  });

  // Issue #585: Agent content editing / Issue #602 resolved: dual-field (instructions + content)
  describe('agent content editing', () => {
    const createMockAgent = (name: string, instructions?: string) => ({
      metadata: { name, version: '1.0.0' },
      version: '1.0.0',
      instructions: instructions || '',
      content: '',
      extensions: { instructions: instructions || '' },
      validate: () => ({ valid: true }),
    });

    it('should update agent reference material via content field', async () => {
      const agent = createMockAgent(TEST_AGENT_NAME, 'old instructions');
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(agent);

      const result = await editElement(mockContext, {
        name: TEST_AGENT_NAME,
        type: ElementType.AGENT,
        input: { content: 'new reference material' },
      });

      expect(result.content[0].text).toContain('✅');
      expect(result.content[0].text).not.toContain('Unknown property');
      const saved = (mockContext.agentManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.content).toBe('new reference material');
      // extensions.instructions should remain unchanged (content doesn't affect it)
      expect(saved.extensions.instructions).toBe('old instructions');
    });

    // Issue #602 resolved: 'instructions' is a first-class field for behavioral directives
    it('should accept instructions field in edit input and update extensions', async () => {
      const agent = createMockAgent(TEST_AGENT_NAME, 'old instructions');
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(agent);

      const result = await editElement(mockContext, {
        name: TEST_AGENT_NAME,
        type: ElementType.AGENT,
        input: { instructions: 'updated behavioral protocol' },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.agentManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.instructions).toBe('updated behavioral protocol');
      expect(saved.extensions.instructions).toBe('updated behavioral protocol');
    });

    it('should accept instructions field combined with other fields', async () => {
      const agent = createMockAgent(TEST_AGENT_NAME, 'old instructions');
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(agent);

      const result = await editElement(mockContext, {
        name: TEST_AGENT_NAME,
        type: ElementType.AGENT,
        input: {
          description: 'Updated description',
          instructions: 'updated instructions',
        },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.agentManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.instructions).toBe('updated instructions');
      expect(saved.extensions.instructions).toBe('updated instructions');
    });

    it('should initialize extensions object if not present', async () => {
      const agent = {
        metadata: { name: TEST_AGENT_NAME, version: '1.0.0' },
        version: '1.0.0',
        instructions: '',
        content: '',
        validate: () => ({ valid: true }),
      };
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(agent);

      const result = await editElement(mockContext, {
        name: TEST_AGENT_NAME,
        type: ElementType.AGENT,
        input: { instructions: 'new instructions' },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.agentManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.instructions).toBe('new instructions');
      expect(saved.extensions.instructions).toBe('new instructions');
    });

    it('should not affect non-agent content fields (skills still work)', async () => {
      const skill = {
        metadata: { name: TEST_SKILL_NAME, version: '1.0.0' },
        version: '1.0.0',
        content: 'old content',
        validate: () => ({ valid: true }),
      };
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(skill);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { description: 'Updated' },
      });

      expect(result.content[0].text).toContain('✅');
      // Skill content should not be affected by agent-specific handling
    });
  });

  // Issue #565: Type-specific metadata field routing
  describe('type-specific metadata routing', () => {
    it('should route agent goal field to metadata (not silently dropped)', async () => {
      const agent = {
        metadata: { name: TEST_AGENT_NAME, version: '1.0.0' },
        version: '1.0.0',
        instructions: '',
        content: '',
        extensions: { instructions: '' },
        validate: () => ({ valid: true }),
      };
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(agent);

      const result = await editElement(mockContext, {
        name: TEST_AGENT_NAME,
        type: ElementType.AGENT,
        input: { goal: { template: 'Complete: {task}', parameters: [{ name: 'task', type: 'string', required: true }] } },
      });

      expect(result.content[0].text).toContain('✅');
      expect(result.content[0].text).not.toContain('Unrecognized Field');
      const saved = (mockContext.agentManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.goal).toEqual({ template: 'Complete: {task}', parameters: [{ name: 'task', type: 'string', required: true }] });
    });

    it('should route agent activates field to metadata (Issue #724: object, not array)', async () => {
      const agent = {
        metadata: { name: TEST_AGENT_NAME, version: '1.0.0' },
        version: '1.0.0',
        instructions: '',
        content: '',
        extensions: { instructions: '' },
        validate: () => ({ valid: true }),
      };
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(agent);

      const activatesObj = { skills: ['skill-a', 'skill-b'], personas: ['dev'] };
      const result = await editElement(mockContext, {
        name: TEST_AGENT_NAME,
        type: ElementType.AGENT,
        input: { activates: activatesObj },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.agentManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.activates).toEqual(activatesObj);
    });

    it('should route agent autonomy and resilience to metadata', async () => {
      const agent = {
        metadata: { name: TEST_AGENT_NAME, version: '1.0.0' },
        version: '1.0.0',
        instructions: '',
        content: '',
        extensions: { instructions: '' },
        validate: () => ({ valid: true }),
      };
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(agent);

      const result = await editElement(mockContext, {
        name: TEST_AGENT_NAME,
        type: ElementType.AGENT,
        input: {
          autonomy: { maxTurns: 10 },
          resilience: { retryPolicy: 'exponential' },
        },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.agentManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.autonomy).toEqual({ maxTurns: 10 });
      expect(saved.metadata.resilience).toEqual({ retryPolicy: 'exponential' });
    });

    it('should route skill domains field to metadata', async () => {
      const skill = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(skill);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { domains: ['coding', 'review'] },
      });

      expect(result.content[0].text).toContain('✅');
      expect(result.content[0].text).not.toContain('Unrecognized Field');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.domains).toEqual(['coding', 'review']);
    });

    it('should route skill category field to metadata', async () => {
      const skill = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(skill);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { category: 'development' },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.category).toBe('development');
    });

    it('should route template variables field to metadata', async () => {
      const template = createMockElement(TEST_TEMPLATE_NAME);
      mockContext.templateManager.findByName = jest.fn().mockResolvedValue(template);

      const result = await editElement(mockContext, {
        name: TEST_TEMPLATE_NAME,
        type: ElementType.TEMPLATE,
        input: { variables: ['title', 'body'] },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.templateManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.variables).toEqual(['title', 'body']);
    });

    it('should produce warning for truly unknown fields', async () => {
      const skill = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(skill);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { nonexistent_field_xyz: 'some value' },
      });

      expect(result.content[0].text).toContain('✅');
      expect(result.content[0].text).toContain('Unrecognized Field');
      expect(result.content[0].text).toContain('nonexistent_field_xyz');
      expect(result.content[0].text).toContain('may not persist');
    });

    it('should still use special route for instructions (no regression)', async () => {
      const agent = {
        metadata: { name: TEST_AGENT_NAME, version: '1.0.0' },
        version: '1.0.0',
        instructions: 'old',
        content: '',
        extensions: { instructions: 'old' },
        validate: () => ({ valid: true }),
      };
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(agent);

      const result = await editElement(mockContext, {
        name: TEST_AGENT_NAME,
        type: ElementType.AGENT,
        input: { instructions: 'new behavioral directives' },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.agentManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      // instructions should be set directly on element, not routed to metadata
      expect(saved.instructions).toBe('new behavioral directives');
      expect(saved.extensions.instructions).toBe('new behavioral directives');
    });

    it('should still use special route for content (no regression)', async () => {
      const skill = {
        metadata: { name: TEST_SKILL_NAME, version: '1.0.0' },
        version: '1.0.0',
        content: 'old content',
        validate: () => ({ valid: true }),
      };
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(skill);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { content: 'new reference material' },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.content).toBe('new reference material');
    });
  });

  // Issue #662: Field type validation
  describe('field type validation', () => {
    it('should reject dict where array is expected (tags)', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { tags: { key: 'value' } },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain('Field type validation failed');
      expect(result.content[0].text).toContain("'tags'");
      expect(result.content[0].text).toContain('array');
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should reject string where array is expected (triggers)', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { triggers: 'not-an-array' },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain("'triggers'");
      expect(result.content[0].text).toContain('array');
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should reject array where object is expected (gatekeeper)', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { gatekeeper: ['not', 'an', 'object'] },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain("'gatekeeper'");
      expect(result.content[0].text).toContain('object');
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should reject top-level externalRestrictions during edit', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: {
          externalRestrictions: {
            description: 'misnested',
            denyPatterns: ['Bash:rm *'],
          },
        } as any,
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain('Gatekeeper policy validation failed');
      expect(result.content[0].text).toContain('externalRestrictions must be nested');
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should reject metadata gatekeeper without externalRestrictions description during edit', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: {
          metadata: {
            gatekeeper: {
              externalRestrictions: {
                denyPatterns: ['Bash:rm *'],
              },
            },
          },
        },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain('externalRestrictions.description is required');
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should allow top-level metadata descriptions beyond the generic metadata field limit', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const substantiveDescription = 'a'.repeat(SECURITY_LIMITS.MAX_METADATA_FIELD_LENGTH + 1);
      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: {
          metadata: {
            description: substantiveDescription,
          },
        },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.description).toBe(substantiveDescription);
    });

    it('should reject top-level metadata descriptions that consume reserved frontmatter overhead', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const oversizedDescription = 'a'.repeat(SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH + 1);
      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: {
          metadata: {
            description: oversizedDescription,
          },
        },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain('Description length validation failed');
      expect(result.content[0].text).toContain('input.metadata.description');
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should reject nested descriptions that collectively exceed the frontmatter budget', async () => {
      const element = createMockElement(TEST_TEMPLATE_NAME);
      mockContext.templateManager.findByName = jest.fn().mockResolvedValue(element);
      const descriptionPart = 'a'.repeat(Math.floor(SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH / 2) + 1);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_TEMPLATE_NAME,
        type: ElementType.TEMPLATE,
        input: {
          description: descriptionPart,
          metadata: {
            variables: [{ name: 'topic', description: descriptionPart }],
          },
        },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain('aggregate frontmatter description budget');
      expect(mockContext.templateManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should include existing descriptions in the aggregate frontmatter budget', async () => {
      const descriptionPart = 'a'.repeat(Math.floor(SECURITY_LIMITS.MAX_DESCRIPTION_LENGTH / 2) + 1);
      const element = createMockElement(TEST_TEMPLATE_NAME, { description: descriptionPart });
      mockContext.templateManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_TEMPLATE_NAME,
        type: ElementType.TEMPLATE,
        input: {
          metadata: {
            variables: [{ name: 'topic', description: descriptionPart }],
          },
        },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain('element.metadata description fields total');
      expect(mockContext.templateManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should format empty metadata keys without doubled path separators', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const oversizedDescription = 'a'.repeat(SECURITY_LIMITS.MAX_DOCUMENTATION_FIELD_LENGTH + 1);
      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: {
          metadata: {
            '': {
              description: oversizedDescription,
            },
          },
        },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain('input.metadata[""].description');
      expect(result.content[0].text).not.toContain('input.metadata..description');
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should allow nested documentation descriptions beyond the generic metadata field limit during edit', async () => {
      const element = createMockElement(TEST_TEMPLATE_NAME, {
        variables: [
          {
            name: 'topic',
            type: 'string',
            description: 'Short description',
          },
        ],
      });
      mockContext.templateManager.findByName = jest.fn().mockResolvedValue(element);
      const longDescription = 'Detailed variable documentation '.repeat(40).trim();

      const result = await editElement(mockContext, {
        name: TEST_TEMPLATE_NAME,
        type: ElementType.TEMPLATE,
        input: {
          metadata: {
            variables: [
              {
                name: 'topic',
                type: 'string',
                description: longDescription,
              },
            ],
          },
        },
      });

      expect(longDescription.length).toBeGreaterThan(SECURITY_LIMITS.MAX_METADATA_FIELD_LENGTH);
      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.templateManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      expect(saved.metadata.variables[0].description).toBe(longDescription);
    });

    it('should reject number where string is expected (description)', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { description: 42 },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain("'description'");
      expect(result.content[0].text).toContain('string');
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should reject string where number is expected (priority)', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { priority: 'high' },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain("'priority'");
      expect(result.content[0].text).toContain('number');
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should report multiple type errors in a single response', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: {
          tags: 'not-array',
          description: 123,
          gatekeeper: ['not-object'],
        },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain("'tags'");
      expect(result.content[0].text).toContain("'description'");
      expect(result.content[0].text).toContain("'gatekeeper'");
      expect(mockContext.skillManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should skip element-type-scoped rules for non-matching types', async () => {
      // goal is agent-only; should not reject for skills
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { goal: 'some string value' },
      });

      // Should NOT fail field type validation (goal rule only applies to agents)
      expect(result.content[0].text).toContain('✅');
    });

    it('should enforce element-type-scoped rules for matching types', async () => {
      const agent = {
        metadata: { name: TEST_AGENT_NAME, version: '1.0.0' },
        version: '1.0.0',
        instructions: '',
        content: '',
        extensions: { instructions: '' },
        validate: () => ({ valid: true }),
      };
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue(agent);

      const result = await expectRequestRefusal(editElement(mockContext, {
        name: TEST_AGENT_NAME,
        type: ElementType.AGENT,
        input: { goal: 42 },
      }));

      expect(result.content[0].text).toContain('❌');
      expect(result.content[0].text).toContain("'goal'");
      expect(result.content[0].text).toContain('object');
      expect(mockContext.agentManager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should allow null/undefined values (skip validation)', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { tags: null, description: 'Valid string' },
      });

      // null is skipped; description is valid — should succeed
      expect(result.content[0].text).toContain('✅');
    });

    it('should allow unknown fields to pass type validation (caught later)', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { custom_field: { nested: true } },
      });

      // Unknown fields skip type validation — caught by unknown property detection
      expect(result.content[0].text).toContain('✅');
      expect(result.content[0].text).toContain('Unrecognized Field');
    });

    it.each([
      ['string', '2.0.0'],
      ['number', 2],
    ])('should accept version as %s', async (_label, version) => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: { version },
      });
      expect(result.content[0].text).toContain('✅');
    });
  });

  describe('read-only fields', () => {
    it('should skip read-only fields like id', async () => {
      const element = createMockElement(TEST_SKILL_NAME);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(element);

      const result = await editElement(mockContext, {
        name: TEST_SKILL_NAME,
        type: ElementType.SKILL,
        input: {
          id: 'new-id',  // This should be skipped
          description: 'Updated'
        },
      });

      expect(result.content[0].text).toContain('✅');
      const saved = (mockContext.skillManager.replaceEditedElement as jest.Mock).mock.calls[0][0];
      // id should not be changed
      expect(saved.metadata.id).not.toBe('new-id');
    });
  });
});

/** Keep message coverage while asserting the actual typed rejection. */
async function expectRequestRefusal(operation: Promise<unknown>) {
  const refusal = await operation.then(() => undefined, (cause: unknown) => cause);
  expect(refusal).toBeInstanceOf(ElementRequestValidationError);
  expect(refusal).toMatchObject({code:'element_request_invalid', issues:expect.any(Array)});
  const error = refusal as ElementRequestValidationError;
  return {content:[{text: '❌ '+error.errors.join('\n')}]};
}
