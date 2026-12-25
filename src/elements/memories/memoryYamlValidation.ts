import * as yaml from 'js-yaml';
import { ContentValidator } from '../../security/contentValidator.js';
import { loadIssue, type LoadIssue } from '../../security/contentRejection.js';
import { UnicodeValidator } from '../../security/validators/unicodeValidator.js';
import { YamlValidation } from '../../security/yamlValidation.js';
import { MEMORY_CONSTANTS } from './constants.js';

const MEMORY_ENTRY_PROSE_FIELDS = new Set([
  'content',
  'sanitizedContent',
  'sanitizedPatterns',
]);

/**
 * Validate memory control fields while leaving entry prose to the trust-level
 * scanner. Auxiliary entry fields remain part of the blocking validation.
 */
export function validateMemoryControlFields(parsedYaml: Record<string, unknown>, report?: (issue: LoadIssue) => void): boolean {
  const controlFields = Object.fromEntries(
    Object.entries(parsedYaml).filter(([fieldName]) => fieldName !== 'entries')
  );
  const entries = Array.isArray(parsedYaml.entries)
    ? parsedYaml.entries.map(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
        return Object.fromEntries(
          Object.entries(entry).filter(([fieldName]) => !MEMORY_ENTRY_PROSE_FIELDS.has(fieldName))
        );
      })
    : parsedYaml.entries;
  // Capture field provenance while the existing serializer visits each value.
  // Only the whole control-document check below can refuse the document.
  const fields = new Map<string, string>();
  const paths = new WeakMap<object, (string | number)[]>();
  function observe(this: object, key: string, value: unknown): unknown {
    const parent = paths.get(this);
    const path = parent ? [...parent, Array.isArray(this) ? Number(key) : key] : [];
    if (value && typeof value === 'object') paths.set(value, path);
    if (typeof value === 'string') {
      const pattern = ContentValidator.blockedYamlPattern(UnicodeValidator.normalizeYamlText(value).normalizedContent);
      if (pattern && !fields.has(pattern)) fields.set(pattern, YamlValidation.displayPath(path));
    }
    return value;
  }
  let controlYaml: string;
  try {
    controlYaml = yaml.dump(
      { ...controlFields, entries },
      { schema: yaml.JSON_SCHEMA, noRefs: true, sortKeys: true, replacer: report ? observe : undefined }
    );

  } catch (error) {
    if (!(error instanceof yaml.YAMLException)) throw error;
    // Unsupported values must not disappear from the security validation input.
    return false;
  }
  return ContentValidator.validateYamlContent(controlYaml, MEMORY_CONSTANTS.MAX_YAML_SIZE, {
    onPattern: pattern => report?.(loadIssue((fields.get(pattern) ?? 'metadata') + ' contains a blocked YAML pattern')),
  });
}
