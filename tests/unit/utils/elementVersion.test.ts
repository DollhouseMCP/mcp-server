import {describe, expect, it} from '@jest/globals';
import {isElementVersion} from '../../../src/utils/elementVersion.js';
import {SecureYamlParser} from '../../../src/security/secureYamlParser.js';
import {ValidationRegistry} from '../../../src/services/validation/ValidationRegistry.js';
import {ValidationService} from '../../../src/services/validation/ValidationService.js';
import {TriggerValidationService} from '../../../src/services/validation/TriggerValidationService.js';
import {MetadataService} from '../../../src/services/MetadataService.js';
import {ElementType} from '../../../src/portfolio/types.js';

const validator = new ValidationRegistry(new ValidationService(), new TriggerValidationService(), new MetadataService()).getValidator(ElementType.SKILL);

describe('shared element version acceptance', () => {
  it.each([
    {version: '2.1', accepted: true}, {version: '2.1.0-beta', accepted: true},
    {version: '2.1.0-beta-one', accepted: true}, {version: '02.01.0', accepted: true},
    {version: '2', accepted: false}, {version: 2, accepted: false},
    {version: '2.1.0+build', accepted: false}, {version: '2.1.0-beta_one', accepted: false},
    {version: 'bad', accepted: false}, {version: 'v2.1', accepted: false},
  ])('skill requests and writer agree on $version', async ({version, accepted}) => {
    expect(isElementVersion(version)).toBe(accepted);
    const check = () => SecureYamlParser.assertFieldValues({version});
    if (accepted) expect(check).not.toThrow();
    else expect(check).toThrow("Invalid value for field 'version'");
    const fields = {name: 'Version fixture', description: 'Safe description', content: 'Safe instructions', version};
    expect((await validator.validateCreate(fields)).isValid).toBe(accepted);
    expect((await validator.validateEdit({metadata: {...fields, version: '1.0.0'}}, {version})).isValid).toBe(accepted);
  });

  it.each([2.1, 2.10])('validates numeric edit %s in its stored string form without widening the writer', async version => {
    const fields = {name: 'Version fixture', description: 'Safe description', content: 'Safe instructions', version};
    expect((await validator.validateCreate(fields)).isValid).toBe(false);
    expect((await validator.validateEdit({metadata: {...fields, version: '1.0.0'}}, {version})).isValid).toBe(false);
    expect((await validator.validateEdit({metadata: {...fields, version: '1.0.0'}}, {version: String(version)})).isValid).toBe(true);
    expect(() => SecureYamlParser.assertFieldValues({version})).toThrow();
    expect(() => SecureYamlParser.assertFieldValues({version: String(version)})).not.toThrow();
  });

  it('keeps the legacy edit shorthand boundary separate from persisted field validation', () => {
    for (const value of [2, '2', 2.1]) {
      expect(isElementVersion(value, 'edit-input')).toBe(true);
      expect(isElementVersion(value)).toBe(false);
    }
    for (const value of ['bad', {}, null, true, Number.NaN]) expect(isElementVersion(value, 'edit-input')).toBe(false);
  });
});
