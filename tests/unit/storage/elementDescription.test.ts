import { describe, expect, it } from '@jest/globals';
import { elementDescription } from '../../../src/storage/elementDescription.js';

describe('elementDescription', () => {
  it('ignores inherited descriptions even when wrapped metadata takes precedence', () => {
    const metadata = Object.create({ description: 'Inherited' });
    expect(elementDescription({ metadata })).toBe('');
    expect(elementDescription({ metadata, description: 'Declared' }, true)).toBe('Declared');
    expect(elementDescription(Object.create({ description: 'Inherited' }))).toBe('');
    expect(elementDescription(Object.create({ metadata: { description: 'Inherited' } }))).toBe('');
  });

  it('honors the preferred source for own descriptions and skips blank strings', () => {
    const metadata = { description: 'Wrapped' };
    const source = { description: 'Root', metadata };
    expect(elementDescription(source)).toBe('Root');
    expect(elementDescription(source, true)).toBe('Wrapped');
    expect(elementDescription({ description: '  ', metadata })).toBe('Wrapped');
  });
});
