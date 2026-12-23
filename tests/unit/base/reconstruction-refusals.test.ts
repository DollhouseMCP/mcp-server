import {displayRefusal} from '../../../src/services/validation/definitionDisplay.js';
import {withIssuePaths} from '../../../src/services/validation/ElementRequestValidationError.js';
import {clientReadFailureReason, READ_FAILURE_REASONS} from '../../../src/elements/base/ElementReadError.js';
import {refusedField} from '../../../src/elements/base/refusedField.js';
import {getGatekeeperAuthoringIssues} from '../../../src/handlers/mcp-aql/policies/ElementPolicies.js';
import {expect, it} from '@jest/globals';
import {Agent} from '../../../src/elements/agents/Agent.js';
import {AGENT_LIMITS} from '../../../src/elements/agents/constants.js';
import {Template} from '../../../src/elements/templates/Template.js';
import {checkResult} from '../../../src/elements/base/definitionAdmission.js';
import {refuseReadFailure} from '../../../src/elements/base/ElementLoader.js';
import {sourcePolicyMessage} from '../../../src/elements/base/ElementPersister.js';
import {MCPInputValidator} from '../../../src/security/InputValidator.js';
import {contentRejectionIssue} from '../../../src/security/contentRejection.js';
import {ElementRequestValidationError, validationUnavailable} from '../../../src/services/validation/ElementRequestValidationError.js';
import {createTestMetadataService} from '../../helpers/di-mocks.js';

const service = createTestMetadataService();
const name = 'Example';
const unreadable = 'The saved definition could not be loaded.';
const variables = Array.from({length: 101}, (_, i) => ({name: 'private' + i, type: 'string' as const}));

function capture(action: () => unknown): unknown {
  try { action(); }
  catch (error) { return error; }
  throw new Error('Expected a refusal');
}

it.each([
  {path: 'metadata.decisionFramework', run: () => new Agent({name, decisionFramework: 'private' as never}, service)},
  {path: 'metadata.riskTolerance', run: () => new Agent({name, riskTolerance: 'private' as never}, service)},
  {path: 'metadata.maxConcurrentGoals', run: () => new Agent({name, maxConcurrentGoals: -1}, service)},
  {path: 'content', run: () => new Template({name}, 'a'.repeat(102401), service)},
  {path: 'metadata.includes', run: () => new Template({name, includes: ['../private']}, 'Body', service)},
  {path: 'metadata.variables', run: () => new Template({name, variables}, 'Body', service)},
])('uses the reconstruction owner for $path (%#)', ({path, run}) => {
  const cause = capture(run);
  const wrapped = new Error('wrapped', {cause});
  for (const error of [cause, wrapped]) {
    expect(refusedField(error)?.path).toBe(path);
    expect(contentRejectionIssue(error)).toBeUndefined();
    expect(clientReadFailureReason(error)).toBe(READ_FAILURE_REASONS.storage);
  }
  const message = path === 'metadata.maxConcurrentGoals'
    ? `Invalid range for maxConcurrentGoals. Use an integer from 1 to ${AGENT_LIMITS.MAX_GOALS}.` : unreadable;
  const attempt = {};
  const error = capture(() => refuseReadFailure(wrapped, attempt));
  expect(error).toMatchObject({issues: [{path, reason: 'definition_unreadable', message}]});
  expect(attempt).toEqual({refusedBeforeWrite: true});
  if (!(error instanceof ElementRequestValidationError)) throw error;
  const remapped = withIssuePaths(error, error.issues.map(issue => ({...issue, message: 'private'})));
  expect(displayRefusal(remapped)?.message).toBe(path === 'metadata.maxConcurrentGoals'
    ? 'Invalid maximum concurrent goal count.' : unreadable);
  if (path === 'metadata.maxConcurrentGoals') expect(error.issues[0].validationCode).toBe('INVALID_MAX_CONCURRENT_GOALS');
});

