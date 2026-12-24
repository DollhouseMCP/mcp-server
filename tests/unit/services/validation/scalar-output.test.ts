import { describe, expect, it, jest } from '@jest/globals';
import { ValidatorHelpers } from '../../../../src/services/validation/ElementValidator.js';
import { GenericElementValidator } from '../../../../src/services/validation/GenericElementValidator.js';
import { PersonaElementValidator } from '../../../../src/services/validation/PersonaElementValidator.js';
import { SkillElementValidator } from '../../../../src/services/validation/SkillElementValidator.js';
import { AgentElementValidator } from '../../../../src/services/validation/AgentElementValidator.js';
import { EnsembleElementValidator } from '../../../../src/services/validation/EnsembleElementValidator.js';
import type { ValidationService } from '../../../../src/services/validation/ValidationService.js';
import type { TriggerValidationService } from '../../../../src/services/validation/TriggerValidationService.js';
import type { MetadataService } from '../../../../src/services/MetadataService.js';
import { ElementType } from '../../../../src/portfolio/types.js';

const services = [
  {
    validateAndSanitizeInput: (value: string) => ({ isValid: true, sanitizedValue: value }),
    validateContent: () => ({ isValid: true, detectedPatterns: [] })
  } as unknown as ValidationService,
  { validateTriggers: () => ({ warnings: [], hasRejections: false }) } as unknown as TriggerValidationService,
  {} as MetadataService
] as const;
const personaData = {
  name: 'Helpful persona', description: 'Useful and clear guidance for readers',
  content: 'a'.repeat(200), author: 'Author', version: 1,
  category: 'general', age_rating: 'all', triggers: ['help'], unique_id: 'test-id'
};

