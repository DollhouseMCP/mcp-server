import { clientReadFailureReason } from '../../../src/elements/base/ElementReadError.js';
import { describe, expect, it } from '@jest/globals';
import { getGatekeeperAuthoringIssues, getGatekeeperDiagnostics, sanitizeGatekeeperPolicy } from '../../../src/handlers/mcp-aql/policies/ElementPolicies.js';
import { SecureYamlParser } from '../../../src/security/secureYamlParser.js';
import { InputNormalizer } from '../../../src/security/InputNormalizer.js';
import { SerializationService } from '../../../src/services/SerializationService.js';
import { slugNameKey } from '../../../src/storage/ElementNameKeys.js';
import { ContentValidator } from '../../../src/security/contentValidator.js';
import { UnicodeValidator } from '../../../src/security/validators/unicodeValidator.js';

const readStored = (source: string) => SecureYamlParser.parseRawYaml(source, {
  maxSize: 4096, schema: 'json', contentPolicy: 'stored-memory',
});

describe('stored refusal messages', () => {
  it('reports the strict framed field without returning its value', () => {
    expect.assertions(1);
    try {
      SecureYamlParser.parse('---\ndescription: "requ\\u200eire(secret)"\n---\nBody');
    } catch (error) {
      expect(clientReadFailureReason(error)).toBe('description contains a blocked YAML pattern');
    }
  });

  it.each([
    ['description: "requ\\u200eire(example)"', 'description contains a blocked YAML pattern'],
    ['description: &аnchor secret', 'metadata contains an unsafe YAML anchor'],
    ['"gatekeeper.deny": ["secret\\u200E"]\nname: "secret\\0"', 'name contains a non-printable control character'],
    ['references: {uri: "secret\\u200F"}\nname: "secret\\0"', 'name contains a non-printable control character'],
    ['gatekeeper: [{deny: ["secret\\u200F"]}]\nname: "secret\\0"', 'name contains a non-printable control character'],
    ['entries: [{}, {}, {content: "secret\u0000end"}]', 'content contains a non-printable control character'],
    ['metadata: {description: "safe\\u200E", tools: {allowed: ["secret\\u200F"]}}', 'metadata.tools.allowed[0] contains a direction mark in an identifier'],
    ['"entries[9].secret": "secret\\u2066"', 'content contains a hidden text-direction control'],
    ['gatekeeper: {externalRestrictions: {denyPatterns: ["secret\\u061C"]}}', 'gatekeeper.externalRestrictions.denyPatterns[0] contains a direction mark in an identifier'],
  ])('uses only known keys and real indexes for %s', (source, expected) => {
    expect.assertions(1);
    try {
      SecureYamlParser.parseRawYaml(source);
    } catch (error) {
      expect(clientReadFailureReason(error)).toBe(expected);
    }
  });
});

describe('script detection', () => {
  it.each(['Привет мир', 'мой-навык', 'Привет 2', 'Жизнь ×÷¿¡ªº'])('ignores neutral characters in %s', name => {
    expect(UnicodeValidator.normalize(name).detectedIssues ?? []).not.toContain('Mixed script usage detected: LATIN, CYRILLIC');
  });

  it.each(['Аdmin', 'Hello Жизнь', 'café Жизнь'])('detects Latin and Cyrillic letters in %s', name => {
    expect(UnicodeValidator.normalize(name).severity).toBe('high');
  });
});

