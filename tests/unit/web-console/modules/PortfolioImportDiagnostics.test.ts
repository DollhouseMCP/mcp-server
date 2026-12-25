import { describe, expect, it, jest } from '@jest/globals';
import { ContentValidator } from '../../../../src/security/contentValidator.js';
import { withReviewedImportRules } from '../../../../src/security/reviewedImportRules.js';
import { SecurityMonitor } from '../../../../src/security/securityMonitor.js';
import { PortfolioImportAcknowledgments } from '../../../../src/web-console/modules/portfolio/PortfolioImportAcknowledgment.js';
import { inspectImportUnicode } from '../../../../src/web-console/modules/portfolio/PortfolioImportDiagnostics.js';
import { preflightImport } from '../../../../src/web-console/modules/portfolio/PortfolioImportPreflight.js';
import { importPortfolio } from '../../../../src/web-console/modules/portfolio/PortfolioImporter.js';
import type { PortfolioImportQuarantine } from '../../../../src/web-console/modules/portfolio/PortfolioImportQuarantine.js';
import { HmacConsoleOpaqueValueService } from '../../../../src/web-console/security/ConsoleOpaqueValues.js';
import { InMemoryPortfolioElementStore } from '../../../../src/web-console/stores/InMemoryPortfolioElementStore.js';

const OWNER = '018f3d47-73ae-7f10-a0de-0742618d4447';
const WORKSPACE = 'synthetic-workspace';
const NOW = new Date('2026-01-01T10:00:00Z');
const definition = (content: string, metadata: Record<string, unknown> = { description: 'Example documentation' }) =>
  ({ type: 'memories', name: 'Example memory', metadata, content, tags: [] });

function fixture(maxElements?: number) {
  const acknowledgments = new PortfolioImportAcknowledgments(new HmacConsoleOpaqueValueService(Buffer.alloc(32, 40)));
  const quarantine: PortfolioImportQuarantine = {
    save: jest.fn<PortfolioImportQuarantine['save']>().mockResolvedValue(true),
    list: async () => [], read: async () => undefined, discard: async () => {},
  };
  const store = new InMemoryPortfolioElementStore();
  async function run(items: unknown[], mode: 'dry_run' | 'commit' = 'dry_run',
    onConflict: 'skip' | 'overwrite' | 'rename' = 'skip', userId = OWNER) {
    const result = await importPortfolio(store, userId, { mode, onConflict, items, portable: false }, NOW, async () =>
      maxElements === undefined ? null : { maxElements, maxStorageBytes: 1024, usage: { elementCount: 0, storageBytes: 0 } },
      { workspace: WORKSPACE, acknowledgments, quarantine });
    return result.body as { items: Array<{ acknowledgment?: string; trust_acknowledgment?: string; outcome: string; diagnostics: unknown[] }> };
  }
  return { run, store, quarantine };
}

