import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@jest/globals';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';

const directory = new URL('../../integration/web-console-e2e/personas/', import.meta.url);
const schema = JSON.parse(readFileSync(new URL('schema.json', directory), 'utf8'));
const catalog: typeof import('../../integration/web-console-e2e/personas/catalog.json') =
  JSON.parse(readFileSync(new URL('catalog.json', directory), 'utf8'));
const guide = readFileSync(new URL('../../../docs/testing/virtual-user-personas.md', import.meta.url), 'utf8');
const validate = new AjvJsonSchemaValidator().getValidator(schema);
const [first, second, ...rest] = catalog.personas;
const required = [
  'id', 'goal', 'fluency', 'os', 'shell', 'existingState', 'hosting', 'client', 'accessibility',
  'allowedKnowledge', 'failure', 'hesitation', 'recovery', 'passCriteria', 'timeToFirstElementSeconds',
  'caseId', 'evidenceType', 'owner', 'status',
];

function withChange(change: Record<string, unknown>) {
  return { ...catalog, personas: [{ ...first, ...change }, second, ...rest] };
}

// Draft 7 uniqueItems compares entire objects. Keys must stay unique across dissimilar rows too.
type Identity = { id: string; caseId: string; failure: string; variantOf?: string };
function validIdentities(rows: Identity[]): boolean {
  const ids = new Set(rows.map(row => row.id));
  const cases = new Set(rows.map(row => row.caseId));
  const originals = new Map(rows.filter(row => !row.variantOf).map(row => [row.id, row.failure]));
  return ids.size === rows.length && cases.size === rows.length
    && rows.every(row => !row.variantOf || originals.get(row.variantOf) === row.failure);
}

describe('virtual-user persona catalog', () => {
  it('validates the checked-in catalog against the published schema', () => {
    expect(validate(catalog).errorMessage).toBeUndefined();
    expect(validIdentities(catalog.personas)).toBe(true);
  });

  it.each([
    ['V01', 'consent', 'Claude web', 'signup-consent'],
    ['V02', 'email', 'Claude Desktop', 'link-expiry'],
    ['V03', 'focus', 'Cursor', 'cursor-isolation'],
    ['V04', 'installation', 'Claude Code', 'install-retry'],
    ['V05', 'data-preservation', 'Codex', 'import-preview'],
    ['V06', 'network-trust', 'Generic MCP', 'proxy-trust'],
    ['V07', 'permissions', 'Claude Code', 'hooks-opt-in'],
    ['V08', 'client-selection', 'Antigravity', 'antigravity-reconnect'],
  ])('keeps %s mapped to its original failure, client and regression', (id, failure, client, caseId) => {
    const row = catalog.personas.find(persona => persona.id === id);
    expect(row).toMatchObject({ failure, client, caseId });
    expect(row).not.toHaveProperty('variantOf');
  });

  it.each(catalog.personas)('documents the target and case for $id', ({ id, caseId, timeToFirstElementSeconds }) => {
    expect(guide).toContain('| ' + id + ' | ' + timeToFirstElementSeconds + ' s |');
    expect(guide).toContain('| ' + id + ' | `' + caseId + '` |');
  });

  it.each(required)('rejects a missing %s', key => {
    const input = structuredClone(catalog);
    Reflect.deleteProperty(input.personas[0], key);
    expect(validate(input).valid).toBe(false);
  });

  it.each([
    null, {}, { version: 1 }, { personas: catalog.personas }, { ...catalog, version: 2 },
    { ...catalog, personas: [] }, { ...catalog, personas: catalog.personas.slice(0, 7) },
    { ...catalog, extra: true },
  ])('rejects an invalid catalog envelope %#', input => {
    expect(validate(input).valid).toBe(false);
  });

  it.each([0, -1, 0.5, 3601, '300', null])('rejects invalid seconds %p', value => {
    expect(validate(withChange({ timeToFirstElementSeconds: value })).valid).toBe(false);
  });

  it.each([1, 3600])('accepts the inclusive target boundary %i', value => {
    expect(validate(withChange({ timeToFirstElementSeconds: value })).valid).toBe(true);
  });

  it.each([
    { id: 'V00' }, { caseId: '../case' }, { extra: true }, { goal: ' ' }, { owner: '' }, { client: 'other' },
    { allowedKnowledge: ['public-ui', 'public-docs', 'source'] }, { allowedKnowledge: ['public-ui'] },
    { evidenceType: 'assumed' }, { evidenceType: 'manual', status: 'automated' }, { status: 'done' },
    { actions: [] }, { selector: '#submit' }, { command: 'echo text' }, { url: 'https://example.test' },
    { hesitation: 'Open https://example.test now.' }, { recovery: 'Choose [data-client] next.' },
    { passCriteria: 'Read the file && exit.' }, { existingState: 'User runs $(echo example).' },
  ])('rejects invalid or executable row values %#', change => {
    expect(validate(withChange(change)).valid).toBe(false);
  });

  it('rejects reused persona and case IDs even when the other fields differ', () => {
    expect(validIdentities(withChange({ id: second.id }).personas)).toBe(false);
    expect(validIdentities(withChange({ caseId: second.caseId }).personas)).toBe(false);
  });

  it('allows a new variant only under an existing original with the same failure', () => {
    const variant = { ...first, id: 'V99', caseId: 'signup-variant', variantOf: first.id };
    expect(validate({ ...catalog, personas: [...catalog.personas, variant] }).valid).toBe(true);
    expect(validIdentities([first, variant])).toBe(true);
    expect(validIdentities([second, variant])).toBe(false);
    expect(validIdentities([first, { ...variant, failure: second.failure }])).toBe(false);
  });
});
