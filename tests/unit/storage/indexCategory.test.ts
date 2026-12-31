import { describe, expect, it, jest } from '@jest/globals';
import { ContentValidator } from '../../../src/security/contentValidator.js';
import { SecureYamlParser } from '../../../src/security/secureYamlParser.js';
import { FrontmatterParser } from '../../../src/storage/FrontmatterParser.js';
import { MemoryMetadataExtractor } from '../../../src/storage/MemoryMetadataExtractor.js';

describe('file-backed index categories', () => {
  const frontmatter = (category: string) =>
    FrontmatterParser.extractMetadata('---\nname: Demo\ncategory: "' + category + '"\n---\n');
  const memory = (category: string) =>
    MemoryMetadataExtractor.extractMetadata('metadata:\n  name: Demo\n  category: "' + category + '"', 'demo.yaml', undefined, true);

  it.each([['frontmatter', frontmatter], ['memory', memory]] as const)(
    'normalizes %s categories and omits blank results', (_label, extract) => {
      expect(extract('Art\u200Es\u200F').category).toBe('Arts');
      expect(extract('\u200E\u200F')).not.toHaveProperty('category');
      expect(extract('  ')).not.toHaveProperty('category');
    });

  it('strips overrides and zero-width spaces even if they reach the extractors', () => {
    const category = 'Ca\u202Efe\u0301\u200B';
    // Raw YAML rejects these controls. Exercise the extractors independently of those checks.
    expect(() => frontmatter(category)).toThrow();
    expect(() => memory(category)).toThrow();
    const parsed = jest.spyOn(SecureYamlParser, 'parse').mockReturnValueOnce({ data: { category }, content: '' });
    const raw = jest.spyOn(SecureYamlParser, 'parseRawYaml').mockReturnValueOnce({ metadata: { category } });
    const controls = jest.spyOn(ContentValidator, 'validateYamlContent').mockReturnValueOnce(true);
    try {
      expect(frontmatter(category).category).toBe('Café');
      expect(memory(category).category).toBe('Café');
    } finally {
      parsed.mockRestore();
      raw.mockRestore();
      controls.mockRestore();
    }
  });
});