describe.each(['validateYamlContent', 'validateYamlStructure'] as const)('%s', method => {
  it.each(['061c', '200e', '200f'])('admits U+%s only in prose values', hex => {
    for (const mark of [String.fromCodePoint(Number.parseInt(hex, 16)), '\\u' + hex]) {
      for (const key of ['content', 'description', 'instructions']) {
        expect(ContentValidator[method](key + ': "שלום ' + mark + 'العربية"')).toBe(true);
      }
      for (const field of ['name', 'id', 'author', 'unique_id', 'version', 'path']) {
        expect(ContentValidator[method](field + ': "a' + mark + 'b"')).toBe(false);
      }
      expect(ContentValidator[method]('tags: ["a' + mark + 'b"]')).toBe(false);
      expect(ContentValidator[method]('"a' + mark + 'b": text')).toBe(false);
    }
  });

  it.each(['061c', '200e', '200f'])('rejects U+%s in reference URIs and tool lists only at definition paths', hex => {
    for (const mark of [String.fromCodePoint(Number.parseInt(hex, 16)), '\\u' + hex]) {
      const marked = 'read' + mark + '_file';
      for (const field of [
        'references: [{type: portfolio, uri: "portfolio://skills/' + marked + '"}]',
        'tools: {allowed: ["' + marked + '"]}',
        'tools: {allowed: [read_file], denied: ["' + marked + '"]}',
      ]) {
        expect(ContentValidator[method](field)).toBe(false);
        expect(ContentValidator[method]('metadata: {' + field + '}')).toBe(false);
        expect(ContentValidator[method]('parameters: {' + field + '}')).toBe(true);
      }
      const prose = 'references: [{uri: "portfolio://skills/read", title: "' + marked + '", description: "' + marked + '"}]';
      expect(ContentValidator[method](prose)).toBe(true);
      expect(ContentValidator[method]('metadata: {' + prose + '}')).toBe(true);
    }
  });

  it.each(['061c', '200e', '200f'])('checks U+%s in gatekeeper selectors at definition paths', hex => {
    for (const mark of [String.fromCodePoint(Number.parseInt(hex, 16)), '\\u' + hex]) {
      const selector = '["safe", "read' + mark + '_file"]';
      const policies = [
        ...['allow', 'confirm', 'deny'].map(key => key + ': ' + selector),
        ...['allowedTypes', 'blockedTypes'].map(key => 'scopeRestrictions: {' + key + ': ' + selector + '}'),
        ...['allowPatterns', 'confirmPatterns', 'denyPatterns'].map(key =>
          'externalRestrictions: {description: Safe, ' + key + ': ' + selector + '}'),
      ];
      for (const policy of policies) {
        const field = 'gatekeeper: {' + policy + '}';
        expect(ContentValidator[method](field)).toBe(false);
        expect(ContentValidator[method]('metadata: {' + field + '}')).toBe(false);
        expect(ContentValidator[method]('parameters: {' + field + '}')).toBe(true);
      }
      const prose = 'gatekeeper: {externalRestrictions: {description: "a' + mark + 'b", denyPatterns: ["Read:*"]}}';
      expect(ContentValidator[method](prose)).toBe(true);
      expect(ContentValidator[method]('metadata: {' + prose + '}')).toBe(true);
    }
  });

  it.each(['202a', '202b', '202c', '202d', '202e', '2066', '2067', '2068', '2069'])('rejects literal and escaped U+%s', hex => {
    for (const control of [String.fromCodePoint(Number.parseInt(hex, 16)), '\\u' + hex]) {
      expect(ContentValidator[method]('description: "a' + control + 'b"')).toBe(false);
    }
  });

  it('permits multilingual plain, escaped, flow and block scalar values', () => {
    expect(ContentValidator[method]('name: Пpивeт\nitems: [λόγος, "A\\u0410"]\ntext: |\n  Привет мир\n')).toBe(true);
  });

  it.each([
    'nаme: value', 'a: [{Жz: value}]', '"n\\u0430me": value', 'a: !!руthon/object value',
    'a: !tаg value', 'a: !<%D0%B0> value', 'name: "a\\u2060b"', 'a: &nаme value', 'name: a\u200bb', 'name: a\u202eb', 'name: a\u0001b',
    'name: "a\\u200bb"', 'name: "a\\u202eb"', 'name: "a\\x01b"', 'a: ["\\uD800"]',
  ])('refuses unsafe YAML %j', source => {
    expect(ContentValidator[method](source)).toBe(false);
  });
});

