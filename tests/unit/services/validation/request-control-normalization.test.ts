import {describe, expect, it} from '@jest/globals';
import {requestControlNormalizationIssues} from '../../../../src/services/validation/requestTypeFields.js';
import {ValidationRegistry} from '../../../../src/services/validation/ValidationRegistry.js';
import {ValidationService} from '../../../../src/services/validation/ValidationService.js';
import {TriggerValidationService} from '../../../../src/services/validation/TriggerValidationService.js';
import {MetadataService} from '../../../../src/services/MetadataService.js';
import {ElementType} from '../../../../src/portfolio/types.js';

const registry = new ValidationRegistry(new ValidationService(), new TriggerValidationService(), new MetadataService());

describe('received control values', () => {
  it('checks shadowed and parent aliases independently at their authored paths', async () => {
    const result = await registry.getValidator(ElementType.AGENT).validateEdit({}, {
      autonomy:{riskTolerance:'moderate'}, risk_tolerance:'ｍoderate',
      goal:{template:'Safe'}, goals:{template:'Safe {flag}',parameters:[{name:'flag',type:'ｓtring',required:false}]},
    });
    expect(result).toMatchObject({isValid:false,issues:expect.arrayContaining([
      expect.objectContaining({path:'risk_tolerance'}), expect.objectContaining({path:'goals.parameters[0].type'}),
    ])});
  });
  it('leaves inert agent aliases and warning-only exact unknowns unchanged', async () => {
    expect((await registry.getValidator(ElementType.AGENT).validateEdit({}, {decision_framework:'ｈybrid'})).isValid).toBe(true);
    expect((await registry.getValidator(ElementType.TEMPLATE).validateEdit({}, {output_format:'custom-format'})).isValid).toBe(true);
  });
  it('does not alter the received record or scan unrelated prose and custom fields', () => {
    const record = {parameters:[{type:'bοolean',description:'bοolean'}], custom:{type:'bοolean'}};
    const original = structuredClone(record);
    expect(requestControlNormalizationIssues(record, ['parameters.*.type'])).toEqual([
      {path:'parameters[0].type',message:expect.any(String)},
    ]);
    expect(record).toEqual(original);
  });
  it('checks template declaration arrays without reinterpreting object-form render values', async () => {
    const validator = registry.getValidator(ElementType.TEMPLATE);
    expect((await validator.validateEdit({}, {variables:{person:{name:'ｎame',type:'ｓtring'}}})).isValid).toBe(true);
    const invalidKey = await validator.validateEdit({}, {variables:{'ｎame':'Safe value'}});
    expect(invalidKey.isValid).toBe(false);
    expect(invalidKey.errors).toEqual(expect.arrayContaining([expect.stringContaining("Invalid variable name 'ｎame'")]));
    expect((await validator.validateEdit({}, {variables:[{name:'name',type:'custom-type'}]})).isValid).toBe(true);
  });
  it('checks each shadowed retention alias and map entry at its supplied path', async () => {
    expect(await registry.getValidator(ElementType.MEMORY).validateEdit({}, {
      retention_policy:{default:'30 days',byTag:{keep:'30 days'}},
      retentionPolicy:{default:'３０ days',by_tag:{keep:'３０ days'}},
    })).toMatchObject({isValid:false,issues:expect.arrayContaining([
      expect.objectContaining({path:'retentionPolicy.default'}),
      expect.objectContaining({path:'retentionPolicy.by_tag.keep'}),
    ])});
  });
  it('selects declaration arrays only and retains map wildcard support', () => {
    expect(requestControlNormalizationIssues({variables:{person:{type:'ｓtring'}}}, ['variables.[].type'])).toEqual([]);
    expect(requestControlNormalizationIssues({variables:[{type:'ｓtring'}]}, ['variables.[].type']))
      .toEqual([expect.objectContaining({path:'variables[0].type'})]);
    expect(requestControlNormalizationIssues({tags:{keep:'３０ days'}}, ['tags.*']))
      .toEqual([expect.objectContaining({path:'tags.keep'})]);
  });

});
