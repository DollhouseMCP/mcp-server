import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const { validateElement } = await import('../../../../src/handlers/element-crud/validateElement.js');
const { ElementType } = await import('../../../../src/portfolio/PortfolioManager.js');
import type { ElementCrudContext } from '../../../../src/handlers/element-crud/types.js';

describe('validateElement helper', () => {
  let mockContext: ElementCrudContext;
  let mockValidator: { validateMetadata: jest.Mock };

  beforeEach(() => {
    mockValidator = {
      validateMetadata: jest.fn().mockResolvedValue({
        isValid: true,
        errors: [],
        warnings: [],
        suggestions: []
      })
    };

    mockContext = {
      skillManager: {
        findByName: jest.fn().mockResolvedValue(null),
      },
      templateManager: {
        findByName: jest.fn().mockResolvedValue(null),
      },
      agentManager: {
        findByName: jest.fn().mockResolvedValue(null),
      },
      memoryManager: {
        findByName: jest.fn().mockResolvedValue(null),
      },
      ensembleManager: {
        findByName: jest.fn().mockResolvedValue(null),
      },
      personaManager: {
        findByName: jest.fn().mockResolvedValue(null),
      },
      validationRegistry: {
        getValidator: jest.fn().mockReturnValue(mockValidator),
      },
      ensureInitialized: jest.fn().mockResolvedValue(undefined),
      getPersonaIndicator: jest.fn().mockReturnValue('>> '),
    } as any;
    mockContext.getManagerForType = (type: string) => ({
      [ElementType.PERSONA]: mockContext.personaManager, [ElementType.SKILL]: mockContext.skillManager,
      [ElementType.TEMPLATE]: mockContext.templateManager, [ElementType.AGENT]: mockContext.agentManager,
      [ElementType.MEMORY]: mockContext.memoryManager, [ElementType.ENSEMBLE]: mockContext.ensembleManager,
    } as Record<string, unknown>)[type];
  });

  describe('ensemble wiring', () => {
    const member = (element_name: string, element_type: string, role: string, priority: number, activation = 'always') =>
      ({ element_name, element_type, role, priority, activation });
    function setMembers(elements: (ReturnType<typeof member> & { dependencies?: string[] })[], description = 'Start with setup') {
      mockContext.ensembleManager.findByName = jest.fn().mockResolvedValue({
        metadata: {
          name: 'team', description, elements,
          activationStrategy: 'sequential', conflictResolution: 'last-write',
        },
        validate: () => ({ valid: true }),
      });
    }
    const review = async (strict = false, blockedTypes?: ReadonlySet<string>) =>
      (await validateElement(mockContext, { name: 'team', type: 'ensemble', strict }, { blockedTypes })).content[0].text;

    it('escalates descending last-write and persona collisions only in strict mode', async () => {
      setMembers([member('author', 'persona', 'primary', 100), member('critic', 'personas', 'monitor', 98)]);
      mockContext.personaManager.findByName = jest.fn().mockResolvedValue({ instructions: 'Check results.' });
      const standard = await review();
      expect(standard).toContain('Status: Valid');
      expect(standard).toContain('priority inversion');
      expect(standard).toContain('conflictResolution: priority');
      expect(standard).toContain('conditional activation');
      expect(await review(true)).toContain('Errors (2)');
    });

    it('allows a higher-priority core that runs after its support dependency', async () => {
      setMembers([{ ...member('core', 'skill', 'core', 90), dependencies: ['support'] },
        member('support', 'skill', 'support', 50)]);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({ instructions: 'Check results.' });
      expect(await review(true)).toContain('Status: Valid');
    });

    it('detects descending priorities introduced by dependency order', async () => {
      setMembers([{ ...member('support', 'skill', 'support', 50), dependencies: ['core'] },
        member('core', 'skill', 'core', 90)]);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({ instructions: 'Check results.' });
      expect(await review()).toContain('priority inversion');
    });

    it('identifies lower-priority core and entry skills', async () => {
      setMembers([member('setup', 'skill', 'core', 50), member('check', 'skill', 'support', 51)]);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({ instructions: 'Check results.' });
      const report = await review();
      expect(report).toContain("outranks core member 'setup'");
      expect(report).toContain("Entry skill 'setup'");
      expect(report).not.toContain('priority inversion');
    });

    it.each([
      ['Start with the setup skill', true],
      ['Entry point: SETUP before check.', true],
      ['Begin with check before setup.', false],
      ['Start with pre-setup. Use setup later.', false],
    ])('matches the first declared skill in the entry clause "%s"', async (description, warns) => {
      setMembers([member('check', 'skill', 'core', 90), member('setup', 'skill', 'support', 50)], description);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({ instructions: 'Check results.' });
      expect((await review()).includes("Entry skill 'setup'")).toBe(warns);
    });

    it('compares the entry skill with finite priorities even when another priority is NaN', async () => {
      setMembers([member('setup', 'skill', 'core', 50), member('invalid', 'skill', 'monitor', Number.NaN),
        member('check', 'skill', 'monitor', 51)]);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({ instructions: 'Check results.' });
      expect(await review()).toContain("Entry skill 'setup'");
    });

    it('skips the entry comparison when no skill has a finite priority', async () => {
      setMembers([member('setup', 'skill', 'core', Number.NEGATIVE_INFINITY), member('check', 'skill', 'monitor', Number.POSITIVE_INFINITY)]);
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({ instructions: 'Check results.' });
      expect(await review()).not.toContain('Entry skill');
    });

    it('checks memory and nested ensemble references without requiring instructions', async () => {
      setMembers([member('notes', 'memory', 'support', 50), member('nested', 'ensemble', 'support', 50),
        member('empty', 'skill', 'core', 50)]);
      mockContext.memoryManager.findByName = jest.fn().mockResolvedValue({ entries: [] });
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({ instructions: '' });
      const report = await review();
      expect(mockContext.memoryManager.findByName).toHaveBeenCalledWith('notes');
      expect(mockContext.ensembleManager.findByName).toHaveBeenCalledWith('nested');
      expect(report).not.toContain('Empty instructions for memory');
      expect(report).not.toContain('Empty instructions for ensemble');
      expect(report).toContain("Empty instructions for skill 'empty'");
    });

    it('isolates unreadable, missing, and empty members without exposing internal errors', async () => {
      setMembers([member('unknown', 'skill', 'primary', 10), member('absent', 'skill', 'support', 10),
        member('empty', 'persona', 'primary', 10), member('observer', 'persona', 'monitor', 10, 'conditional')]);
      mockContext.skillManager.findByName = jest.fn().mockRejectedValueOnce(new Error('confidential')).mockResolvedValue(undefined);
      mockContext.personaManager.findByName = jest.fn()
        .mockResolvedValueOnce({ type: ElementType.PERSONA, instructions: '  ', content: 'Reference material.' })
        .mockResolvedValue({ instructions: 'Read.' });
      const report = await review();
      expect(report).toContain('Status: Invalid');
      expect(report).toContain("Could not resolve member skill 'unknown'");
      expect(report).toContain("Missing member skill 'absent'");
      expect(report).toContain("Empty instructions for persona 'empty'");
      expect(report).not.toMatch(/confidential|priority inversion|always-active/);
      expect(mockContext.personaManager.findByName).toHaveBeenCalledWith('observer');
    });

    it('never reads a scope-blocked member', async () => {
      setMembers([member('restricted', 'skills', 'core', 60)]);
      expect(await review(false, new Set(['skill']))).toContain('Scope policy prevents checking');
      expect(mockContext.skillManager.findByName).not.toHaveBeenCalled();
    });
  });

  describe('type validation', () => {
    it('should return error for invalid element type', async () => {
      const result = await validateElement(mockContext, {
        name: 'test',
        type: 'invalid-type',
      });

      expect(result.content[0].text).toContain('❌ Invalid element type');
      expect(result.content[0].text).toContain('invalid-type');
    });

    it('should accept valid element type: skills', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'test-skill' },
        validate: jest.fn().mockReturnValue({ valid: true, errors: [], warnings: [] }),
      });

      const result = await validateElement(mockContext, {
        name: 'test-skill',
        type: ElementType.SKILL,
      });

      expect(mockContext.skillManager.findByName).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅ Status: Valid');
    });

    it('should accept valid element type: templates', async () => {
      mockContext.templateManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'test-template' },
        validate: jest.fn().mockReturnValue({ valid: true, errors: [], warnings: [] }),
      });

      const result = await validateElement(mockContext, {
        name: 'test-template',
        type: ElementType.TEMPLATE,
      });

      expect(mockContext.templateManager.findByName).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅ Status: Valid');
    });

    it('should accept valid element type: agents', async () => {
      mockContext.agentManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'test-agent' },
        validate: jest.fn().mockReturnValue({ valid: true, errors: [], warnings: [] }),
      });

      const result = await validateElement(mockContext, {
        name: 'test-agent',
        type: ElementType.AGENT,
      });

      expect(mockContext.agentManager.findByName).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅ Status: Valid');
    });

    it('should accept valid element type: memories', async () => {
      mockContext.memoryManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'test-memory' },
        validate: jest.fn().mockReturnValue({ valid: true, errors: [], warnings: [] }),
      });

      const result = await validateElement(mockContext, {
        name: 'test-memory',
        type: ElementType.MEMORY,
      });

      expect(mockContext.memoryManager.findByName).toHaveBeenCalled();
      expect(result.content[0].text).toContain('✅ Status: Valid');
    });

    // FIX: Issue #281 - Persona now uses standard validation flow like other element types
    it('should validate persona using standard flow', async () => {
      mockContext.personaManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'Test Persona' },
        validate: jest.fn().mockReturnValue({ valid: true, errors: [], warnings: [] }),
      });

      const result = await validateElement(mockContext, {
        name: 'Test Persona',
        type: ElementType.PERSONA,
      });

      expect(mockContext.personaManager.findByName).toHaveBeenCalled();
      expect(result.content[0].text).toContain('🔍 Validation Report');
      expect(result.content[0].text).toContain('Test Persona');
      expect(result.content[0].text).toContain('✅ Status: Valid');
    });
  });

  describe('element not found', () => {
    // Issue #275: Now throws error instead of returning error content
    it('should throw ElementNotFoundError when skill not found', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue(null);

      await expect(validateElement(mockContext, {
        name: 'missing-skill',
        type: ElementType.SKILL,
      })).rejects.toThrow('skill \'missing-skill\' not found');
    });

    // Issue #275: Now throws error instead of returning error content
    it('should throw ElementNotFoundError when template not found', async () => {
      mockContext.templateManager.findByName = jest.fn().mockResolvedValue(null);

      await expect(validateElement(mockContext, {
        name: 'missing-template',
        type: ElementType.TEMPLATE,
      })).rejects.toThrow('template \'missing-template\' not found');
    });
  });

  describe('validation reports - valid elements', () => {
    it('should generate valid report for element with no issues', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'test-skill' },
        validate: jest.fn().mockReturnValue({
          valid: true,
          errors: [],
          warnings: [],
          suggestions: [],
        }),
      });

      const result = await validateElement(mockContext, {
        name: 'test-skill',
        type: ElementType.SKILL,
      });

      expect(result.content[0].text).toContain('🔍 Validation Report');
      expect(result.content[0].text).toContain('test-skill');
      expect(result.content[0].text).toContain('✅ Status: Valid');
    });
  });

  describe('validation reports - invalid elements', () => {
    it('should show errors in validation report', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'bad-skill' },
        validate: jest.fn().mockReturnValue({
          valid: false,
          errors: [
            { field: 'metadata.name', message: 'Name is required', fix: 'Add a name field' },
            { field: 'metadata.description', message: 'Description too short' },
          ],
          warnings: [],
        }),
      });

      const result = await validateElement(mockContext, {
        name: 'bad-skill',
        type: ElementType.SKILL,
      });

      expect(result.content[0].text).toContain('❌ Status: Invalid');
      expect(result.content[0].text).toContain('❌ Errors (2)');
      expect(result.content[0].text).toContain('metadata.name: Name is required');
      expect(result.content[0].text).toContain('💡 Fix: Add a name field');
      expect(result.content[0].text).toContain('metadata.description: Description too short');
    });

    it('should show warnings in validation report', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'warned-skill' },
        validate: jest.fn().mockReturnValue({
          valid: true,
          errors: [],
          warnings: [
            { field: 'metadata.keywords', message: 'No keywords provided', suggestion: 'Add relevant keywords' },
            { field: 'metadata.version', message: 'Version not specified' },
          ],
        }),
      });

      const result = await validateElement(mockContext, {
        name: 'warned-skill',
        type: ElementType.SKILL,
      });

      expect(result.content[0].text).toContain('⚠️  Warnings (2)');
      expect(result.content[0].text).toContain('metadata.keywords: No keywords provided');
      expect(result.content[0].text).toContain('💡 Suggestion: Add relevant keywords');
      expect(result.content[0].text).toContain('metadata.version: Version not specified');
    });

    it('should show suggestions in validation report', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'improvable-skill' },
        validate: jest.fn().mockReturnValue({
          valid: true,
          errors: [],
          warnings: [],
          suggestions: [
            'Consider adding examples to documentation',
            'Add unit tests for better coverage',
          ],
        }),
      });

      const result = await validateElement(mockContext, {
        name: 'improvable-skill',
        type: ElementType.SKILL,
      });

      expect(result.content[0].text).toContain('💡 Suggestions:');
      expect(result.content[0].text).toContain('Consider adding examples to documentation');
      expect(result.content[0].text).toContain('Add unit tests for better coverage');
    });

    it('should show combined errors, warnings, and suggestions', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'complex-skill' },
        validate: jest.fn().mockReturnValue({
          valid: false,
          errors: [
            { field: 'content', message: 'Content is empty', fix: 'Add implementation' },
          ],
          warnings: [
            { field: 'metadata.author', message: 'Author not specified' },
          ],
          suggestions: [
            'Add more documentation',
          ],
        }),
      });

      const result = await validateElement(mockContext, {
        name: 'complex-skill',
        type: ElementType.SKILL,
      });

      expect(result.content[0].text).toContain('❌ Status: Invalid');
      expect(result.content[0].text).toContain('❌ Errors (1)');
      expect(result.content[0].text).toContain('⚠️  Warnings (1)');
      expect(result.content[0].text).toContain('💡 Suggestions:');
    });
  });

  describe('strict mode', () => {
    it('should show strict mode indicator when enabled', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'test-skill' },
        validate: jest.fn().mockReturnValue({
          valid: true,
          errors: [],
          warnings: [],
        }),
      });

      const result = await validateElement(mockContext, {
        name: 'test-skill',
        type: ElementType.SKILL,
        strict: true,
      });

      expect(result.content[0].text).toContain('📋 Strict Mode: Additional quality checks applied');
    });

    it('should not show strict mode indicator when disabled', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'test-skill' },
        validate: jest.fn().mockReturnValue({
          valid: true,
          errors: [],
          warnings: [],
        }),
      });

      const result = await validateElement(mockContext, {
        name: 'test-skill',
        type: ElementType.SKILL,
        strict: false,
      });

      expect(result.content[0].text).not.toContain('Strict Mode');
    });

    it('should default to non-strict mode', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'test-skill' },
        validate: jest.fn().mockReturnValue({
          valid: true,
          errors: [],
          warnings: [],
        }),
      });

      const result = await validateElement(mockContext, {
        name: 'test-skill',
        type: ElementType.SKILL,
      });

      expect(result.content[0].text).not.toContain('Strict Mode');
    });
  });

  describe('element finding', () => {
    it('should find element by exact name match', async () => {
      const findCallback = jest.fn();
      mockContext.skillManager.findByName = jest.fn().mockImplementation((cb) => {
        findCallback.mockImplementation(cb);
        const element = { metadata: { name: 'exact-match' }, validate: jest.fn().mockReturnValue({ valid: true, errors: [], warnings: [] }) };
        return findCallback(element) ? element : null;
      });

      await validateElement(mockContext, {
        name: 'exact-match',
        type: ElementType.SKILL,
      });

      expect(mockContext.skillManager.findByName).toHaveBeenCalled();
    });
  });

  describe('initialization', () => {
    it('should call ensureInitialized', async () => {
      mockContext.skillManager.findByName = jest.fn().mockResolvedValue({
        metadata: { name: 'test' },
        validate: jest.fn().mockReturnValue({ valid: true, errors: [], warnings: [] }),
      });

      await validateElement(mockContext, {
        name: 'test',
        type: ElementType.SKILL,
      });

      expect(mockContext.ensureInitialized).toHaveBeenCalled();
    });
  });
});
