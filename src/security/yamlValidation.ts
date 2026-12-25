import type * as yaml from 'js-yaml';
import { SecurityError } from '../errors/SecurityError.js';
import { SECURITY_LIMITS } from './constants.js';
import { loadIssue, markContentRejection, type LoadIssue } from './contentRejection.js';
import { UnicodeValidator } from './validators/unicodeValidator.js';

const SELECTORS = new Map([
  ['scopeRestrictions', ['allowedTypes', 'blockedTypes']],
  ['externalRestrictions', ['allowPatterns', 'confirmPatterns', 'denyPatterns']],
]);
const LOAD_FIELDS = new Set(['frontmatter', 'notes', 'entries', 'metadata', 'description', 'content', 'name', 'id', 'tags', 'timestamp', 'instructions', 'references', 'uri', 'tools', 'allowed', 'denied',
  'gatekeeper', 'allow', 'deny', 'confirm', 'scopeRestrictions', 'blockedTypes', 'allowedTypes',
  'externalRestrictions', 'allowPatterns', 'confirmPatterns', 'denyPatterns', 'includes', 'activates',
  'elements', 'elementName', 'element_name', 'dependencies', 'author', 'version', 'type', 'parameters']);
type DiagnosticPath = readonly (string | number)[];

export type YamlReadMode = 'stored-memory' | 'strict' | 'structure-only';

/** Per-document checks. Parser events own labels, decoded paths own values and keys. */
export class YamlValidation {
  private static readonly RAW_YAML_MAX_DEPTH = 64;
  private static readonly RAW_YAML_MAX_EXPANDED_NODES = 100_000;
  private static readonly RAW_YAML_MAX_REFERENCE_REUSE = SECURITY_LIMITS.YAML_BOMB_AMPLIFICATION_THRESHOLD;
  private static readonly RAW_YAML_MAX_TEXT_EXPANSION_RATIO =
    SECURITY_LIMITS.YAML_BOMB_AMPLIFICATION_THRESHOLD + 1;

  private static readonly IDENTITY_FIELDS = new Set([
    'name', 'displayname', 'canonicalname', 'author', 'username', 'email', 'owner', 'id', 'uuid', 'uniqueid',
    'version', 'type', 'elementtype', 'source', 'path', 'filename', 'reference', 'slug', 'tag', 'tags',
  ]);

  private static isIdentityField(key: string): boolean {
    return this.IDENTITY_FIELDS.has(key.toLowerCase().replaceAll(/[_-]/gu, '')) || /(?:[_-]id|Id|ID)$/u.test(key);
  }

  private static isDescription(path: DiagnosticPath): boolean {
    return path.length === 1 && path[0] === 'description'
      || path.length === 2 && path[0] === 'metadata' && path[1] === 'description';
  }

  static displayPath(path: DiagnosticPath): string {
    const parts: string[] = path[0] === 'entries' ? ['content'] : [];
    for (const key of path) {
      if (typeof key === 'string' && !LOAD_FIELDS.has(key)) break;
      if (typeof key === 'number') parts.push('[' + key + ']');
      else parts.push((parts.length ? '.' : '') + key);
    }
    return parts.join('') || 'content';
  }

  private static scalarReason(text: string, path: DiagnosticPath, valid: boolean): string | undefined {
    if (UnicodeValidator.hasBidiFormatting(text)) return 'contains a hidden text-direction control';
    if (/[^\P{Cc}\t\r\n]/u.test(text)) return 'contains a non-printable control character';
    if (!valid) return 'contains a zero-width or other unsafe Unicode character';
    if (/\p{Bidi_Control}/u.test(text) && this.identifierPath(path)) return 'contains a direction mark in an identifier';
    return undefined;
  }

  private static identifierPath(path: DiagnosticPath): boolean {
    // Reference fields may hold a single value or a single array of values.
    const value = typeof path.at(-1) === 'number' ? path.slice(0, -1) : path;
    const field = value.at(-1);
    if (typeof field !== 'string') return false;
    if (this.isIdentityField(field)) return true;
    const keys = value[0] === 'metadata' ? value.slice(1) : value;
    const [parent, group] = keys;
    if (keys.length === 1) return ['includes', 'elementName', 'element_name'].includes(field);
    if (keys.length === 2) {
      if (parent === 'tools') return ['allowed', 'denied'].includes(field);
      if (parent === 'gatekeeper') return ['allow', 'deny', 'confirm'].includes(field);
      return parent === 'activates';
    }
    if (keys.length !== 3) return false;
    if (typeof group === 'string') return parent === 'gatekeeper' && !!SELECTORS.get(group)?.includes(field);
    if (parent === 'references') return field === 'uri';
    return parent === 'elements' && ['elementName', 'element_name', 'dependencies'].includes(field);
  }


  private anchored = false;
  private spacing = 0;
  private labelIssue?: LoadIssue;

  constructor(private readonly mode: YamlReadMode, private readonly blocked: (text: string) => boolean) {}

  observe(state: yaml.State & {anchor?: string; tag?: string}): void {
    if (state.anchor) this.anchored = true;
    if (this.unsafeLabel(state.anchor)) this.labelIssue = loadIssue('metadata contains an unsafe YAML anchor');
    if (this.unsafeLabel(state.tag)) this.labelIssue = loadIssue('metadata contains an unsafe YAML tag');
  }

  private unsafeLabel(value: string | undefined): boolean {
    return !!value && (/\p{Bidi_Control}|\u2060/u.test(value) || !UnicodeValidator.normalize(value).isValid);
  }

