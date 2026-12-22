import { ElementRequestValidationError, refusedElementContent } from '../../../../src/services/validation/ElementRequestValidationError.js';
import { ElementType } from '../../../../src/portfolio/types.js';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const { upgradeElement } = await import('../../../../src/handlers/element-crud/upgradeElement.js');
import type { ElementCrudContext } from '../../../../src/handlers/element-crud/types.js';

/**
 * Helper to extract text from MCP response format
 */
function getText(result: any): string {
  return result?.content?.[0]?.text || '';
}

describe('upgradeElement helper', () => {
  let mockContext: ElementCrudContext;

  // Factory for mock elements with v1 or v2 format
  function makeElement(opts: {
    name?: string;
    instructions?: string;
    content?: string;
    filename?: string;
  }) {
    return {
      metadata: { name: opts.name || 'test-element' },
      instructions: opts.instructions || '',
      content: opts.content || '',
      filename: opts.filename || 'test-element.md',
    };
  }

  function makeManager(element: any = null) {
    return {
      findForUpdate: jest.fn().mockResolvedValue(element ? { element, path: element.filename || 'stored-reference.md', options: {}, observed: { name: element.metadata.name } } : undefined),
      list: jest.fn().mockResolvedValue(element ? [element] : []),
      findByName: jest.fn().mockResolvedValue(element),
      load: jest.fn().mockResolvedValue(element),
      validateEditRequest: jest.fn().mockResolvedValue({ isValid: true, errors: [], warnings: [] }),
        replaceEditedElement: jest.fn().mockResolvedValue(undefined),
    };
  }

  beforeEach(() => {
    mockContext = {
      skillManager: makeManager(),
      templateManager: makeManager(),
      agentManager: makeManager(),
      memoryManager: makeManager(),
      personaManager: makeManager(),
      ensembleManager: makeManager(),
      ensureInitialized: jest.fn().mockResolvedValue(undefined),
      getPersonaIndicator: jest.fn().mockReturnValue(''),
    } as any;
    mockContext.getManagerForType = (type: string) => ({
      [ElementType.PERSONA]: mockContext.personaManager, [ElementType.SKILL]: mockContext.skillManager,
      [ElementType.TEMPLATE]: mockContext.templateManager, [ElementType.AGENT]: mockContext.agentManager,
      [ElementType.MEMORY]: mockContext.memoryManager, [ElementType.ENSEMBLE]: mockContext.ensembleManager,
    } as Record<string, unknown>)[type];
  });

  it('preserves a loader refusal as a typed request error on upgrade', async () => {
    const manager = makeManager(makeElement({instructions: 'Old instructions'}));
    mockContext.skillManager = manager as any;
    const refusal = refusedElementContent({reason: 'definition_unreadable', path: 'content', message: 'Cannot reload'});
    manager.replaceEditedElement.mockRejectedValueOnce(refusal);
    const result = upgradeElement(mockContext, {name: 'test-element', type: 'skills', instructions_override: 'Updated'});
    await expect(result).rejects.toBeInstanceOf(ElementRequestValidationError);
    await expect(result).rejects.toMatchObject({code: 'element_request_invalid', issues: refusal.issues});
  });

  it('clears a v1 override with an explicitly checked empty string', async () => {
    const element = makeElement({instructions: 'Old instructions'});
    const manager = makeManager(element);
    mockContext.skillManager = manager as any;
    const result = await upgradeElement(mockContext, {name: 'test-element', type: 'skills', instructions_override: ''});
    expect(getText(result)).toContain('✅');
    expect(element.instructions).toBe('');
    expect(manager.validateEditRequest).toHaveBeenCalledWith(element, {instructions: ''});
    expect(manager.replaceEditedElement).toHaveBeenCalled();
  });
  it('treats an empty v2 override as absent for the early return', async () => {
    const element = makeElement({instructions: 'Old instructions', content: 'Existing reference'});
    const manager = makeManager(element);
    manager.validateEditRequest.mockImplementation(async (_element: unknown, fields: Record<string, unknown>) => ({
      isValid: fields.instructions !== '', errors: fields.instructions === '' ? ['Empty instructions refused'] : [], warnings: [],
    }));
    mockContext.skillManager = manager as any;
    expect(getText(await upgradeElement(mockContext, {name: 'test-element', type: 'skills', instructions_override: '', content_override: ''}))).toContain('already in v2');
    expect(element.instructions).toBe('Old instructions');
    expect(manager.validateEditRequest).not.toHaveBeenCalled();
    expect(manager.replaceEditedElement).not.toHaveBeenCalled();
  });

  it.each([null, false, 0])('still validates a malformed v2 override: %j', async value => {
    const element = makeElement({instructions: 'Old instructions', content: 'Existing reference'});
    const manager = makeManager(element);
    manager.validateEditRequest.mockResolvedValue({isValid: false, errors: ['Instructions must be text'], warnings: []});
    mockContext.skillManager = manager as any;
    await expect(upgradeElement(mockContext, {name: 'test-element', type: 'skills', instructions_override: value as unknown as string}))
      .rejects.toMatchObject({code: 'element_request_invalid'});
    expect(manager.validateEditRequest).toHaveBeenCalledWith(element, {instructions: value});
    expect(manager.replaceEditedElement).not.toHaveBeenCalled();
  });

  describe('guard error mapping', () => {
    it('maps a conflict during lookup to retry without publishing', async () => {
      const manager = makeManager();
      manager.findForUpdate.mockRejectedValue(Object.assign(new Error('inode changed'), { code: 'ECONTENTCONFLICT' }));
      mockContext.skillManager = manager as any;
      const result = await upgradeElement(mockContext, { name: 'test-element', type: 'skills' });
      expect(getText(result)).toContain('changed since read; retry');
      expect(manager.replaceEditedElement).not.toHaveBeenCalled();
    });

    it.each(['ECONTENTCONFLICT', 'ENOENT', 'ESTALE'])('maps %s during publication', async code => {
      const manager = makeManager(makeElement({ instructions: 'Original instructions' }));
      manager.replaceEditedElement.mockRejectedValue(Object.assign(new Error('storage failure'), { code }));
      mockContext.skillManager = manager as any;
      const result = await upgradeElement(mockContext, { name: 'test-element', type: 'skills' });
      expect(getText(result)).toContain(code === 'ECONTENTCONFLICT' ? 'changed since read; retry' : 'not found or moved');
    });
  });

  describe('input validation', () => {
    it('should return error when name is missing', async () => {
      await expect(upgradeElement(mockContext, {
        name: '',
        type: 'persona',
      })).rejects.toMatchObject({code:'element_request_invalid',issues:[{path:'name',message:expect.stringContaining('Missing required parameter')}]});
    });

    it('should return error for invalid element type', async () => {
      await expect(upgradeElement(mockContext, {
        name: 'test',
        type: 'invalid-type',
      })).rejects.toMatchObject({code:'element_request_invalid',issues:[{path:'type',message:expect.stringContaining('Invalid element type')}]});
    });

    it('should throw when element is not found', async () => {
      mockContext.personaManager = makeManager(null) as any;

      await expect(
        upgradeElement(mockContext, { name: 'nonexistent', type: 'persona' })
      ).rejects.toThrow();
    });
  });

  describe('v1 body mapping (getV1BodyMapping)', () => {
    it('should map persona body text to instructions', async () => {
      const element = makeElement({
        name: 'TestPersona',
        instructions: 'Be helpful and kind.',
        content: '',
        filename: 'test-persona.md',
      });
      mockContext.personaManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'TestPersona',
        type: 'persona',
      });

      const text = getText(result);
      expect(text).toContain('Upgraded');
      expect(text).toContain('v2 dual-field format');
      // Save should have been called
      expect((mockContext.personaManager as any).replaceEditedElement).toHaveBeenCalled();
    });

    it('should map skill body text to instructions', async () => {
      const element = makeElement({
        name: 'TestSkill',
        instructions: 'Analyze code systematically.',
        content: '',
        filename: 'test-skill.md',
      });
      mockContext.skillManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'TestSkill',
        type: 'skill',
      });

      expect(getText(result)).toContain('Upgraded');
      expect((mockContext.skillManager as any).replaceEditedElement).toHaveBeenCalled();
    });

    it('should map agent body text to instructions', async () => {
      const element = makeElement({
        name: 'TestAgent',
        instructions: 'Execute goals methodically.',
        content: '',
        filename: 'test-agent.md',
      });
      mockContext.agentManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'TestAgent',
        type: 'agent',
      });

      expect(getText(result)).toContain('Upgraded');
    });

    it('should map template body text to content', async () => {
      const element = makeElement({
        name: 'TestTemplate',
        instructions: '',
        content: '## Bug Report\n\n**Summary:** {{summary}}',
        filename: 'test-template.md',
      });
      mockContext.templateManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'TestTemplate',
        type: 'template',
      });

      expect(getText(result)).toContain('Upgraded');
    });

    it('should map ensemble body text to content', async () => {
      const element = makeElement({
        name: 'TestEnsemble',
        instructions: '',
        content: 'Documentation for this ensemble.',
        filename: 'test-ensemble.md',
      });
      mockContext.ensembleManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'TestEnsemble',
        type: 'ensemble',
      });

      expect(getText(result)).toContain('Upgraded');
    });
  });

  describe('v2 format detection (isV2Format)', () => {
    it('should detect v2 persona (has both instructions and content)', async () => {
      const element = makeElement({
        name: 'V2Persona',
        instructions: 'You ARE a security expert.',
        content: '## Reference\n- OWASP Top 10',
        filename: 'v2-persona.md',
      });
      mockContext.personaManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'V2Persona',
        type: 'persona',
      });

      expect(getText(result)).toContain('already in v2');
    });

    it('should detect v2 template (has instructions populated)', async () => {
      const element = makeElement({
        name: 'V2Template',
        instructions: 'Render all sections.',
        content: '## Template\n{{summary}}',
        filename: 'v2-template.md',
      });
      mockContext.templateManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'V2Template',
        type: 'template',
      });

      expect(getText(result)).toContain('already in v2');
    });

    it('should NOT detect v1 persona as v2 (instructions only, no content)', async () => {
      const element = makeElement({
        name: 'V1Persona',
        instructions: 'Be helpful.',
        content: '',
        filename: 'v1-persona.md',
      });
      mockContext.personaManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'V1Persona',
        type: 'persona',
      });

      // Should upgrade, not report as already v2
      expect(getText(result)).toContain('Upgraded');
    });
  });

  describe('dry_run mode', () => {
    it('should preview upgrade without saving', async () => {
      const element = makeElement({
        name: 'DryRunPersona',
        instructions: 'Be kind.',
        content: '',
        filename: 'dry-run.md',
      });
      mockContext.personaManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'DryRunPersona',
        type: 'persona',
        dry_run: true,
      });

      const text = getText(result);
      // Should show preview, not save
      expect(text).toMatch(/no field changes needed|Dry run/i);
      expect((mockContext.personaManager as any).replaceEditedElement).not.toHaveBeenCalled();
    });

    it('should show field changes in dry_run when overrides differ', async () => {
      const element = makeElement({
        name: 'OverridePersona',
        instructions: 'Old instructions.',
        content: '',
        filename: 'override.md',
      });
      mockContext.personaManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'OverridePersona',
        type: 'persona',
        dry_run: true,
        instructions_override: 'New behavioral directives.',
      });

      const text = getText(result);
      expect(text).toContain('Dry run');
      expect(text).toContain('instructions');
      expect((mockContext.personaManager as any).replaceEditedElement).not.toHaveBeenCalled();
    });
  });

  describe('override parameters', () => {
    it('should use instructions_override when provided', async () => {
      const element = makeElement({
        name: 'OverrideTest',
        instructions: 'Original.',
        content: '',
        filename: 'override-test.md',
      });
      mockContext.skillManager = makeManager(element) as any;

      await upgradeElement(mockContext, {
        name: 'OverrideTest',
        type: 'skill',
        instructions_override: 'Custom instructions.',
      });

      const savedElement = (mockContext.skillManager as any).replaceEditedElement.mock.calls[0][0];
      expect(savedElement.instructions).toBe('Custom instructions.');
    });

    it('should use content_override when provided', async () => {
      const element = makeElement({
        name: 'ContentOverride',
        instructions: '',
        content: 'Original content.',
        filename: 'content-override.md',
      });
      mockContext.templateManager = makeManager(element) as any;

      await upgradeElement(mockContext, {
        name: 'ContentOverride',
        type: 'template',
        content_override: 'New reference material.',
      });

      const savedElement = (mockContext.templateManager as any).replaceEditedElement.mock.calls[0][0];
      expect(savedElement.content).toBe('New reference material.');
    });

    it('should allow overrides on already-v2 elements', async () => {
      const element = makeElement({
        name: 'V2Override',
        instructions: 'Existing instructions.',
        content: 'Existing content.',
        filename: 'v2-override.md',
      });
      mockContext.personaManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'V2Override',
        type: 'persona',
        instructions_override: 'Updated instructions.',
      });

      // Should save despite being v2 — overrides force re-save
      expect(getText(result)).toContain('Upgraded');
      expect((mockContext.personaManager as any).replaceEditedElement).toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    it('should return error when save fails', async () => {
      const element = makeElement({
        name: 'SaveFail',
        instructions: 'Some text.',
        content: '',
        filename: 'save-fail.md',
      });
      const manager = makeManager(element);
      manager.replaceEditedElement.mockRejectedValue(new Error('Disk full'));
      mockContext.personaManager = manager as any;

      const result = await upgradeElement(mockContext, {
        name: 'SaveFail',
        type: 'persona',
      });

      expect(getText(result)).toContain('Failed to save');
      expect(getText(result)).toContain('Disk full');
    });

    it('uses the captured target even when the element has no filename', async () => {
      const element = {
        metadata: { name: 'NoFile' },
        instructions: 'Text.',
        content: '',
        filename: '',
      };
      mockContext.skillManager = makeManager(element) as any;

      const result = await upgradeElement(mockContext, {
        name: 'NoFile',
        type: 'skill',
      });

      expect(getText(result)).toContain('✅');
      expect(mockContext.skillManager.replaceEditedElement).toHaveBeenCalledWith(element, expect.objectContaining({ path: 'stored-reference.md' }));
    });
  });
});
