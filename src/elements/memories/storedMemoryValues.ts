import { isDeepStrictEqual } from 'node:util';
import * as yaml from 'js-yaml';
import { matchFrontmatterFrame, SecureYamlParser } from '../../security/secureYamlParser.js';
import { MEMORY_CONSTANTS } from './constants.js';
import { assertMemoryValues, correctStoredMemory } from './memoryValues.js';

type Fields = Record<string, unknown>;

export function storedMemoryFields(document: Fields): Fields {
  return document.metadata && typeof document.metadata === 'object' && !Array.isArray(document.metadata)
    ? document.metadata as Fields : document;
}

export function faithfulMemorySource(source: string, maxSize: number = MEMORY_CONSTANTS.LEGACY_MAX_YAML_SIZE): boolean {
  try {
    SecureYamlParser.parseRawYaml(matchFrontmatterFrame(source)?.frontmatter ?? source, {
      maxSize, contentPolicy: 'structure-only', numericPolicy: 'stored-memory-fidelity',
    });
    return true;
  } catch {
    // Only controls the optional rewrite or equality shortcut, never admission.
    return false;
  }
}

export function correctMemorySource(document: Fields): boolean {
  const original = structuredClone(document);
  correctStoredMemory(document);
  return !isDeepStrictEqual(structuredClone(document), original);
}

/** Decode a stored transfer before construction, preserving unchanged source bytes. */
export function prepareStoredMemory(source: string, mode: 'transfer' | 'object' = 'transfer'): string {
  const frame = matchFrontmatterFrame(source);
  if (source.startsWith('---')) SecureYamlParser.checkBody(frame?.body ?? source, 'memory');
  const document = SecureYamlParser.parseRawYaml(frame?.frontmatter ?? source, {
    maxSize: MEMORY_CONSTANTS.MAX_YAML_SIZE, contentPolicy: 'structure-only',
  });
  const changed = correctMemorySource(document);
  assertMemoryValues(storedMemoryFields(document));
  if (!changed || (mode === 'transfer' && !faithfulMemorySource(source))) return source;
  const body = yaml.dump(document, {schema: yaml.JSON_SCHEMA, noRefs: true, lineWidth: -1});
  return frame ? '---\n' + body + '---' + frame.body : body;
}

interface StoredTarget {
  readonly path: string;
  readonly content?: string;
}

/** Downloads may race local edits even when the remote matches the earlier snapshot. */
export function assertCurrentMemoryTarget(expected: StoredTarget, current?: StoredTarget): void {
  if (current?.path !== expected.path || current.content !== expected.content) {
    throw Object.assign(new Error('Memory changed during download'), {code: 'ECONTENTCONFLICT'});
  }
}