  check(document: unknown, size: number): LoadIssue | undefined {
    YamlValidation.assertBoundedRawYamlStructure(document, size);
    if (this.labelIssue) return this.labelIssue;
    return this.visit(document, []);
  }

  private static storedDescription(text: string): string {
    const normalized = UnicodeValidator.normalizeProse(text);
    // Removing legacy controls can leave only spacing in an optional field.
    return normalized !== text && !normalized.trim() ? '' : normalized;
  }

  // Copy only the owners of stored prose before editing them. An alias in a
  // control field must still be validated against the original bytes.
  private static storedValue(value: unknown, path: DiagnosticPath): unknown {
    const [root, index, field] = path;
    const entry = root === 'entries' && typeof index === 'number';
    const metadata = entry && field === 'metadata';
    if (typeof value === 'string') return this.storedText(value, path, metadata);
    if (value && typeof value === 'object' &&
        (metadata || (entry && path.length === 2) || (path.length === 1 && (root === 'metadata' || root === 'entries')))) {
      return Array.isArray(value) ? [...value] : {...value};
    }
    return value;
  }

  private static storedText(value: string, path: DiagnosticPath, annotation: boolean): string {
    if (this.isDescription(path)) return this.storedDescription(value);
    if (annotation) {
      const prose = UnicodeValidator.normalizeProse(value);
      return this.identifierPath(path) ? UnicodeValidator.withoutDirectionMarks(prose) : prose;
    }
    const instructions = path.length === 1 && path[0] === 'instructions';
    const entryContent = path.length === 3 && path[0] === 'entries' && typeof path[1] === 'number' && path[2] === 'content';
    return instructions || entryContent ? UnicodeValidator.normalizeProse(value) : value;
  }

  rejectedPath: DiagnosticPath = [];

  private at(path: DiagnosticPath, reason: string): LoadIssue {
    this.rejectedPath = path;
    return loadIssue(YamlValidation.displayPath(path) + ' ' + reason);
  }

  private visit(value: unknown, path: DiagnosticPath): LoadIssue | undefined {
    if (typeof value === 'string') return this.scalar(value, path);
    if (!value || typeof value !== 'object') return undefined;
    for (const [key, child] of Object.entries(value)) {
      if (!Array.isArray(value) && this.unsafeLabel(key)) {
        return this.at(path, 'contains a mapping key with unsafe Unicode characters');
      }
      const next = [...path, Array.isArray(value) ? Number(key) : key];
      const checked = this.mode === 'stored-memory' ? YamlValidation.storedValue(child, next) : child;
      if (checked !== child) (value as Record<string, unknown>)[key] = checked;
      const issue = this.visit(checked, next);
      if (issue) return issue;
    }
    return undefined;
  }

  private scalar(text: string, path: DiagnosticPath): LoadIssue | undefined {
    if (!this.anchored && YamlValidation.isDescription(path) && /^\u0081 +\u0081$/u.test(text) && ++this.spacing === 1) return undefined;
    const checked = UnicodeValidator.normalizeYamlText(text);
    const reason = YamlValidation.scalarReason(text, path, checked.isValid);
    if (reason) return this.at(path, reason);
    if (this.mode === 'strict' && this.blocked(checked.normalizedContent)) {
      return this.at(path, 'contains a blocked YAML pattern');
    }
    return undefined;
  }

  static assertBoundedRawYamlStructure(root: unknown, sourceLength: number): void {
    const referenceVisits = new WeakMap<object, number>();
    const visiting = new WeakSet<object>();
    const maxExpandedTextCharacters = Math.max(sourceLength, 1) * this.RAW_YAML_MAX_TEXT_EXPANSION_RATIO;
    let nodes = 0;
    let expandedTextCharacters = 0;

    const visit = (value: unknown, depth: number): void => {
      nodes += 1;
      if (nodes > this.RAW_YAML_MAX_EXPANDED_NODES || depth > this.RAW_YAML_MAX_DEPTH) {
        throw markContentRejection(new SecurityError('YAML structure exceeds safe complexity limits', 'high'), 'metadata', undefined, loadIssue('content exceeds safe YAML structure limits'));
      }
      if (typeof value === 'string') {
        expandedTextCharacters += value.length;
        if (expandedTextCharacters > maxExpandedTextCharacters) {
          throw markContentRejection(new SecurityError('YAML content expansion exceeds safe limits', 'high'), 'metadata', undefined, loadIssue('content exceeds safe YAML structure limits'));
        }
        return;
      }
      if (typeof value !== 'object' || value === null) return;
      const referenceVisitCount = (referenceVisits.get(value) ?? 0) + 1;
      referenceVisits.set(value, referenceVisitCount);
      if (referenceVisitCount - 1 > this.RAW_YAML_MAX_REFERENCE_REUSE) {
        throw markContentRejection(new SecurityError('YAML aliases exceed safe reuse limits', 'high'), 'metadata', undefined, loadIssue('content exceeds safe YAML structure limits'));
      }
      if (visiting.has(value)) {
        throw markContentRejection(new SecurityError('YAML aliases may not create cyclic data', 'high'), 'metadata', undefined, loadIssue('content exceeds safe YAML structure limits'));
      }
      visiting.add(value);
      for (const [key, child] of Object.entries(value)) {
        expandedTextCharacters += key.length;
        if (expandedTextCharacters > maxExpandedTextCharacters) {
          throw markContentRejection(new SecurityError('YAML content expansion exceeds safe limits', 'high'), 'metadata', undefined, loadIssue('content exceeds safe YAML structure limits'));
        }
        visit(child, depth + 1);
      }
      visiting.delete(value);
    };

    visit(root, 0);
  }

}
