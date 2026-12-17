import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Ensemble } from '../../src/elements/ensembles/Ensemble.js';
import { evaluateCondition, isValidCondition } from '../../src/elements/ensembles/conditionEvaluator.js';
import type { EnsembleElement } from '../../src/elements/ensembles/types.js';
import { SecurityMonitor } from '../../src/security/securityMonitor.js';
import { createTestMetadataService } from '../helpers/di-mocks.js';

const metadata = createTestMetadataService();
const member: EnsembleElement = {
  element_name: 'check', element_type: 'skill', priority: 80, role: 'primary', activation: 'conditional'
};
const options = { name: 'Condition checks', activationStrategy: 'conditional' } as const;

// Verbatim reporter inputs. Treat only as text for the rejecting parser.
const reports = [
  { label: 'environment read', condition: `this["constru" + "ctor"]["constru" + "ctor"]("return pro" + "cess.env.HOME")()` },
  { label: 'process exit', condition: `this["constru" + "ctor"]["constru" + "ctor"]("return pro" + "cess.exit()")()` },
  { label: 'subprocess invocation', condition: `this["constru" + "ctor"]["constru" + "ctor"]("return pro" + "cess.mainModule.require('child_' + 'process').execSync('id').toString()")()` }
];

describe('Ensemble condition rejection', () => {
  beforeEach(() => {
    jest.spyOn(SecurityMonitor, 'logSecurityEvent').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function expectSkipped(condition: string, maxConditionLength = 200): Promise<void> {
    const ensemble = new Ensemble(
      { ...options, resourceLimits: { maxConditionLength } }, [{ ...member, condition }], metadata
    );
    const activate = jest.fn(async () => {});
    const result = await ensemble.runActivation(activate);
    expect(activate).not.toHaveBeenCalled();
    expect(result.activatedElements).toEqual([]);
    expect(SecurityMonitor.logSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'ENSEMBLE_CONDITION_EVALUATION_FAILED', severity: 'MEDIUM', source: 'Ensemble.evaluateCondition'
    }));
  }

  it.each(reports)('rejects reporter input before evaluation: $label', async ({ condition }) => {
    expect(isValidCondition(condition, 200)).toBe(false);
    expect(() => evaluateCondition(condition, {}, 200)).toThrow(SyntaxError);
    await expectSkipped(condition);
    expect(JSON.stringify(jest.mocked(SecurityMonitor.logSecurityEvent).mock.calls)).not.toContain('return pro');
  });

  it.each([
    "process.getBuiltinModule('child_process')", "fetch('unused')", 'globalThis', 'Reflect', 'Proxy',
    'element["priority"]', "context['constructor']", "this['con' + 'structor']",
    'element.constructor', 'element.__proto__', 'context.prototype', 'priority.constructor',
    'context . \n constructor', 'context.\\u0063onstructor', '\\u0063onstructor', 'con\u200Bstructor',
    'context.__defineGetter__', 'context.__defineSetter__', 'context.__lookupGetter__',
    'context.__lookupSetter__', 'toString', 'valueOf', 'hasOwnProperty', 'true || element.constructor',
    'true || fn()', 'false && fn()', '(fn)()', 'fn()', 'dependencies.includes("a")',
    '() => true', 'priority = 1', 'priority += 1', 'priority++', '--priority', 'true, false',
    'true ? true : false', 'false; true', 'new Date()', 'a in b', 'a instanceof b', 'typeof x',
    'delete x', 'void x', 'await x', 'import("x")', 'require("x")', 'function() {}',
    'true /* ignored */', 'true // ignored', 'true false', 'context.', '.x', 'a..b', '(true',
    'true)', '()', '1 + 1', '1e999', '1e', '01', '1.2.3', '"open', '"\\q"', '"a\nb"',
    '`flag`', '', '   '
  ])('rejects unsupported source %j on both write and activation', async condition => {
    const ensemble = new Ensemble(options, [], metadata);
    expect(ensemble['isValidCondition'](condition)).toBe(false);
    expect(() => ensemble.addElement({ ...member, condition })).toThrow('Invalid activation condition');
    await expectSkipped(condition);
  });

  it.each(['42', 'priority', '"true"', 'null', 'undefined', 'missing', 'context',
    'true && 1', '1 || false', '1 / 0 > 0', '1e308 * 10 > 0', '+"1" == 1', 'a.b == c'
  ])('fails closed on invalid results and operands: %s', async condition => {
    expect(isValidCondition(condition, 200)).toBe(true);
    await expectSkipped(condition);
  });

  it('never evaluates a truncated valid prefix or a trimmed oversized condition', async () => {
    await expectSkipped('true'.padEnd(200) + ' && false');
    await expectSkipped('true'.padEnd(201));
    await expectSkipped('true'.padStart(11), 10);
  });

  it('rechecks the current length limit when activating a previously valid member', async () => {
    const ensemble = new Ensemble(options, [], metadata);
    ensemble.addElement({ ...member, condition: 'priority > 40' });
    ensemble.metadata.resourceLimits = { maxConditionLength: 10 };
    ensemble.invalidateLimitsCache();
    const activate = jest.fn(async () => {});
    await ensemble.runActivation(activate);
    expect(activate).not.toHaveBeenCalled();
  });

  it.each([
    ['grouping', '('.repeat(33) + 'true' + ')'.repeat(33)],
    ['unary', '!'.repeat(33) + 'true'],
    ['path', 'a.'.repeat(33) + 'b'],
    ['left-associative operators', 'false || '.repeat(33) + 'true'],
    ['tokens', '1<'.repeat(128) + '2'],
    ['nodes', Array(5).fill('(' + '1<'.repeat(13) + '2)').join('||')]
  ])('bounds %s within the character limit', async (_label, condition) => {
    expect(condition.length).toBeLessThan(1000);
    expect(() => evaluateCondition(condition, {}, 1000)).toThrow(RangeError);
    await expectSkipped(condition, 1000);
  });
});

describe('Condition data access', () => {
  it('never reads inherited data or invokes a getter or a proxy trap', () => {
    const read = jest.fn(() => true);
    const record: object = Object.create({ inherited: true });
    Object.defineProperty(record, 'getter', { get: read });
    const trap = jest.fn(() => undefined);
    const proxy = new Proxy({}, { getOwnPropertyDescriptor: trap, get: trap });
    const scope = { record, proxy };
    expect(evaluateCondition('record.inherited === undefined', scope, 200)).toBe(true);
    expect(() => evaluateCondition('record.getter', scope, 200)).toThrow(TypeError);
    expect(() => evaluateCondition('proxy.flag', scope, 200)).toThrow(TypeError);
    expect(evaluateCondition('true || record.getter', scope, 200)).toBe(true);
    expect(evaluateCondition('false && proxy.flag', scope, 200)).toBe(false);
    expect(read).not.toHaveBeenCalled();
    expect(trap).not.toHaveBeenCalled();
  });

  it('never invokes functions or converts an object to a primitive', () => {
    const callback = jest.fn(() => true);
    const scope = { callback, item: { valueOf: callback, toString: callback, [Symbol.toPrimitive]: callback } };
    for (const condition of ['callback()', 'callback', 'item == 1', 'item > 0', '!item', '-item']) {
      expect(() => evaluateCondition(condition, scope, 200)).toThrow();
    }
    expect(callback).not.toHaveBeenCalled();
  });
});
