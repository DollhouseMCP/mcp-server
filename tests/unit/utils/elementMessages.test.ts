import { describe, expect, it } from '@jest/globals';
import { ElementMessages } from '../../../src/utils/elementMessages.js';
import { ElementType } from '../../../src/portfolio/types.js';

describe('ElementMessages.listAvailable', () => {
  it('renders the list_elements call for memories', () => {
    expect(ElementMessages.listAvailable(ElementType.MEMORY))
      .toBe('Use { operation: "list_elements", params: { element_type: "memory" } } to see available memories.');
  });

  it('renders the list_elements call for personas', () => {
    expect(ElementMessages.listAvailable(ElementType.PERSONA))
      .toBe('Use { operation: "list_elements", params: { element_type: "persona" } } to see available personas.');
  });
});
