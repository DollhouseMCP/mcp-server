/** Ensemble validation, expression semantics, and condition audit events. */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { Ensemble } from '../../../../src/elements/ensembles/Ensemble.js';
import { EnsembleElement } from '../../../../src/elements/ensembles/types.js';
import { ENSEMBLE_LIMITS, ENSEMBLE_PATTERNS } from '../../../../src/elements/ensembles/constants.js';
import { CONDITIONS, exampleContext } from '../../../../src/elements/ensembles/context-examples.js';
import { evaluateCondition, isValidCondition, loosePrimitiveEquals } from '../../../../src/elements/ensembles/conditionEvaluator.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { createTestMetadataService } from '../../../helpers/di-mocks.js';
import type { MetadataService } from '../../../../src/services/MetadataService.js';

// Mock dependencies
jest.mock('../../../../src/security/securityMonitor.js');
jest.mock('../../../../src/utils/logger.js');

const metadataService: MetadataService = createTestMetadataService();

describe('Ensemble Condition Evaluator', () => {
  let ensemble: Ensemble;

  beforeEach(() => {
    jest.clearAllMocks();
    (SecurityMonitor.logSecurityEvent as jest.Mock) = jest.fn();

    ensemble = new Ensemble({
      name: 'Test Ensemble',
      description: 'Testing condition evaluation'
    }, [], metadataService);
  });

  describe('Valid Condition Syntax', () => {
    describe('Simple Comparisons', () => {
      it('should accept simple numeric comparison', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'priority > 80'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
        expect(ensemble.getElement('test-element')?.condition).toBe('priority > 80');
      });

      it('should accept equality comparison', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'role == primary'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept inequality comparison', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'status != disabled'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept less than or equal', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'priority <= 100'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept greater than or equal', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'priority >= 50'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });
    });

    describe('Logical Operators', () => {
      it('should accept AND operator', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'priority > 80 && role == primary'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept OR operator', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'priority > 80 || critical'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept negation operator', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: '!disabled'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept complex logical expression', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'priority > 80 && role == primary || override'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });
    });

    describe('Nested Expressions', () => {
      it('should accept parentheses for grouping', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: '(priority > 50 || critical) && !paused'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept deeply nested parentheses', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: '((priority > 80) && (role == primary)) || emergency'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept complex nested expression', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: '(priority >= 80 && !disabled) || (critical && override)'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });
    });

    describe('String Values', () => {
      it('should accept single-quoted strings', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: "environment == 'production'"
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept double-quoted strings', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'environment == "production"'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept strings with spaces', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'message == "hello world"'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });
    });

    describe('Property Access', () => {
      it('should accept dot notation', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'context.security_review == true'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept nested property access', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'user.profile.role == admin'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept hyphenated property names', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'feature-flag == enabled'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should accept underscored property names', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'user_role == administrator'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });
    });
  });

  describe('Invalid Expressions', () => {
    describe('Unsupported syntax', () => {
      it('should reject semicolons', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: "priority > 0; require('fs')"
        };

        expect(() => ensemble.addElement(element)).toThrow();
        expect(SecurityMonitor.logSecurityEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'ENSEMBLE_SUSPICIOUS_CONDITION',
            severity: 'HIGH'
          })
        );
      });

      it('should reject dollar signs', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'priority $ 50'
        };

        expect(() => ensemble.addElement(element)).toThrow();
      });

      it('should reject backticks', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'priority > `50`'
        };

        expect(() => ensemble.addElement(element)).toThrow();
      });

      it('should reject curly braces', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: '{priority: 50}'
        };

        expect(() => ensemble.addElement(element)).toThrow();
      });

      it.each(['array[0] == value', 'user@domain == admin', '#id == value'])(
        'rejects unsupported syntax before storage: %s',
        condition => {
          expect(() => ensemble.addElement({
            element_name: 'test-element', element_type: 'skill', role: 'support',
            priority: 50, activation: 'conditional', condition
          })).toThrow('Invalid activation condition syntax');
        }
      );
    });

    describe('Empty and Invalid Conditions', () => {
      it('rejects an explicitly empty condition instead of activating by default', () => {
        expect(() => ensemble.addElement({
          element_name: 'test-element', element_type: 'skill', role: 'support',
          priority: 50, activation: 'conditional', condition: ''
        })).toThrow('Invalid activation condition syntax');
        expect(ensemble.getElement('test-element')).toBeUndefined();
      });

      it('should reject whitespace-only condition', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: '   '
        };

        expect(() => ensemble.addElement(element)).toThrow();
      });
    });
  });

  describe('Edge Cases', () => {
    describe('Length Limits', () => {
      it('should accept condition at maximum length', () => {
        const maxCondition = 'a'.repeat(ENSEMBLE_LIMITS.MAX_CONDITION_LENGTH - 8) + ' > value';
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: maxCondition
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('rejects oversized conditions in full', () => {
        const oversizedCondition = 'a'.repeat(ENSEMBLE_LIMITS.MAX_CONDITION_LENGTH + 100);
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: oversizedCondition
        };

        expect(() => ensemble.addElement(element)).toThrow('Invalid activation condition syntax');
        expect(ensemble.getElement('test-element')).toBeUndefined();
      });

      it('should handle very long property names', () => {
        const longPropertyName = 'context.' + 'a'.repeat(100);
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: longPropertyName + ' == value'
        };

        if ((longPropertyName + ' == value').length <= ENSEMBLE_LIMITS.MAX_CONDITION_LENGTH) {
          expect(() => ensemble.addElement(element)).not.toThrow();
        }
      });
    });

    describe('Unicode and Special Characters', () => {
      it('should handle Unicode in string values', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'name == "José"'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should handle emoji in string values', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'status == "✓"'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should handle combining characters', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'name == "café"'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });
    });

    describe('Numeric Edge Values', () => {
      it('should handle zero', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'priority > 0'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should handle negative numbers', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'temperature > -10'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should handle decimal numbers', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'ratio > 0.5'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should handle large numbers', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'count < 1000000'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });
    });

    describe('Boolean Values', () => {
      it('should handle true literal', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'enabled == true'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should handle false literal', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'disabled == false'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should handle boolean variable', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'enabled'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should handle negated boolean', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: '!disabled'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });
    });

    describe('Whitespace Handling', () => {
      it('should handle multiple spaces', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: 'priority    >    80'
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });

      it('should handle leading/trailing whitespace', () => {
        const element: EnsembleElement = {
          element_name: 'test-element',
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: '  priority > 80  '
        };

        expect(() => ensemble.addElement(element)).not.toThrow();
      });
    });
  });

  describe('Condition Pattern Validation', () => {
    it('should validate against CONDITION_PATTERN regex', () => {
      const validPatterns = [
        'priority > 80',
        'role == "primary"',
        'enabled && !paused',
        '(priority >= 50) || critical',
        'context.flag == true',
        'user-type != guest'
      ];

      validPatterns.forEach(pattern => {
        expect(ENSEMBLE_PATTERNS.CONDITION_PATTERN.test(pattern)).toBe(true);
      });
    });

    it('should reject patterns with template literal characters', () => {
      // CONDITION_PATTERN blocks: backticks (`), dollar signs ($), and curly braces ({})
      const invalidPatterns = [
        'priority $ 50',           // Dollar sign - BLOCKED
        '{key: value}',            // Curly braces - BLOCKED
        'template`string`',        // Backticks - BLOCKED
        '${interpolation}',        // Template interpolation - BLOCKED
      ];

      invalidPatterns.forEach(pattern => {
        expect(ENSEMBLE_PATTERNS.CONDITION_PATTERN.test(pattern)).toBe(false);
      });
    });

    it.each([
      'priority @ 50', 'priority # 50', 'array[0] == value', 'value; eval()',
      'eval("code")', 'require("fs")', 'process.exit()', '__proto__.attack'
    ])('rejects %s even when the legacy character filter accepts it', condition => {
      expect(ENSEMBLE_PATTERNS.CONDITION_PATTERN.test(condition)).toBe(true);
      expect(ensemble['isValidCondition'](condition)).toBe(false);
    });
  });

  describe('Update Element Conditions', () => {
    beforeEach(() => {
      ensemble.addElement({
        element_name: 'existing-element',
        element_type: 'skill',
        role: 'support',
        priority: 50,
        activation: 'conditional',
        condition: 'priority > 50'
      });
    });

    it('should allow updating condition to valid expression', () => {
      expect(() => {
        ensemble.updateElement('existing-element', {
          condition: 'priority >= 80'
        });
      }).not.toThrow();

      expect(ensemble.getElement('existing-element')?.condition).toBe('priority >= 80');
    });

    it('should reject updating condition to invalid pattern', () => {
      expect(() => {
        ensemble.updateElement('existing-element', {
          condition: 'priority > 50; eval()'
        });
      }).toThrow();

      expect(ensemble.getElement('existing-element')?.condition).toBe('priority > 50');
    });

    it('should allow removing condition', () => {
      expect(() => {
        ensemble.updateElement('existing-element', {
          activation: 'always' // Change to always when removing condition
        });
      }).not.toThrow();

      // Condition should still be there unless explicitly set to undefined
      // Just verify update succeeded
      expect(ensemble.getElement('existing-element')).toBeDefined();
    });
  });

  describe('Security Event Logging', () => {
    it('should log security event for pattern-invalid condition', () => {
      jest.clearAllMocks();

      const element: EnsembleElement = {
        element_name: 'test-element',
        element_type: 'skill',
        role: 'support',
        priority: 50,
        activation: 'conditional',
        condition: "priority > 0; require('fs')"
      };

      try {
        ensemble.addElement(element);
      } catch {
        // Expected to throw
      }

      expect(SecurityMonitor.logSecurityEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'ENSEMBLE_SUSPICIOUS_CONDITION',
          severity: 'HIGH',
          source: 'Ensemble.addElement',
          details: expect.stringContaining('Suspicious activation condition')
        })
      );
    });

    it('should log security event when updating to invalid condition', () => {
      ensemble.addElement({
        element_name: 'existing-element',
        element_type: 'skill',
        role: 'support',
        priority: 50,
        activation: 'conditional',
        condition: 'priority > 50'
      });

      jest.clearAllMocks();

      try {
        ensemble.updateElement('existing-element', {
          condition: 'priority > 0; attack()'
        });
      } catch {
        // Expected to throw
      }

      expect(SecurityMonitor.logSecurityEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'ENSEMBLE_SUSPICIOUS_CONDITION',
          severity: 'HIGH',
          source: 'Ensemble.updateElement'
        })
      );
    });
  });

  describe('Performance Considerations', () => {
    it('should efficiently validate many conditions', () => {
      const startTime = Date.now();
      const iterations = 40; // Within ENSEMBLE_LIMITS.MAX_ELEMENTS (50)

      for (let i = 0; i < iterations; i++) {
        const element: EnsembleElement = {
          element_name: `test-element-${i}`,
          element_type: 'skill',
          role: 'support',
          priority: 50,
          activation: 'conditional',
          condition: `priority > ${i}`
        };

        ensemble.addElement(element);
      }

      const duration = Date.now() - startTime;

      // Should complete quickly (under 1 second for 40 conditions)
      expect(duration).toBeLessThan(1000);
      expect(ensemble.getElements().length).toBe(iterations);
    });

    it('should handle regex validation efficiently', () => {
      const startTime = Date.now();
      const pattern = ENSEMBLE_PATTERNS.CONDITION_PATTERN;

      // Test pattern matching performance
      for (let i = 0; i < 1000; i++) {
        pattern.test('priority > 80 && role == primary');
      }

      const duration = Date.now() - startTime;

      // Regex should be fast (under 100ms for 1000 tests)
      expect(duration).toBeLessThan(100);
    });
  });
});