describe('scalar validator output', () => {
  it.each([
    ['hello', 'hello'], [1, '1'], [0, '0'], [-2.5, '-2.5'], [true, 'true'], [false, 'false'],
    [null, 'fallback'], [undefined, 'fallback'], [{}, 'fallback'], [['hello'], 'fallback']
  ])('formats scalars or falls back for %j', (value, expected) => {
    expect(ValidatorHelpers.displayScalar(value, 'fallback')).toBe(expected);
  });

  it('does not invoke non-scalar coercion', () => {
    const toString = jest.fn(() => 'unsafe');
    expect(ValidatorHelpers.displayScalar({ toString }, 'fallback')).toBe('fallback');
    expect(toString).not.toHaveBeenCalled();
  });

  it.each([{}, undefined, []])('labels malformed skill parameter names by index: %j', async name => {
    const result = await new SkillElementValidator(...services).validateEdit({}, {
      parameters: [{ name, type: 'bad' }, { name, type: 'enum' }]
    });
    expect(result.errors).toEqual([
      "Parameter at index 0 is missing required non-empty 'name' field",
      "Parameter at index 0 has invalid type 'bad'. Valid types: string, number, boolean, enum, array",
      "Parameter at index 0 is missing required 'description' field",
      "Parameter at index 1 is missing required non-empty 'name' field",
      "Parameter at index 1 is missing required 'description' field",
      "Parameter at index 1 has type 'enum' but is missing or has empty 'options' array"
    ]);
  });

  it('preserves valid skill parameter labels verbatim', async () => {
    const result = await new SkillElementValidator(...services).validateEdit({}, {
      parameters: [{ name: 'mode', type: 'enum' }]
    });
    expect(result.errors).toEqual([
      "Parameter 'mode' is missing required 'description' field",
      "Parameter 'mode' has type 'enum' but is missing or has empty 'options' array"
    ]);
  });

  it('does not scan or coerce an object goal template', async () => {
    const toString = jest.fn(() => '{phantom}');
    const result = await new AgentElementValidator(...services).validateEdit({}, {
      goal: { template: { toString }, parameters: [] }
    });
    expect(result.errors).toEqual(['goal.template must be a string']);
    expect(result.issues).toEqual([{path: 'goal.template', message: 'goal.template must be a string'}]);
    expect(result.warnings).toEqual([]);
    expect(toString).not.toHaveBeenCalled();
  });

  it('preserves real goal placeholder diagnostics', async () => {
    const result = await new AgentElementValidator(...services).validateEdit({}, {
      goal: { template: '{phantom}', parameters: [] }
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual(["Template references parameter '{phantom}' which is not defined in parameters array"]);
  });

  it.each([{}, ['a'.repeat(6000)]])('excludes malformed persona content from warnings and suggestions: %j', async content => {
    const result = await new PersonaElementValidator(...services).validateCreate({ ...personaData, content });
    expect(result.errors).toEqual(['Content must be a string']);
    expect(result.warnings).toEqual([]);
    expect(result.suggestions).toContain('Expand the persona instructions for better AI guidance');
  });

  it.each([{}, ['a'.repeat(6000)]])('fails persona reports on raw malformed content with zero text length: %j', async content => {
    const report = await new PersonaElementValidator(...services).generateReport({ ...personaData, content });
    expect(report.status).toBe('fail');
    expect(report.details).toContain('   1. Content must be a string');
    expect(report.metrics?.contentLength).toBe(0);
  });

  it('retains generic report raw validation and narrowed metrics', async () => {
    const report = await new GenericElementValidator(ElementType.SKILL, ...services).generateReport({ ...personaData, content: {} });
    expect(report.status).toBe('fail');
    expect(report.details).toContain('  1. Content must be a string');
    expect(report.metrics?.contentLength).toBe(0);
  });

  it('preserves persona content priority and numeric version output', async () => {
    const report = await new PersonaElementValidator(...services).generateReport({ ...personaData, instructions: 'b'.repeat(400) });
    expect(report.status).toBe('pass');
    expect(report.summary).toBe('Persona "Helpful persona" validation passed');
    expect(report.details.slice(0, 9)).toEqual([
      'All Checks Passed!', '', 'Persona: Helpful persona', 'Category: general', 'Version: 1',
      'Content Length: 200 characters', 'Triggers: 1 keywords', '',
      'This persona meets all validation requirements and is ready for use!'
    ]);
    expect(report.metrics?.contentLength).toBe(200);
  });

  it('uses report fallbacks for non-scalar category and version', async () => {
    const report = await new PersonaElementValidator(...services).generateReport({ ...personaData, category: {}, version: [] });
    expect(report.status).toBe('pass');
    expect(report.details).toContain('Category: general');
    expect(report.details).toContain('Version: 1.0');
  });

  it('uses a neutral report name for malformed metadata', async () => {
    const report = await new PersonaElementValidator(...services).generateReport({ ...personaData, name: {} });
    expect(report.summary).toBe('Persona "unknown" validation failed with 2 error(s)');
    expect(report.details.join('\n')).not.toContain('[object Object]');
  });

  it.each([
    { errors: [], warnings: [], expected: 'validation passed' },
    { errors: [], warnings: ['warning'], expected: 'is valid with 1 warning(s)' },
    { errors: ['error'], warnings: [], expected: 'validation failed with 1 error(s)' }
  ])('formats report names independently of validation status: $expected', async ({ errors, warnings, expected }) => {
    const validator = new PersonaElementValidator(...services);
    jest.spyOn(validator, 'validateCreate').mockResolvedValue({ isValid: errors.length === 0, errors, warnings });
    jest.spyOn(validator, 'validateMetadata').mockResolvedValue({ isValid: true, errors: [], warnings: [] });
    const report = await validator.generateReport({ ...personaData, name: {} });
    expect(report.summary).toBe(`Persona "unknown" ${expected}`);
    if (errors.length === 0 && warnings.length === 0) expect(report.details).toContain('Persona: unknown');
  });

  it.each([['general'], ['all']])('does not award age-rating quality points for an array: %j', async rating => {
    const validator = new PersonaElementValidator(...services);
    const missing = await validator.generateReport({ ...personaData, age_rating: undefined });
    const malformed = await validator.generateReport({ ...personaData, age_rating: [rating] });
    const valid = await validator.generateReport({ ...personaData, age_rating: 'all' });
    expect(malformed.metrics?.qualityScore).toBe(missing.metrics?.qualityScore);
    expect(valid.metrics?.qualityScore).toBe(missing.metrics!.qualityScore! + 5);
  });

  it('rejects each object ensemble member name by index before duplicate or member rules', async () => {
    const name = {};
    const result = await new EnsembleElementValidator(...services).validateEdit({}, {
      elements: [{ element_name: name, type: 'invalid' }, { name, type: 'invalid' }]
    });
    expect(result.errors).toEqual([
      "elements[0].element_name must be a string or number",
      "elements[1].name must be a string or number"
    ]);
    expect(result.issues?.map(issue => issue.path)).toEqual(['elements[0].element_name', 'elements[1].name']);
    expect(result.warnings).toEqual([]);
  });

  it('identifies a duplicate member by index without disclosing its name', async () => {
    const result = await new EnsembleElementValidator(...services).validateEdit({}, {
      elements: [{ name: 'member', type: 'skill', role: 'primary' }, { name: 'member', type: 'skill', role: 'primary' }]
    });
    expect(result.errors).toEqual(['elements[1].name: Duplicate element name']);
    expect(result.issues).toEqual([{path: 'elements[1].name', message: result.errors[0], reason: 'definition_invalid'}]);
    expect(JSON.stringify(result)).not.toContain('member');
    expect(result.warnings).toEqual([]);
  });
});
