/**
 * Thin wrapper around SecureYamlParser for extracting element metadata
 * from markdown frontmatter.
 *
 * Provides defaults for missing fields so callers always get a complete
 * FrontmatterData object without null checks.
 */

import path from 'node:path';
import { hasFrontmatterFraming, SecureYamlParser } from '../security/secureYamlParser.js';
import { SECURITY_LIMITS } from '../security/constants.js';
import { UnicodeValidator } from '../security/validators/unicodeValidator.js';
import { elementContentContext } from '../security/elementContentContext.js';
import { storedElementName } from './ElementNameKeys.js';
import { elementDescription } from './elementDescription.js';

export interface FrontmatterData {
  name: string;
  description: string;
  category?: string;
  version: string;
  author: string;
  tags: string[];
  [key: string]: unknown;
}

export class FrontmatterParser {
  /**
   * Extract metadata from raw markdown file content.
   * Uses SecureYamlParser.parse() which validates and sanitizes YAML.
   *
   * @param rawContent - Full file content including frontmatter delimiters
   * @returns Extracted metadata with defaults for missing fields
   */
  static extractMetadata(rawContent: string, elementType?: string, filePath?: string, importName?: string): FrontmatterData {
    const { category, ...data } = FrontmatterParser.readHeader(rawContent, elementType);

    // The index holds the stored name (canonical, or the type's one default), the same one the hydrated element carries.
    // A nameless definition is named by its filename stem, as the loader names it.
    const stem = filePath ? path.basename(filePath, path.extname(filePath)) : undefined;
    const blank = typeof data.name !== 'string' || !data.name.trim();
    const sourceName = importName !== undefined && blank ? importName : data.name;
    const normalizedName = storedElementName(sourceName, elementType, stem);
    const normalizedVersion = typeof data.version === 'string'
      ? FrontmatterParser.normalizeText(data.version)
      : '';
    const normalizedAuthor = typeof data.author === 'string'
      ? FrontmatterParser.normalizeText(data.author)
      : '';
    const normalizedCategory = typeof category === 'string' ? FrontmatterParser.normalizeText(category) : '';
    const normalizedTags = Array.isArray(data.tags) && data.tags.every((t: unknown) => typeof t === 'string')
      ? (data.tags as string[])
        .map(tag => FrontmatterParser.normalizeText(tag))
        .filter(tag => tag.length > 0)
      : [];

    return {
      ...data,
      name: normalizedName,
      description: UnicodeValidator.normalizeProse(elementDescription(data)),
      ...(normalizedCategory.trim() ? { category: normalizedCategory } : {}),
      version: normalizedVersion.length > 0
        ? normalizedVersion
        : '1.0.0',
      author: normalizedAuthor.length > 0
        ? normalizedAuthor
        : '',
      tags: normalizedTags,
    };
  }

  private static readHeader(content: string, elementType?: string): Record<string, unknown> {
    const contentContext = elementContentContext(elementType);
    // AgentManager also accepts a whole YAML mapping with the failsafe schema.
    // Other Markdown bodies must never be interpreted as card metadata.
    if (contentContext === 'agent' && !hasFrontmatterFraming(content)) {
      const data = SecureYamlParser.parseRawYaml(content, {
        maxSize: SECURITY_LIMITS.MAX_YAML_LENGTH, schema: 'failsafe', contentPolicy: 'structure-only', contentContext,
      });
      SecureYamlParser.checkMappingKeys(data);
      return data;
    }
    return SecureYamlParser.parse(content, { validateContent: true, validateFields: false, contentContext }).data;
  }

  private static normalizeText(value: string): string {
    return UnicodeValidator.normalize(value).normalizedContent;
  }
}