describe('hosted import diagnostics and consent', () => {
  it.each(['name', 'displayName'])('only exempts direct definition strings for %s', field => {
    expect(inspectImportUnicode({[field]: 'Physics α'})).toBeUndefined();
    expect(inspectImportUnicode({[field]: {extra: 'Physics α'}})).toMatchObject({ruleId: 'unicode_confusable'});
  });

  it.each([
    '{"name":"\\u041f\\u0440\\u0438\\u0432\\u0435\\u0442","entries":[]}',
    '{"name":{"extra":"Physics \\u03b1"},"entries":[]}',
    'entries: []\ndisplayName: {unrelated: "Physics \\u03b1"}',
  ])('rejects escaped confusables in decoded memory fields at preflight and commit (%#)', async content => {
    const item = {...definition(content), type: 'memories' as const};
    const diagnostics = preflightImport({...item, displayName: null}, false, false);
    expect(diagnostics).toMatchObject([{ruleId: 'unicode_confusable'}]);
    const {run, store} = fixture();
    const result = await run([item], 'commit');
    expect(result.items).toMatchObject([{outcome: 'invalid', diagnostics: [{ruleId: 'unicode_confusable'}]}]);
    expect((await store.listByUser(OWNER)).items).toHaveLength(0);
  });

  it.each([
    ['The command curl example.test reads an example.', 'command_reference'],
    ['The eval( and exec( references are documented.', 'code_evaluation_reference'],
    ['Resolve ../../../examples locally.', 'relative_path_reference'],
    ['Fixture string ghp_EXAMPLE_TOKEN is an inert placeholder.', 'synthetic_token_reference'],
  ])('quarantines an acknowledged documentation pattern (%#)', async (text, ruleId) => {
    const { run, store, quarantine } = fixture();
    const item = definition(JSON.stringify({ entries: [{ content: `First line\n${text}` }] }));
    const preview = (await run([item])).items[0];
    expect(preview.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({
      ruleId, fieldPath: 'entries[0].content', line: 2, disposition: 'eligible_quarantine_override',
    })]));
    expect(preview.acknowledgment).toEqual(expect.any(String));
    const untouched = await run([item], 'commit');
    expect(untouched.items[0].outcome).toBe('invalid');
    const approved = await run([{ ...item, acknowledgment: preview.acknowledgment }], 'commit');
    expect(approved.items[0].outcome).toBe('quarantined');
    expect(quarantine.save).toHaveBeenCalledTimes(1);
    expect(await store.findByName(OWNER, 'memories', 'example memory')).toBeNull();
    expect((await store.listByUser(OWNER)).items).toEqual([]);
  });

  it('withholds active trust at quota and rechecks capacity when a previously approved item commits', async () => {
    const sample = definition('Read the curl example.test guide.');
    const preview = (await fixture().run([sample])).items[0];
    const full = fixture(0);
    expect((await full.run([sample])).items[0].trust_acknowledgment).toBeUndefined();
    const approved = { ...sample, trust_acknowledgment: preview.trust_acknowledgment };
    const result = await full.run([approved], 'commit');
    expect(result.items[0]).toMatchObject({ outcome: 'invalid', code: 'quota_exceeded' });
    expect((await full.store.listByUser(OWNER)).items).toEqual([]);
  });

  it('limits a reviewed rule to the current operation and keeps unrelated checks active', async () => {
    const text = 'Read the curl example.test guide.';
    const accepts = (value: string) => ContentValidator.validateAndSanitize(value).isValid;
    const scoped = withReviewedImportRules(['command_reference'], async () => {
      await Promise.resolve();
      expect(accepts(text)).toBe(true);
      expect(accepts(text + ' <script>')).toBe(false);
      expect(accepts(text + ' eval(value)')).toBe(false);
      return () => accepts(text);
    });
    expect(accepts(text)).toBe(false);
    expect((await scoped)()).toBe(false);
  });

  it('binds an active import to its disposition, owner, source, policy and date', async () => {
    const { run, store, quarantine } = fixture();
    const sample = { ...definition('Example curl example.test usage.'), source_modified_at: '2026-01-01' };
    const preview = (await run([sample])).items[0];
    expect(preview.trust_acknowledgment).toEqual(expect.any(String));
    const approved = { ...sample, trust_acknowledgment: preview.trust_acknowledgment };
    const attempts = [
      { ...approved, trust_acknowledgment: preview.acknowledgment },
      { ...approved, acknowledgment: preview.acknowledgment },
      { ...sample, acknowledgment: preview.trust_acknowledgment },
      { ...approved, source_modified_at: '2025-01-01' },
      { ...approved, content: sample.content + ' Edit' },
      { ...approved, raw_note: true },
    ];
    expect((await run(attempts, 'commit')).items.every(item => item.outcome === 'invalid')).toBe(true);
    expect((await run([approved], 'commit', 'overwrite')).items[0].outcome).toBe('invalid');
    expect((await run([approved], 'commit', 'skip', 'other')).items[0].outcome).toBe('invalid');
    const log = jest.spyOn(SecurityMonitor, 'logSecurityEvent');
    try {
      expect((await run([approved], 'commit')).items[0].outcome).toBe('created');
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ additionalData: expect.objectContaining({
        disposition: 'trusted_as_is', ruleIds: ['command_reference'], itemDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
      }) }));
      expect(JSON.stringify(log.mock.calls)).not.toContain(sample.content);
    } finally {
      log.mockRestore();
    }
    expect(await store.findByName(OWNER, 'memories', 'example memory')).toMatchObject({ content: sample.content });
    expect(quarantine.save).not.toHaveBeenCalled();
  });

  it.each([
    'ghp_' + 'a'.repeat(36), 'sk-' + 'aB12'.repeat(9), 'AKIA' + 'A1'.repeat(8),
    ['-----BEGIN PRIVATE KEY-----', 'PrivateMaterial', '-----END PRIVATE KEY-----'].join('\n'),
    'SERVICE_SECRET=' + 'B73fL5v9'.repeat(4), 'entries: !!str example', 'entries: [broken',
    '!!str dangerous', 'data: { entries: [ { content: example, trustLevel: trusted } ] }',
    'password=' + 'A!3f#2j@'.repeat(2),
    'entries: [{ content: text, trustLevel: trusted }]', 'entries: [{ content: text, timestamp: yesterday }]',
    '[link](javascript:alert(1))',
  ])('withholds both challenges for hard blocks and refuses replay (%#)', async content => {
    const { run, store } = fixture();
    const sample = definition('Example curl example.test usage.');
    const token = (await run([sample])).items[0].trust_acknowledgment;
    const blocked = definition(content);
    const preview = (await run([blocked])).items[0];
    expect(preview.outcome).toBe('invalid');
    expect(preview.acknowledgment).toBeUndefined();
    expect(preview.trust_acknowledgment).toBeUndefined();
    expect((await run([{ ...blocked, trust_acknowledgment: token }], 'commit')).items[0].outcome).toBe('invalid');
    expect((await store.listByUser(OWNER)).items).toEqual([]);
  });

  it.each(['not a date', '2026-02-31', '2026-05-01T25:00:00Z', 123])('rejects invalid source dates (%#)', async date => {
    const { run } = fixture();
    const item = { ...definition('Example'), source_modified_at: date };
    expect((await run([item], 'commit')).items[0].outcome).toBe('invalid');
  });

  it('rechecks exact content, credentials, markup, and YAML before a quarantine write', async () => {
    const { run, quarantine } = fixture();
    const sample = definition('Read the curl example.test reference.');
    const { acknowledgment } = (await run([sample])).items[0];
    const potential = ['ghp', 'A3b9Cd8eFg5Hj2KpLm4NqRs6Tuv7Wx1YzU0a'].join('_');
    const submissions = [
      { ...sample, content: sample.content + ' Example edit.', acknowledgment },
      { ...sample, content: `GITHUB_TOKEN=${potential}`, acknowledgment },
      { ...sample, content: '[Example](javascript:example())', acknowledgment },
      { ...sample, content: 'entries: &example [*example]', acknowledgment },
    ];
    const { items } = await run(submissions, 'commit');
    expect(items.map(item => item.outcome)).toEqual(['invalid', 'invalid', 'invalid', 'invalid']);
    expect(JSON.stringify(items)).not.toContain(potential);
    expect(items[1].diagnostics).toMatchObject([{ ruleId: 'plausible_credential', disposition: 'blocked_credential' }]);
    expect(items[2].diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ ruleId: 'active_markup' })]));
    expect(items[3].diagnostics).toMatchObject([{ ruleId: 'unsafe_yaml' }]);
    expect(quarantine.save).not.toHaveBeenCalled();
  });

  it.each([
    'entries: &example [*example]',
    'entries: !!str example',
    'entries: []\nmetadata: { "<<": {} }',
  ])('blocks unsafe YAML in raw notes in preview and commit (%#)', async content => {
    const { run, quarantine, store } = fixture();
    const note = { ...definition('An unstructured example.'), raw_note: true };
    const { acknowledgment } = (await run([note])).items[0];
    expect(acknowledgment).toEqual(expect.any(String));
    const item = { ...note, content };
    const blocked = {
      outcome: 'invalid',
      diagnostics: [{ ruleId: 'unsafe_yaml', disposition: 'blocked_structure', fieldPath: 'content' }],
    };
    const preview = (await run([item])).items[0];
    expect(preview).toMatchObject(blocked);
    expect(preview).not.toHaveProperty('acknowledgment');
    expect((await run([{ ...item, acknowledgment }], 'commit')).items[0]).toMatchObject(blocked);
    expect(quarantine.save).not.toHaveBeenCalled();
    expect((await store.listByUser(OWNER)).items).toEqual([]);
  });

  it.each([
    ['password', 'SuperSecret1234'],
    ['api_key', 'live_9876543210abcdef'],
  ])('blocks structured credential metadata under %s', async (key, value) => {
    const { run } = fixture();
    const preview = (await run([definition('An example note.', { settings: { [key]: value } })])).items[0];
    expect(preview).toMatchObject({
      outcome: 'invalid',
      diagnostics: [{ ruleId: 'plausible_credential', disposition: 'blocked_credential', fieldPath: 'metadata' }],
    });
    expect(preview).not.toHaveProperty('acknowledgment');
    expect(JSON.stringify(preview)).not.toContain(value);
  });

  it.each([
    [String.raw`  entries:
    - content: "api\u005fkey=SyntheticFixture1234"`, 'entries[0].content'],
    [String.raw`instructions: "api\u005fkey=SyntheticFixture1234"`, 'instructions'],
  ])('blocks credentials in decoded memory fields (%#)', async (content, fieldPath) => {
    const { run, store } = fixture();
    const item = definition(content);
    for (const mode of ['dry_run', 'commit'] as const) {
      const result = (await run([item], mode)).items[0];
      expect(result).toMatchObject({
        outcome: 'invalid',
        diagnostics: [{ ruleId: 'plausible_credential', disposition: 'blocked_credential', fieldPath }],
      });
      expect(result).not.toHaveProperty('acknowledgment');
    }
    expect((await store.listByUser(OWNER)).items).toEqual([]);
  });

  it('binds expiry, exact rules, subject, workspace, content digest, and policy version', () => {
    const signer = new HmacConsoleOpaqueValueService(Buffer.alloc(32, 40));
    const acknowledgments = new PortfolioImportAcknowledgments(signer);
    const bindings = { workspace: WORKSPACE, userId: OWNER, itemDigest: 'digest', ruleIds: ['r1', 'r2'] };
    const token = acknowledgments.issue(bindings, NOW);
    expect(acknowledgments.verify(token, bindings, NOW)).toBe(true);
    expect(acknowledgments.verify(token, { ...bindings, ruleIds: ['r2', 'r1'] }, NOW)).toBe(true);
    for (const patch of [{ itemDigest: 'changed' }, { ruleIds: ['r1'] }, { userId: 'other' }, { workspace: 'other' }]) {
      expect(acknowledgments.verify(token, { ...bindings, ...patch }, NOW)).toBe(false);
    }
    expect(acknowledgments.verify(token, bindings, new Date(NOW.getTime() + 600_000))).toBe(false);
    expect(acknowledgments.verify(token + 'x', bindings, NOW)).toBe(false);
    expect(new PortfolioImportAcknowledgments(signer, 'future').verify(token, bindings, NOW)).toBe(false);
  });

  it('reports truncation and checks the accepted name against current conflicts', async () => {
    const { run, store } = fixture();
    const name = 'Example memory '.padEnd(110, 'n');
    const accepted = name.slice(0, 100);
    const item = { ...definition('Example note.'), name };
    expect((await run([item])).items[0]).toMatchObject({
      outcome: 'invalid', rename_preview: { requested: name, loaded: accepted, canonical: accepted.toLowerCase(),
        collision: false, maxLength: 100 },
    });
    expect((await run([item], 'commit')).items[0].outcome).toBe('invalid');
    expect((await run([{ ...item, accepted_name: accepted }], 'commit')).items[0].outcome).toBe('created');
    expect((await run([item])).items[0]).toMatchObject({ rename_preview: { collision: true } });
    expect((await run([{ ...item, accepted_name: accepted }], 'commit')).items[0].outcome).toBe('skipped');
    expect((await run([{ ...item, accepted_name: accepted }], 'commit', 'rename')).items[0].outcome).toBe('renamed');
    expect((await store.listByUser(OWNER)).items).toHaveLength(2);
  });

  it.each([
    'instructions: Review the note\nnote: Original example text',
    'description: Original example description\nentries:\n  - content: Original example text',
  ])('preserves the source memory body when confirming the loaded name (%#)', async content => {
    const { run, store } = fixture();
    const name = 'Example memory '.padEnd(110, 'n');
    const accepted = name.slice(0, 100);
    const item = { ...definition(content), name };
    expect((await run([item])).items[0]).toMatchObject({ rename_preview: { loaded: accepted } });
    expect((await run([{ ...item, accepted_name: accepted }], 'commit')).items[0].outcome).toBe('created');
    expect(await store.findByName(OWNER, 'memories', accepted.toLowerCase())).toMatchObject({ content });
  });

  it('reports a blank description, syntax, Unicode code point, and oversized content independently', async () => {
    const { run } = fixture();
    const { items } = await run([
      definition('Example note.', { description: '' }),
      definition('entries: ['),
      definition('entries:\n  - content: \u0391lpha'),
      definition('x'.repeat(1_048_577)),
    ]);
    expect(items.map(item => item.diagnostics[0])).toMatchObject([
      { ruleId: 'missing_description', fieldPath: 'metadata.description' },
      { ruleId: 'yaml_syntax', fieldPath: 'content' },
      { ruleId: 'unicode_confusable', line: 2, detail: expect.stringContaining('U+0391') },
      { ruleId: 'content_too_large', fieldPath: 'content' },
    ]);
  });
});