it('never treats an unmarked expiry range error as an agent goal refusal', () => {
  const cause = capture(() => MCPInputValidator.validateExpiryDays(366));
  expect(cause).toBeInstanceOf(Error);
  expect(contentRejectionIssue(cause)).toBeUndefined();
  const error = capture(() => refuseReadFailure(cause, {}));
  expect(error).toBeInstanceOf(ElementRequestValidationError);
  expect(error).toMatchObject({issues: [{path: 'metadata', reason: 'definition_unreadable', message: validationUnavailable}]});
  expect(JSON.stringify(error)).not.toMatch(/maxConcurrentGoals|Expiry days/u);
});

it.each(['gatekeeper.private', 'gatekeeper.unknown.defaultScope', 'gatekeeper.allow'])(
  'does not publish unrecognized policy diagnostics for %s', path => {
    expect(sourcePolicyMessage(path, 'Private parser value')).toBe('Invalid gatekeeper policy.');
  });

it.each(['metadata.name', 'dependencies', 'example.dependencies', 'ratings.aiRating'])(
  'does not assign a validation code from the field %s', field => {
    const error = capture(() => checkResult({valid: false, errors: [{field, message: 'Private diagnostic'}]}, {}));
    expect(error).toMatchObject({issues: [{message: 'The definition did not pass validation.'}]});
    expect(JSON.stringify(error)).not.toMatch(/validationCode|Private/u);
  });

it.each([
  ['defaultScope', 'defaultScope must be "single" or "tool_session".'],
  ['ttlSeconds', 'ttlSeconds must be a number between 30 and 3600.'],
  ['requireApproval[3]', 'requireApproval entries must be "moderate" or "dangerous".'],
])('uses the fixed policy rule for %s', (field, expected) => {
  expect(sourcePolicyMessage('gatekeeper.externalRestrictions.approvalPolicy.' + field, 'Private value'))
    .toBe('Invalid gatekeeper policy: ' + expected);
});

it('does not tag variable derivation during publication', () => {
  const error = capture(() => Template.deriveVariablesFromContent(variables.map(v => '{{' + v.name + '}}').join(' ')));
  expect(error).toBeInstanceOf(Error);
  expect(refusedField(error)).toBeUndefined();
  expect(contentRejectionIssue(error)).toBeUndefined();
});

it.each(['allowPatterns', 'confirmPatterns', 'denyPatterns'])('publishes only exact parser diagnostics for %s', field => {
  for (const [pattern, detail] of [['', ' contains an empty pattern string'], ['p'.repeat(501), ' pattern exceeds maximum length of 500 characters']]) {
    const [issue] = getGatekeeperAuthoringIssues({gatekeeper: {externalRestrictions: {description: 'Example', [field]: [pattern]}}});
    const expected = 'Invalid gatekeeper policy: externalRestrictions.' + field + detail;
    expect(issue).toEqual({path: 'gatekeeper.externalRestrictions.' + field + '[0]', message: expected});
    expect(sourcePolicyMessage(issue.path, issue.message)).toBe(expected);
    expect(sourcePolicyMessage(issue.path, issue.message + ' private')).toBe('Invalid gatekeeper policy.');
  }
  expect(sourcePolicyMessage('gatekeeper.allow[0]', 'Invalid gatekeeper policy: allow contains an empty pattern string'))
    .toBe('Invalid gatekeeper policy.');
});

it('does not infer the goal range from a path or a diagnostic sentence', () => {
  const message = 'Invalid range for maxConcurrentGoals. Use an integer from 1 to ' + AGENT_LIMITS.MAX_GOALS + '.';
  const error = new ElementRequestValidationError([message], [{
    path: 'metadata.maxConcurrentGoals', reason: 'definition_unreadable', validationCode: 'UNKNOWN', message,
  }]);
  expect(displayRefusal(error)?.message).toBe('The definition did not pass validation.');
});
