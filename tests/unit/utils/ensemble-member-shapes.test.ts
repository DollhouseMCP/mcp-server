import {describe, expect, it, jest} from '@jest/globals';
import {createTestMetadataService} from '../../helpers/di-mocks.js';
import {Ensemble} from '../../../src/elements/ensembles/Ensemble.js';
import {resolveElementTypes} from '../../../src/utils/elementTypeResolver.js';
import {effectiveEnsembleMemberName, ensembleMemberTypeIssues} from '../../../src/elements/ensembles/ensembleConfiguration.js';
import {EnsembleElementValidator} from '../../../src/services/validation/EnsembleElementValidator.js';
import type {ValidationResult} from '../../../src/services/validation/ElementValidator.js';
import {ValidationError} from '../../../src/security/errors.js';

describe('ensemble member runtime shapes', () => {
  it.each([{}, [], true, false].flatMap(value => ['element_name', 'name'].flatMap(field =>
    [false, true].map(typed => ({value, field, typed})))))(
    'resolver refuses $field=$value typed=$typed before any lookup', async ({value, field, typed}) => {
      const findByName = jest.fn(async (_name: string) => undefined);
      await expect(resolveElementTypes([{[field]: value, ...(typed ? {element_type: 'skills'} : {})}], {skillManager: {findByName}}))
        .rejects.toBeInstanceOf(ValidationError);
      expect(findByName).not.toHaveBeenCalled();
    });

  it.each([42, 2024].flatMap(value => ['element_name', 'name'].map(field => ({value, field}))))(
    'resolver projects numeric $field=$value before lookup', async ({value, field}) => {
      const findByName = jest.fn(async (_name: string) => undefined);
      expect(ensembleMemberTypeIssues([{[field]: value}])).toEqual([]);
      await resolveElementTypes([{[field]: value}], {skillManager: {findByName}});
      expect(findByName).toHaveBeenCalledWith(String(value));
    });

  it.each([
    {element_name: '', name: 'legacy'}, {element_name: null, name: 'legacy'},
    {element_name: 0, name: 'legacy'}, {element_name: 'canonical', name: null},
  ])('uses loader precedence for $element_name / $name', member => {
    expect(ensembleMemberTypeIssues([member])).toEqual([]);
    expect(effectiveEnsembleMemberName(member)).toBe(member.element_name || member.name);
  });

  it.each([{element_name: 0}, {name: 0}, {element_name: 0, name: 0}])('refuses zero member name on admission and construction: %j', member => {
    const validator = Object.create(EnsembleElementValidator.prototype) as {
      validateEnsembleElements(elements: unknown, allowNested: unknown, depth: unknown): ValidationResult;
    };
    const elements = [{...member, element_type: 'skills'}];
    expect(validator.validateEnsembleElements(elements, true, 5)).toMatchObject({isValid: false});
    expect(() => new Ensemble({name: 'zero-member'}, elements as never, createTestMetadataService())).toThrow(/Invalid element name/);
  });

  it('reports a sparse slot at its original index', () => {
    const elements = [{element_name: 'a', element_type: 'skills'}];
    elements.length = 2;
    expect(ensembleMemberTypeIssues(elements)).toEqual([{path: 'elements[1]', message: 'elements[1] must be an object'}]);
  });

  it.each([null, undefined])('dependency inspection tolerates an invalid later slot: %s', slot => {
    // Exercise the structural validator directly, independently of the earlier raw-shape gate.
    const validator = Object.create(EnsembleElementValidator.prototype) as {
      validateEnsembleElements(elements: unknown, allowNested: unknown, depth: unknown): ValidationResult;
    };
    const result = validator.validateEnsembleElements([
      {element_name: 'PrivateMember', element_type: 'skills', dependencies: ['PrivateDependency']}, slot,
    ], true, 5);
    expect(result).toMatchObject({isValid: false, errors: ['elements[1]: must be an object'], issues: [{path: 'elements[1]'}]});
    expect(result.warnings).toContain('elements[0].dependencies[0]: depends on unknown element');
    expect(JSON.stringify(result)).not.toMatch(/PrivateMember|PrivateDependency/u);
  });
});