describe('Condition language', () => {
  const scope = {
    ...exampleContext.context, ...exampleContext.element, ...exampleContext,
    user: { profile: { role: 'admin' } }, 'feature-flag': true,
    'primary-skill': { active: true }
  };
  const run = (condition: string) => evaluateCondition(condition, scope, ENSEMBLE_LIMITS.MAX_CONDITION_LENGTH);

  it('matches primitive equality and inequality across ordered pairs', () => {
    // Loose equality is not transitive. Both '' and '0' equal 0, but they differ as strings.
    type Scalar = Parameters<typeof loosePrimitiveEquals>[0];
    const cases: [Scalar, Scalar[]][] = [
      [null, [null, undefined]], [undefined, [null, undefined]],
      [false, [false, 0, '', '0']], [true, [true, 1, '1']],
      [0, [false, 0, '', '0']], [-0, [false, 0, '', '0']],
      [1, [true, 1, '1']], [5, [5, '5']],
      ['', [false, 0, '']], ['0', [false, 0, '0']],
      ['1', [true, 1, '1']], ['5', [5, '5']], ['text', ['text']], [NaN, []]
    ];
    for (const [left, matches] of cases) {
      for (const [right] of cases) {
        const expected = matches.includes(right);
        expect(loosePrimitiveEquals(left, right)).toBe(expected);
        // The evaluator independently rejects non-finite context values.
        if (!Number.isNaN(left) && !Number.isNaN(right)) {
          expect(evaluateCondition('left == right', { left, right }, 200)).toBe(expected);
          expect(evaluateCondition('left != right', { left, right }, 200)).toBe(!expected);
        }
      }
    }
  });

  it.each([
    'priority > 40', 'element.priority >= 80', 'context.security_review === true',
    "context.environment === 'production' || context.override",
    "state.activatedCount > 2 && element.role === 'support'",
    'dependencies.length === 2 && state.failedElements.length === 0',
    'element.element_name.length > 0', 'environment.NODE_ENV === undefined',
    'user.profile.role === "admin"', 'primary-skill.active && feature-flag',
    'context.missing === undefined', 'context.missing.child == null', 'missing !== null',
    'null == undefined && null !== undefined', 'true || false && false',
    '!(false || false) && !!true', '3 > 1 === true', '2 < 3 && 4 <= 4',
    '3.14 > -5 && +2 >= 2', '1e2 === 100', 'false == 0', '"5" == 5 && "5" !== 5',
    '5 != "6"', '0 === 8 - 4 * 2', '2 === 8 / 2 / 2',
    ' \n ( true\t&&\n !false ) ', '"José ✓" === \'José ✓\'',
    String.raw`"a\n\t\r\\b" == 'a\n\t\r\\b'`, String.raw`"a\"b" == 'a"b'`,
    String.raw`'it\'s' == "it's"`, '"constructor" === "constructor"',
    'true || 1 / 0 > 0', '!(false && 1 / 0 > 0)'
  ])('returns true for %s', condition => {
    expect(run(condition)).toBe(true);
  });

  it.each([
    '(true || false) && false', 'true && false || false', '1 >= 2', '1 <= 0',
    '1 === "1"', '0 != false', 'undefined === null', 'missing > 1',
    'state.activatedCount > 3 && element.role === "primary"'
  ])('returns false for %s', condition => {
    expect(run(condition)).toBe(false);
  });

  it('accepts and evaluates every exported condition example', () => {
    for (const group of Object.values(CONDITIONS)) {
      for (const condition of Object.values(group)) {
        expect(typeof run(condition)).toBe('boolean');
      }
    }
  });

  it('retains legacy aliases and protects reserved scope names from shared values', async () => {
    const condition = "name == element_name && type == element_type && priority == 80 && context.priority == 0 && " +
      "data_available && contextOwners.data_available == 'check' && activatedCount == failedCount";
    const ensemble = new Ensemble({ name: 'Aliases', activationStrategy: 'conditional' }, [{
      element_name: 'check', element_type: 'skill', activation: 'conditional', priority: 80, role: 'primary', condition
    }], metadataService);
    ensemble.setContextValue('priority', 0, 'check');
    ensemble.setContextValue('data_available', true, 'check');
    const result = await ensemble.runActivation(async () => {});
    expect(result.activatedElements).toEqual(['check']);
  });

  it('supports the legacy environment label without exposing host settings', async () => {
    const ensemble = new Ensemble({ name: 'Environment', activationStrategy: 'conditional' }, [{
      element_name: 'check', element_type: 'skill', activation: 'conditional', priority: 80, role: 'primary',
      condition: "priority >= 80 && environment == 'production' && context.environment === environment"
    }], metadataService);
    ensemble.setContextValue('environment', 'production', 'check');
    const result = await ensemble.runActivation(async () => {});
    expect(result.activatedElements).toEqual(['check']);
  });

  it('enforces the raw input limit before trimming and honors the hard cap', () => {
    expect(isValidCondition('true'.padEnd(200), 200)).toBe(true);
    expect(isValidCondition('true'.padEnd(201), 200)).toBe(false);
    expect(isValidCondition('true'.padStart(1000), 2000)).toBe(true);
    expect(isValidCondition('true'.padStart(1001), 2000)).toBe(false);
    expect(isValidCondition('true', Number.NaN)).toBe(false);
  });

  it('accepts the maximum nesting depth and rejects one more level', () => {
    const grouped = (n: number) => '('.repeat(n) + 'true' + ')'.repeat(n);
    expect(run(grouped(32))).toBe(true);
    expect(isValidCondition(grouped(33), 200)).toBe(false);
    expect(run('!'.repeat(32) + 'true')).toBe(true);
    expect(isValidCondition('!'.repeat(33) + 'true', 200)).toBe(false);
  });
});