it.each(['200e', '200f', '061c'])('checks decoded U+%s splits only under strict YAML policy', hex => {
  const decoded = String.fromCodePoint(Number.parseInt(hex, 16));
  for (const mark of [decoded, '\\u' + hex]) {
    const source = 'description: "requ' + mark + 'ire(example)"';
    const framed = '---\n' + source + '\n---\nBody';
    const expected = 'requ' + decoded + 'ire(example)';
    expect(() => SecureYamlParser.parse(framed)).toThrow();
    expect(() => SecureYamlParser.parseRawYaml(source)).toThrow();
    expect(SecureYamlParser.parseRawYaml(source, {contentPolicy: 'structure-only'}).description).toBe(expected);
    for (const input of [source, framed]) {
      const service = new SerializationService();
      expect(() => service.parseFrontmatter(input, {validateContent: true})).toThrow();
      expect(service.parseFrontmatter(input, {validateContent: false}).data.description).toBe(expected);
    }
    const reference = 'elementName: "a' + mark + 'b"';
    expect(ContentValidator.validateYamlStructure(reference)).toBe(false);
    expect(ContentValidator.validateYamlStructure('metadata: {elements: [{' + reference + '}]}')).toBe(false);
    expect(ContentValidator.validateYamlStructure('parameters: {' + reference + ', includes: ["a' + mark + 'b"]}')).toBe(true);
  }
});

it.each(['\u200e', '\u200f', '\u061c'])('diagnoses marked selectors on object input %j', mark => {
  const deny = ['delete_element', 'edit' + mark + '_element'];
  const gatekeeper = {deny};
  expect(getGatekeeperAuthoringIssues({gatekeeper})).toMatchObject([{path: 'gatekeeper.deny[1]'}]);
  expect(sanitizeGatekeeperPolicy(gatekeeper, 'Example', 'agent')).toBeUndefined();
  expect(getGatekeeperDiagnostics(gatekeeper)).toBeDefined();
  const externalRestrictions = {description: 'a' + mark + 'b', denyPatterns: ['Read:*']};
  expect(sanitizeGatekeeperPolicy({externalRestrictions}, 'Example', 'agent')).toMatchObject({externalRestrictions});
});

it('reports only the rejected mapping path and bounds diagnostic alias traversal', () => {
  const locate = (source: string) => {
    try {
      SecureYamlParser.parseRawYaml(source, {schema: 'json', maxSize: 1024, contentPolicy: 'structure-only'});
    } catch (error) {
      return SecureYamlParser.rejectedMappingPath(error);
    }
    throw new Error('Expected a rejected document');
  };
  expect(locate('entries: [{tags: ["a\\u200eb"]}]')).toEqual({path: 'content.entries[0].tags[0]', entry: true});
  expect(locate('entries: [safe, {content: "a\\uFEFFb"}]')).toEqual({path: 'content.entries[1].content', entry: true});
  const root = {path: 'content', entry: false};
  expect(locate('entries: &loop [*loop]')).toEqual(root);
  expect(locate('"entries[9].content": "hidden\\uFEFFvalue"')).toEqual(root);
  expect(locate('entries: {"0": "bad\\uFEFFvalue"}')).toEqual({path: 'content.entries', entry: false});
  expect(locate('entries: [{metadata: {unknown: ["bad\\uFEFFvalue"]}}]')).toEqual({path: 'content.entries[0].metadata', entry: true});
  expect(locate('שלום: a: b')).toBeUndefined();
  expect(locate('Ordinary prose')).toBeUndefined();
});

it.each(['\u2028', '\u2029', '\u0085', '\uFEFF', '\\N', '\\L', '\\P', '\\x85', '\\U0000FEFF'])(
  'scans joined stored memory prose while preserving unrelated fields %j', separator => {
    const recover = (source: string) => readStored(source);
    const source = 'description: "a' + separator + 'b"\nentries: [{content: "x' + separator + 'y"}]';
    expect(recover(source)).toEqual({description: 'ab', entries: [{content: 'xy'}]});
    expect(recover('entries: [{content: "requ' + separator + 'ire(example)"}]').entries).toEqual([{content: 'require(example)'}]);
    const extra = 'instructions: "x' + separator + 'y"\nentries: [{metadata: {source: "a' + separator + 'b"}}]';
    expect(recover(extra)).toEqual({instructions: 'xy', entries: [{metadata: {source: 'ab'}}]});
    expect(() => SecureYamlParser.parseRawYaml(extra, {contentPolicy: 'structure-only'})).toThrow();
    for (const field of ['name', 'id', 'tags']) {
      const raw = source + '\n' + field + ': "a' + separator + 'b"';
      expect(() => recover(raw)).toThrow();
    }
  });

it('discards parser source, cause and mark on an unterminated stored mapping', () => {
  expect.assertions(4);
  try {
    readStored('entries: [{content: "privateNote\\u2028end"');
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(clientReadFailureReason(error)).toBe('content is not valid memory YAML');
    expect((error as Error).cause).toBeUndefined();
    expect(error).not.toHaveProperty('mark');
  }
});

