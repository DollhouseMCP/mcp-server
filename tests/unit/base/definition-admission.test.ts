import { IntrospectionResolver } from '../../../src/handlers/mcp-aql/IntrospectionResolver.js';
import { BASE_OPERATION_REGISTRY } from '../../../src/handlers/mcp-aql/OperationRegistry.js';
import { definitionRefusals, refusalDisplays } from '../../helpers/definitionRefusals.js';
import { pullFailureDetail } from '../../../src/handlers/PortfolioPullError.js';
import { expect, it } from '@jest/globals';
import { createTestMetadataService } from '../../helpers/di-mocks.js';
import { Agent } from '../../../src/elements/agents/Agent.js';
import { Ensemble } from '../../../src/elements/ensembles/Ensemble.js';
import { Memory } from '../../../src/elements/memories/Memory.js';
import { Skill } from '../../../src/elements/skills/Skill.js';
import { Template } from '../../../src/elements/templates/Template.js';
import { PersonaElement } from '../../../src/persona/PersonaElement.js';
import { checkResult } from '../../../src/elements/base/definitionAdmission.js';
import { ElementRequestValidationError } from '../../../src/services/validation/ElementRequestValidationError.js';
import type { IElement, ValidationError } from '../../../src/types/elements/IElement.js';

const service = createTestMetadataService();
const metadata = {name: 'PrivateName', description: 'PrivateDescription'};

type Rule = keyof typeof definitionRefusals;

function verify(errors: ValidationError[] = [], rules: Rule[], measuredSize?: number) {
  const expected = rules.map(validationCode => {
    const [path, message] = definitionRefusals[validationCode];
    return {path, message, reason: 'definition_invalid', validationCode};
  });
  // Copy the issues as a request adapter may do before admission.
  const copied = errors.map(error => ({...error}));
  expect(copied).toHaveLength(rules.length);
  try {
    checkResult({valid: false, errors: copied}, {});
    throw new Error('Expected refusal');
  } catch (failure) {
    if (!(failure instanceof ElementRequestValidationError)) throw failure;
    expect(failure.issues).toEqual(expected);
    expect(failure.errors).toEqual(expected.map(issue => issue.path + ': ' + issue.message));
    for (const text of [JSON.stringify(failure.issues), failure.message]) {
      expect(text).not.toMatch(/Private|987654/u);
      if (measuredSize !== undefined) expect(text).not.toContain(String(measuredSize));
    }
  }
}

function verifyBoth(element: IElement, rules: Rule[], runtime: Rule[] = [], measuredSize?: number) {
  verify(element.definitionErrors?.(), rules, measuredSize);
  verify(element.validate().errors, [...rules, ...runtime], measuredSize);
}

it.each(refusalDisplays)('renders the exact pull message for $validationCode', ({validationCode, field, path, message}) => {
  const error = new ElementRequestValidationError(['Private'], [{path, reason: 'definition_invalid', validationCode, message: 'Private'}]);
  expect(pullFailureDetail(error)).toBe(`: ${field} — ${message} This definition was not saved.`);
});

it('reports common and persona rules without the supplied fields', () => {
  const persona = new PersonaElement(metadata, '', undefined, service);
  Object.assign(persona, {id: '', version: 'PrivateVersion', instructions: '', content: '',
    references: [{uri: '', title: 'PrivateTitle'}], ratings: {aiRating: 987654, userRating: -987654}});
  persona.metadata.name = '';
  verifyBoth(persona, ['MISSING_ID', 'MISSING_NAME', 'INVALID_VERSION_FORMAT', 'MISSING_REFERENCE_URI',
    'INVALID_AI_RATING', 'INVALID_USER_RATING', 'EMPTY_PERSONA_INSTRUCTIONS']);
});

it('reports skill rules without the supplied parameters or levels', () => {
  const skill = new Skill(metadata, 'PrivateInstructions', service);
  skill.instructions = '';
  Object.assign(skill.metadata, {complexity: 'PrivateLevel', proficiency_level: 987654, parameters: [{name: '', type: 'enum'}]});
  verifyBoth(skill, ['EMPTY_SKILL_INSTRUCTIONS', 'INVALID_COMPLEXITY', 'INVALID_PROFICIENCY',
    'MISSING_PARAMETER_NAME', 'MISSING_ENUM_OPTIONS']);
});

it('reports template rules without variable names or regex source', () => {
  const template = new Template(metadata, 'Body', service);
  template.content = '';
  Object.assign(template.metadata, {variables: [{name: 'PrivateVar'}, {name: 'PrivateVar', validation: '[PrivateRegex'}]});
  verifyBoth(template, ['EMPTY_CONTENT', 'DUPLICATE_VARIABLE', 'INVALID_REGEX']);
  const broken = new Template(metadata, '{{PrivateToken', service);
  verify(broken.validate().errors, ['UNMATCHED_TOKENS']);
  const review = new Template({...metadata, variables: [{name: 'PrivateRows', type: 'array', required: true}]},
    '{{#each PrivateRows}}{{PrivateLabel}}{{/each}}', service);
  verify(review.validate({strict: true}).errors, ['UNSUPPORTED_EXPRESSION', 'UNDECLARED_VARIABLE', 'UNUSED_REQUIRED', 'MISSING_EXAMPLE']);
});

