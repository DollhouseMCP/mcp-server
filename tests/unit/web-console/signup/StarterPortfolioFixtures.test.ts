import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from '@jest/globals';
import { ElementType } from '../../../../src/portfolio/types.js';
import { SecureYamlParser } from '../../../../src/security/secureYamlParser.js';
import { isBundledElementFilename } from '../../../../src/storage/elementFileExtensions.js';
import { slugNameKey } from '../../../../src/storage/ElementNameKeys.js';
import { normalizeElementType } from '../../../../src/utils/elementTypeNormalization.js';
import {
  DEFAULT_STARTER_ELEMENT_SPECS, STARTER_ELEMENT_COUNT,
} from '../../../../src/web-console/signup/StarterElementSpecs.js';
import { STARTER_ENSEMBLE_MEMBERS } from '../../../helpers/starter-ensembles.js';

// Read every spec directly. A missing or unreadable fixture must fail the gate.
const fixtures = DEFAULT_STARTER_ELEMENT_SPECS.map(spec => ({
  ...spec, raw: readFileSync(spec.relativePath, 'utf8'),
}));
const hashes = JSON.parse(readFileSync('data/HASHES.json', 'utf8')).files as Record<string, string>;

// Scan the entire source (including YAML comments, examples and memory entries).
// Report categories only, so a failing CI log doesn't echo a leaked value.
const privatePatterns: Record<string, RegExp> = {
  email: /[\w.+-]+@[\w.-]+/u,
  path: /\/(?:Users|home)\/|\b[a-z]:[\\/]/iu,
  phone: /(?<![\w-])(?:\+?\d{1,3}[ .-]?)?(?:\(\d{2,4}\)|\d{2,4})[ .-]?\d{3,4}[ .-]?\d{4}(?!\w)|\b\d{3}[-.]\d{4}\b/u,
  credential: /\b(?:gh[pousr]_|github_pat_|sk[-_]|xox[baprs]-|AKIA|ASIA|AIza|glpat-|npm_)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b[a-f\d]{32,}\b/iu,
  secret: /\b(?:(?:api|access|auth|private|secret|client)[_-]?)?(?:token|key|secret|password)["']?\s*[:=]\s*\S|\bBearer\s+\S+/iu,
  host: /\b(?:localhost|(?:[\w-]+\.)+[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3})\b|\b(?:host(?:name)?|server)["']?\s*[:=]\s*\S|:\/\/[\w-]+/iu,
  handle: /@(?!DollhouseMCP(?![\w.-]))[\w.-]+/iu,
  identity: /\b(?:github[_-]?)?(?:author|org(?:ani[sz]ation)?|account|owner|handle|username|company)(?:[_-]?(?:name|handle))?["']?\s*[:=]\s*["']?(?!DollhouseMCP["']?\s*(?:$|[,}#]))[\w@-]+|\b[A-Z][\w-]+ (?:Inc|LLC|Ltd|Corp|GmbH)\b/imu,
};

function privacyFindings(raw: string): string[] {
  const text = raw
    .replaceAll(/[\w.+-]+@example\.(?:com|org|net)(?![\w.-])/giu, '')
    .replaceAll(/\b(?:docs|data)\/[\w/-]+\.md\b/gu, '') // repository paths, not hosts
    .replaceAll(/\b\d{4}-\d{2}-\d{2}\b/gu, '');
  return Object.entries(privatePatterns).filter(([, pattern]) => pattern.test(text)).map(([rule]) => rule);
}

describe('hosted starter fixtures', () => {
  it.each(fixtures)('$relativePath is project-authored, free of private identifiers and covered by the manifest', fixture => {
    const { raw, elementType, name, relativePath } = fixture;
    const metadata = elementType === 'memories'
      ? SecureYamlParser.parseRawYaml(raw).metadata as Record<string, unknown>
      : SecureYamlParser.parse(raw).data;
    expect(metadata.author).toBe('DollhouseMCP');
    if (typeof metadata.unique_id === 'string') {
      // Older persona IDs include the author's account after the timestamp.
      const account = /_\d{8}-\d{6}_(.+)$/u.exec(metadata.unique_id)?.[1];
      if (account) expect(account.toLowerCase()).toBe('dollhousemcp');
    }
    expect(normalizeElementType(String(metadata.type))).toBe(elementType);
    expect(slugNameKey(String(metadata.name))).toBe(name);
    expect(privacyFindings(raw)).toEqual([]);
    expect(hashes[relativePath.slice('data/'.length)]).toBe(createHash('sha256').update(raw).digest('hex'));
  });

  it.each([
    ['email', 'user@internal.test'], ['email', 'info@example.com.invalid'],
    ['path', '/Users/sample/notes'], ['path', '/home/sample'], ['path', 'C:\\Users\\sample'],
    ['credential', 'ghp_' + 'x'.repeat(36)], ['credential', '-----BEGIN PRIVATE KEY-----'],
    ['secret', 'api_key: sample'], ['secret', 'Authorization: Bearer sample'],
    ['phone', '+1 (202) 555-0100'], ['phone', '2025550100'], ['phone', '555-0100'],
    ['host', 'build-01.internal'], ['host', '192.0.2.13'], ['host', 'hostname: laptop'],
    ['handle', '@sample-user'], ['handle', '@DollhouseMCP-other'],
    ['identity', 'org: sample'], ['identity', 'organization: "Sample Labs"'],
    ['identity', 'github_org: sample'], ['identity', 'account_handle: sample'],
    ['identity', 'account: sample'], ['identity', 'author: anonymous'], ['identity', 'Sample LLC'],
  ])('rejects %s in example material', (rule, sample) => {
    expect(privacyFindings(sample)).toContain(rule);
  });

  it('permits only reserved example mail and project attribution', () => {
    expect(privacyFindings('user@example.com a@example.org b@example.net @DollhouseMCP\nauthor: DollhouseMCP')).toEqual([]);
  });

  it('fits the signup budget including frontmatter and covers the six types', () => {
    expect(STARTER_ELEMENT_COUNT).toBeLessThanOrEqual(25);
    expect(fixtures.reduce((bytes, item) => bytes + Buffer.byteLength(item.raw), 0)).toBeLessThanOrEqual(100_000);
    const counts = Object.fromEntries(Object.values(ElementType).map(type => [
      type, fixtures.filter(spec => spec.elementType === type).length,
    ]));
    expect(counts).toEqual({ personas: 4, skills: 6, templates: 3, agents: 2, memories: 3, ensembles: 3 });
  });

  it('seeds each typed dependency before the agent or ensemble that uses it', () => {
    const available = new Set<string>();
    const ensembles: Record<string, string[]> = {};
    for (const { elementType, name, raw } of fixtures) {
      if (elementType === 'ensembles') {
        const members = SecureYamlParser.parse(raw).data.elements as { element_name: string; element_type: string }[];
        ensembles[name] = members.map(member => member.element_name);
        for (const member of members) {
          expect(available).toContain(normalizeElementType(member.element_type) + '/' + member.element_name);
        }
      }
      if (elementType === 'agents') {
        const activates = SecureYamlParser.parse(raw).data.activates as Record<string, string[]>;
        for (const [type, dependencies] of Object.entries(activates)) {
          for (const dependency of dependencies) expect(available).toContain(type + '/' + dependency);
        }
      }
      available.add(elementType + '/' + name);
    }
    expect(available.size).toBe(STARTER_ELEMENT_COUNT);
    expect(ensembles).toEqual(STARTER_ENSEMBLE_MEMBERS);
  });

  it('keeps the advertised hosted and local counts in sync with both inventories', () => {
    const guide = 'docs/guides/public-beta-onboarding.md';
    const onboarding = readFileSync(guide, 'utf8');
    let localCount = 0;
    for (const type of Object.values(ElementType)) {
      const count = readdirSync('data/' + type).filter(name => isBundledElementFilename(name, type)).length;
      localCount += count;
      const heading = '### ' + type[0].toUpperCase() + type.slice(1) + ' (' + count + ')';
      expect(onboarding).toContain(heading);
      const table = onboarding.split(heading)[1].split('\n\n')[0];
      expect(table.split('\n').filter(row => row.startsWith('| '))).toHaveLength(count + 1);
    }
    for (const file of ['README.md', 'README.npm.md', guide]) {
      const docs = readFileSync(file, 'utf8');
      expect(docs.match(/\b(?:\d+|four) (?:bundled |local |starter |Dollhouse )+elements/giu)).toEqual([
        STARTER_ELEMENT_COUNT + ' starter elements', localCount + ' bundled elements',
      ]);
    }
  });
});