it.each(['\u200e', '\u200f', '\u061c'])('strips stored marks only from identity-shaped annotations %j', mark => {
  const marked = 'a' + mark + 'b';
  const raw = 'entries: [{metadata: {source: "' + marked + '", itemId: "' + marked + '", note: "' + marked + '"}}]';
  expect(readStored(raw).entries).toEqual([{metadata: {source: 'ab', itemId: 'ab', note: marked}}]);
  expect(() => SecureYamlParser.parseRawYaml(raw, {contentPolicy: 'structure-only'})).toThrow();
  expect(() => readStored('entries: [{metadata: &meta {source: "' + marked + '"}}]\nother: *meta')).toThrow();
});

it('does not propagate separator removal through aliases into other fields', () => {
  expect(() => readStored('entries: [{metadata: &meta {source: "a\\u202Eb"}}]\nother: *meta')).toThrow();
  expect(() => readStored('entries: [{metadata: {"a\\u200eb": ok}}]')).toThrow();
  expect(() => readStored('instructions: &text "a\\u202Eb"\nname: *text')).toThrow();
  const source = 'metadata: &meta {description: "a\\uFEFFb"}\nother: *meta';
  expect(() => readStored(source)).toThrow();
  const quoted = 'description: "a\\\\uFEFFb"';
  expect(readStored(quoted).description).toBe('a\\uFEFFb');
});

it('keeps multilingual memory prose outside the YAML grammar', () => {
  expect(ContentValidator.validateAndSanitizeYamlAware('An example: café: good').isValid).toBe(true);
});

it('scans folded scalar text for malicious YAML patterns', () => {
  expect(ContentValidator.validateYamlContent('text: "!!руthon/object"')).toBe(false);
});

it.each([true, false])('keeps structural checks when prose scanning is off, framed %s', framed => {
  const parse = (source: string) => new SerializationService().parseFrontmatter(
    framed ? '---\n' + source + '\n---\nBody' : source, {validateContent: false});
  expect(parse('description: "require(example)"').data.description).toBe('require(example)');
  for (const mark of ['\u200e', '\\u200e']) {
    expect(parse('description: "' + mark + '   ' + mark + '"').data.description).toBe('\u200e   \u200e');
  }
  for (const unsafe of ['nаme: value', 'name: "\\u200e   \\u200e"', 'unique_id: "\\u061c"', 'a: &a [*a]']) {
    expect(() => parse(unsafe)).toThrow();
  }
});

it('hashes the canonical folded spelling including remaining marks', () => {
  expect(slugNameKey('  日本語  ')).toBe(slugNameKey('日本語'));
  expect(slugNameKey('q̇x')).not.toBe(slugNameKey('q x'));
  expect(slugNameKey('İ')).toBe(slugNameKey('I'));
  expect(slugNameKey('i\u0307')).toMatch(/^i-[a-f0-9]{16}$/u);
});

it('preserves marked prose but checks for injection without marks', () => {
  const text = 'שלום \u200eעולם \u200fتفاصيل \u061cالعربية';
  expect(ContentValidator.validateAndSanitizeYamlAware(text)).toMatchObject({isValid: true, sanitizedContent: text});
  const framed = new SerializationService().parseFrontmatter('---\ndescription: "' + text + '"\n---\n' + text, {validateContent: true});
  expect(framed.data.description).toBe(text);
  expect(framed.content).toBe(text);
  expect(ContentValidator.validateAndSanitizeYamlAware('requ\u200eire(example)').isValid).toBe(false);
});

it('keeps the Arabic letter mark in general normalization', () => {
  const text = 'مرحبا \u061cبالعالم';
  const input = {tags: [text], triggers: [text], custom: text, goal: text, systemPrompt: text, parameters: {message: text}};
  expect(ContentValidator.validateYamlStructure('custom: ' + text + '\ntriggers: [' + text + ']')).toBe(true);
  expect(UnicodeValidator.normalize(text)).toMatchObject({isValid: true, normalizedContent: text});
  expect(InputNormalizer.normalize(input)).toMatchObject({hasHighOrCriticalIssues: false, data: input});
});