it('reports agent rules without the state size or selection values', () => {
  const agent = new Agent(metadata, service);
  const state = {goals: [], decisions: [], data: 'Private'.repeat(20000)};
  Object.assign(agent, {extensions: {decisionFramework: 'PrivateFramework', riskTolerance: 'PrivateRisk'},
    state});
  verifyBoth(agent, ['INVALID_DECISION_FRAMEWORK', 'INVALID_RISK_TOLERANCE'], ['AGENT_STATE_TOO_LARGE'], JSON.stringify(state).length);
});

it('reports memory rules without the supplied limits or measured size', () => {
  const memory = new Memory(metadata, service);
  Object.assign(memory.metadata, {retentionDays: -987654, maxEntries: -987654});
  const content = 'x'.repeat(1048599);
  Object.assign(memory, {entries: new Map([['PrivateId', {content}]])});
  verifyBoth(memory, ['INVALID_MAX_ENTRIES', 'INVALID_RETENTION_DAYS'], ['MEMORY_TOO_LARGE'], content.length);
});

it('keeps both graph issue locations through a copy without naming members', () => {
  const ensemble = new Ensemble(metadata, [], service);
  Object.assign(ensemble, {elements: [
    {element_name: 'PrivateCycle', dependencies: ['PrivateCycle']},
    {element_name: 'PrivateOwner', dependencies: ['PrivateMissing']},
  ]});
  verifyBoth(ensemble, ['CIRCULAR_DEPENDENCY', 'MISSING_DEPENDENCY']);
});

it('does not publish an unfamiliar diagnostic', () => {
  const errors = [{field: 'content', code: 'UNKNOWN', message: 'PrivateValue'}];
  expect(() => checkResult({valid: false, errors}, {})).toThrow('content: The definition did not pass validation.');
  const refusal = new ElementRequestValidationError(['Private'], [{path: 'content', reason: 'definition_invalid',
    validationCode: 'UNKNOWN', message: 'PrivateValue'}]);
  expect(pullFailureDetail(refusal)).toBe(': content — The definition did not pass validation. This definition was not saved.');
});

it.each(['create_element', 'edit_element'])('renders the retention grammar in %s help', name => {
  const help = JSON.stringify(IntrospectionResolver.resolve({query: 'operations', name}, BASE_OPERATION_REGISTRY));
  expect(help).toContain('retentionDays');
  expect(help).toContain('whole days');
  expect(help).toContain('retention_policy.default');
  expect(help).not.toMatch(/retentionDays.{0,12}30d/u);
});

it('keeps agent goal count bounded at the element even after construction', () => {
  const agent = new Agent({...metadata, maxConcurrentGoals: 50}, service);
  expect(agent.definitionErrors()).toEqual([]);
  Object.assign(agent.metadata, {maxConcurrentGoals: 51});
  expect(agent.definitionErrors()).toContainEqual(expect.objectContaining({field: 'maxConcurrentGoals'}));
  expect(agent.validate().valid).toBe(false);
  expect(() => new Agent({...metadata, maxConcurrentGoals: 51}, service)).toThrow('maxConcurrentGoals');
});

it.each([
  [{riskTolerance: 'unknown'}, 'riskTolerance'],
  [{goal: {parameters: [{name: 'topic', type: 'date'}]}}, 'goal.parameters[0].type'],
] as const)('checks the edited agent declaration %j', (patch, field) => {
  const agent = new Agent(metadata, service);
  Object.assign(agent.metadata, patch);
  expect(agent.definitionErrors()).toContainEqual(expect.objectContaining({field}));
  expect(agent.validate().valid).toBe(false);
});

it.each([Number.NaN, Infinity, '30', -1, 101])('refuses skill proficiency %p on direct mutation', value => {
  const skill = new Skill(metadata, 'Instructions', service);
  Object.assign(skill.metadata, {proficiency_level: value});
  expect(skill.definitionErrors()).toContainEqual(expect.objectContaining({field: 'proficiency_level'}));
  expect(skill.validate().valid).toBe(false);
});

it('rejects an unsupported parameter type on the skill itself', () => {
  const skill = new Skill(metadata, 'Instructions', service);
  Object.assign(skill.metadata, {parameters: [{name: 'prompt', type: 'date'}]});
  expect(skill.definitionErrors()).toContainEqual(expect.objectContaining({field: 'parameters[0].type'}));
  expect(skill.validate().valid).toBe(false);
});

it.each([0, -1, 1.1, 11, Number.NaN])('does not replace an explicitly invalid depth %p with the host default', value => {
  const ensemble = new Ensemble({...metadata, maxNestingDepth: value}, [], service);
  expect(ensemble.definitionErrors()).toContainEqual(expect.objectContaining({field: 'maxNestingDepth'}));
  expect(ensemble.validate().valid).toBe(false);
});
