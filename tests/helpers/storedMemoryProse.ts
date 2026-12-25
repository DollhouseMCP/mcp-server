import yaml from 'js-yaml';
import { SecureYamlParser } from '../../src/security/secureYamlParser.js';

// Expected stored values after hydration and a normal save. Develop stripped
// LRM and the file index refused marked descriptions. Both stores now agree.
export const storedProse = [
  ...['2028', '2029', '0085', 'FEFF', '202E', '2066', '0000', '0001', '0086', '200B', '200E'].map(hex => ({
    label: hex, text: 'a' + String.fromCodePoint(Number.parseInt(hex, 16)) + 'b', expected: hex === '200E' ? 'a\u200eb' : 'ab',
  })),
  {label: 'joined', text: 'requ\u2028ire(example)', expected: 'require(example)'},
];

export function storedBody(name: string, text: string): string {
  return '---\nname: ' + name + '\ndescription: Safe\n---\n' + text;
}

// Use escaped scalars so PostgreSQL text can represent the same bytes as files.
export function storedScalar(text: string): string {
  return JSON.stringify(text).replaceAll(/[^\p{ASCII}]/gu, char => String.raw`\u` + char.codePointAt(0)!.toString(16).padStart(4, '0'));
}

export function withEntrySource(document: string, source: string, content?: string): string {
  const parsed = SecureYamlParser.parseRawYaml(document, {schema: 'json', contentPolicy: 'structure-only'}) as {entries: {metadata?: Record<string, unknown>; content: string}[]};
  const entry = parsed.entries[0];
  entry.metadata = {...entry.metadata, source};
  if (content !== undefined) entry.content = content;
  return yaml.dump(parsed, {lineWidth: -1, noRefs: true});
}

export const storedSourceEdits = [
  {edit: 'unrelated', expected: 'ab'},
  {edit: 'correcting', expected: 'corrected'},
];
