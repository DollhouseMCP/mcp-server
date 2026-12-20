/**
 * Unit tests for responseFormatter — Issue #668 name suggestion logic
 */
import { formatExceptionError, formatNotFoundError, formatUnavailableElementError, formatUnreadableElementError } from '../../../../src/handlers/element-crud/responseFormatter.js';
import { ElementType } from '../../../../src/portfolio/PortfolioManager.js';

describe('formatExceptionError', () => {
  it('should format a basic error message', () => {
    const error = new Error('Something went wrong');
    const result = formatExceptionError(error, 'create', ElementType.SKILL, 'test-skill');
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("Failed to create skill 'test-skill'");
    expect(text).toContain('Something went wrong');
  });

  describe('name suggestion for invalid characters (#668)', () => {
    const suggestionText = (message: string, type: ElementType, name: string) => {
      const result = formatExceptionError(new Error(message), 'create', type, name);
      return (result.content[0] as { text: string }).text;
    };

    it.each([
      ['corrects a name when the error mentions invalid characters', "Validation failed: Input contains invalid characters: '/', '@'", 'my/skill@test', 'my-skill-test'],
      ['collapses consecutive invalid characters into one hyphen', 'Input contains invalid characters', 'my///skill', 'my-skill'],
      ['trims leading and trailing hyphens', 'Input contains invalid characters', '@leading-trail@', 'leading-trail'],
      ['keeps valid characters while replacing invalid ones', 'Input contains invalid characters', 'my_skill@2024', 'my_skill-2024'],
    ])('%s', (_label, message, name, expected) => {
      expect(suggestionText(message, ElementType.SKILL, name)).toContain(`Suggested name: '${expected}'`);
    });

    it.each([
      ['the name has no invalid characters', 'Input contains invalid characters', ElementType.PERSONA, 'valid-name'],
      ['the name has only invalid characters', 'Input contains invalid characters', ElementType.SKILL, '/@/'],
      ['the error is unrelated to invalid characters', 'Element already exists', ElementType.SKILL, 'my/skill@test'],
    ])('does not suggest when %s', (_label, message, type, name) => {
      expect(suggestionText(message, type, name)).not.toContain('Suggested name');
    });
  });
});

describe('operation hints', () => {
  const text = (result: { content: unknown[] }) => (result.content[0] as { text: string }).text;

  it('names the list_elements call in a not-found error', () => {
    expect(text(formatNotFoundError(ElementType.PERSONA, 'p', 'list_elements')))
      .toContain('{ operation: "list_elements", params: { element_type: "persona" } }');
  });

  it.each([
    ['unavailable', formatUnavailableElementError],
    ['unreadable', formatUnreadableElementError],
  ])('names the query_logs call in the %s error', (_label, format) => {
    expect(text(format(ElementType.SKILL, 's', 'reason')))
      .toContain('{ operation: "query_logs", params: { level: "error" } }');
  });
});
