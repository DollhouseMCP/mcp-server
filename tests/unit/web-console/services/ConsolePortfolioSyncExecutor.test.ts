import { refusalDisplays } from '../../../helpers/definitionRefusals.js';
import { refusedElementContent } from '../../../../src/services/validation/ElementRequestValidationError.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRealManagerSuite } from '../../../helpers/di-mocks.js';
import { ManagerBackedPortfolioElementStore } from '../../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { CONSOLE_PORTFOLIO_ELEMENT_TYPES } from '../../../../src/web-console/stores/IPortfolioElementStore.js';
import { requireCompleteCollection } from '../../../../src/elements/base/CollectionReport.js';
import { SecureYamlParser } from '../../../../src/security/secureYamlParser.js';
import { elementReadFailure, ElementUnreadableError } from '../../../../src/elements/base/ElementReadError.js';
import { afterEach, describe, expect, it, jest } from '@jest/globals';

import {
  AeadSecretEncryptionService,
  ConsolePortfolioSyncExecutor,
  ConsolePortfolioSyncWorker,
  InMemoryPortfolioSyncJobStore,
  InMemoryPortfolioElementStore,
  InMemoryUserIntegrationStore,
  integrationSecretContext,
  type UserIntegrationRecord,
} from '../../../../src/web-console/index.js';

const USER_ID = '018f3d47-73ae-7f10-a0de-0742618d4fb1';
const INTEGRATION_ID = '35e22a52-dc56-4cd0-9d13-b2802524fbd3';
const NOW = new Date('2026-05-31T12:00:00.000Z');

const secretEncryption = new AeadSecretEncryptionService({
  keyId: 'integration-test-key',
  key: Buffer.alloc(32, 7),
});

const realSuites: { directory: string; managers: { dispose(): Promise<void> }[] }[] = [];
afterEach(async () => {
  for (const suite of realSuites.splice(0)) {
    for (const manager of suite.managers) await manager.dispose();
    fs.rmSync(suite.directory, { recursive: true, force: true });
  }
});

describe('ConsolePortfolioSyncExecutor', () => {
  it.each(['pull', 'push'] as const)('persists mixed local read failures and aborts %s', async direction => {
    const portfolioStore = new InMemoryPortfolioElementStore();
    const jobs = new InMemoryPortfolioSyncJobStore();
    const queued = await jobs.create({userId: USER_ID, integrationId: INTEGRATION_ID, direction, conflictPolicy: 'fail', createdAt: NOW});
    let parseError: unknown;
    try { SecureYamlParser.parse('---\nname: [PRIVATE_MARKER\n---\nBody'); } catch (error) { parseError = error; }
    const error = elementReadFailure(parseError, 'bad.md');
    if (!(error instanceof ElementUnreadableError)) throw parseError;
    const report = {complete: false, items: [], failures: [
      {reference: 'bad.md', error},
      {reference: 'other.md', error: new ElementUnreadableError('PRIVATE_STORAGE')},
      {reference: '../PRIVATE', error: new ElementUnreadableError('PRIVATE', {failures: [
        {reference: '../PRIVATE', reason: 'PRIVATE', loadIssue: {description: 'PRIVATE'}},
      ]})},
    ]};
    const listing = jest.spyOn(portfolioStore, 'listByUser').mockResolvedValue(report);
    const lookup = jest.spyOn(portfolioStore, 'findByName').mockImplementation(async () => {
      requireCompleteCollection(report);
      return null;
    });
    const root = '/repos/alice/dollhouse-portfolio/contents/personas';
    const fetchMock = createFetchMock([
      route('GET', root, 200, [{type: 'file', name: 'remote.md', path: 'personas/remote.md'}]),
      route('GET', root + '/remote.md', 200, {content: Buffer.from('---\nname: Reporter\n---\nBody').toString('base64'), sha: 'remote'}),
    ]);
    const executor = new ConsolePortfolioSyncExecutor({portfolioStore, secretEncryption, fetch: fetchMock, now: () => NOW,
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()])});
    const worker = new ConsolePortfolioSyncWorker({store: jobs, executor, workerId: 'worker', now: () => NOW});
    expect(await worker.runOnce()).toMatchObject({claimed: 1, failed: 1, succeeded: 0});
    const saved = await jobs.findById(USER_ID, queued.id);
    expect(saved).toMatchObject({status: 'failed', operationalErrorCode: 'portfolio_sync_worker_failed',
      resultSummary: {direction, pulled: 0, pushed: 0, updated: 0, skipped: 0, conflicts: 0, failures: [
        'bad.md: content is not valid YAML', 'other.md: Local definition unavailable', 'unnamed element: Local definition unavailable',
      ]}});
    expect(JSON.stringify(saved)).not.toContain('PRIVATE');
    expect(listing).toHaveBeenCalledTimes(direction === 'push' ? 1 : 0);
    expect(lookup).toHaveBeenCalledTimes(direction === 'pull' ? 1 : 0);
    expect(fetchMock).toHaveBeenCalledTimes(direction === 'pull' ? 2 : 0);
  });

  it('keeps a large failure summary within the job store limit and counts omitted failures', async () => {
    const portfolioStore = new InMemoryPortfolioElementStore();
    const failures = Array.from({length: 120}, (_, index) => ({
      reference: '日本語' + index + '.md', error: new ElementUnreadableError('unavailable'),
    }));
    jest.spyOn(portfolioStore, 'listByUser').mockResolvedValue({complete: false, items: [], failures});
    const executor = new ConsolePortfolioSyncExecutor({portfolioStore, secretEncryption, now: () => NOW,
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]), fetch: createFetchMock([])});
    const outcome = await executor.execute(syncJob({direction: 'push', conflictPolicy: 'fail'}));
    const result = outcome.resultSummary as {failures: string[]; omitted_failures: number};
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.omitted_failures).toBeGreaterThan(0);
    expect(result.failures.length + result.omitted_failures).toBe(failures.length);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(4096);
  });

  it('refuses to push an incomplete local collection before any remote write', async () => {
    const portfolioStore = new InMemoryPortfolioElementStore();
    jest.spyOn(portfolioStore, 'listByUser').mockResolvedValue({ items: [], complete: false,
      failures: [{ reference: 'broken.md', error: new ElementUnreadableError('Definition storage unavailable') }] });
    const fetchMock = jest.fn<typeof fetch>();
    const executor = new ConsolePortfolioSyncExecutor({ portfolioStore, secretEncryption,
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]), fetch: fetchMock, now: () => NOW });
    await expect(executor.execute(syncJob({ direction: 'push', conflictPolicy: 'prefer_local' })))
      .resolves.toMatchObject({status: 'failed', resultSummary: {pushed: 0, failures: ['broken.md: Local definition unavailable']}});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  async function memoryRemote(content = 'Body') {
    const portfolioStore = new InMemoryPortfolioElementStore();
    await portfolioStore.create({ userId: USER_ID, type: 'memories', name: 'example', displayName: null,
      metadata: { description: 'Stored memory', retentionDays: 30, name: 'example', tags: [] }, content, tags: [], now: NOW });
    const remote = new Map<string, string>();
    const fetchMock = jest.fn<typeof fetch>(async (input, init) => {
      const pathname = new URL(inputUrl(input)).pathname;
      const key = pathname.split('/contents/')[1];
      if (init?.method === 'PUT') {
        const body = JSON.parse(bodyString(init.body)) as { content: string };
        remote.set(key, body.content);
        return jsonResponse(200, { content: { path: key } });
      }
      if (!key.includes('/')) {
        return jsonResponse(200, [...remote.keys()].filter(file => file.startsWith(`${key}/`)).map(file => ({
          type: 'file', name: file.split('/')[1], path: file,
        })));
      }
      const content = remote.get(key);
      return content ? jsonResponse(200, { content, sha: 'remote-sha' }) : jsonResponse(404, {});
    });
    const executor = new ConsolePortfolioSyncExecutor({ portfolioStore, secretEncryption,
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]), fetch: fetchMock, now: () => NOW });
    return {portfolioStore, remote, fetchMock, executor};
  }

  it.each(['example.yaml', 'EXAMPLE.yml', 'Example.MD', 'different.yml'])(
    'does not overwrite a refused pull of %s and still accepts its sibling', async filename => {
      const {portfolioStore, remote, fetchMock, executor} = await memoryRemote();
      const encode = (name: string, days: string) => Buffer.from(
        '---\nname: ' + name + '\ndescription: Stored memory\nretentionDays: ' + days + '\n---\n\nRemote body',
      ).toString('base64');
      remote.set('memories/' + filename, encode('example', '0'));
      remote.set('memories/sibling.yaml', encode('sibling', '"30"'));
      const update = jest.spyOn(portfolioStore, 'update');
      const create = jest.spyOn(portfolioStore, 'create');
      const result = await executor.execute(syncJob({direction: 'bidirectional', conflictPolicy: 'prefer_local'}));
      expect(result.status).toBe('failed');
      expect(update).not.toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(1);
      expect(await portfolioStore.findByName(USER_ID, 'memories', 'sibling')).toMatchObject({
        metadata: {retentionDays: 30}, content: 'Remote body',
      });
      expect((await portfolioStore.findByName(USER_ID, 'memories', 'example'))?.content).toBe('Body');
      const puts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
      expect(puts.map(([url]) => inputUrl(url)).some(url => url.includes('/memories/example.yaml'))).toBe(false);
      expect(remote.get('memories/' + filename)).toBe(encode('example', '0'));
    });

  it.each(['30', '"30"'])('sends the real local edit with the remote SHA for remote days %s', async days => {
    const {remote, fetchMock, executor} = await memoryRemote();
    const key = 'memories/example.yaml';
    const previous = '---\ndescription: Stored memory\nretentionDays: ' + days + '\nname: example\ntags: []\n---\n\nOld body';
    remote.set(key, Buffer.from(previous).toString('base64'));
    const result = await executor.execute(syncJob({direction: 'bidirectional', conflictPolicy: 'prefer_local'}));
    expect(result).toMatchObject({status: 'succeeded', resultSummary: {pushed: 1}});
    const puts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(inputUrl(puts[0][0])).toContain('/contents/' + key);
    const body = JSON.parse(bodyString(puts[0][1]?.body));
    expect(body.sha).toBe('remote-sha');
    expect(Buffer.from(body.content, 'base64').toString('utf8')).toBe(
      '---\ndescription: Stored memory\nretentionDays: 30\nname: example\ntags: []\n---\n\nBody');
  });

  it.each(['push', 'pull', 'bidirectional'] as const)('compares commented flow bodies symmetrically on %s', async direction => {
    const body = '{retentionDays: 30, entries: []} # note';
    const {remote, fetchMock, executor} = await memoryRemote(body);
    await executor.execute(syncJob({direction: 'push', conflictPolicy: 'prefer_local'}));
    const [key, original] = [...remote.entries()][0];
    const control = await executor.execute(syncJob({direction, conflictPolicy: 'fail'}));
    const source = Buffer.from(original, 'base64').toString('utf8');
    expect(source).toContain(body);
    remote.set(key, Buffer.from(source.replace(body, '{retentionDays: "30", entries: []} # note')).toString('base64'));
    fetchMock.mockClear();
    const result = await executor.execute(syncJob({direction, conflictPolicy: 'fail'}));
    expect(result.resultSummary).toEqual(control.resultSummary);
    expect(result.status).toBe('succeeded');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it.each(['fail', 'prefer_local', 'prefer_remote'] as const)('keeps push policy %s when remote YAML cannot be parsed', async conflictPolicy => {
    const {remote, fetchMock, executor} = await memoryRemote();
    remote.set('memories/example.yaml', Buffer.from('---\nname: [broken\n---\n\nBody').toString('base64'));
    const result = await executor.execute(syncJob({direction: 'push', conflictPolicy}));
    expect(result.resultSummary).toMatchObject({conflicts: Number(conflictPolicy === 'fail')});
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(conflictPolicy === 'prefer_local');
  });

  it.each(['fail', 'prefer_local', 'prefer_remote'] as const)('skips the exact imprecise upload under %s', async conflictPolicy => {
    const {remote, fetchMock, executor} = await memoryRemote('entries: [{metadata: {counter: 9007199254740993}}]');
    const push = () => executor.execute(syncJob({direction: 'push', conflictPolicy}));
    expect((await push()).resultSummary).toMatchObject({pushed: 1});
    expect(Buffer.from([...remote.values()][0], 'base64').toString('utf8')).toContain('9007199254740993');
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true);
    fetchMock.mockClear();
    expect((await push()).resultSummary).toMatchObject({pushed: 0, skipped: 1, conflicts: 0});
    expect(fetchMock).toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
    const pull = await executor.execute(syncJob({direction: 'pull', conflictPolicy: 'fail'}));
    expect(pull.resultSummary).toMatchObject({updated: 0, skipped: 1, conflicts: 0});
  });

  it.each(['push', 'pull', 'bidirectional'] as const)('keeps conflicts for lossy memory numbers on %s', async direction => {
    const {remote, executor} = await memoryRemote('entries: [{metadata: {counter: 9007199254740992}}]');
    await executor.execute(syncJob({direction: 'push', conflictPolicy: 'prefer_local'}));
    const [key, original] = [...remote.entries()][0];
    const source = Buffer.from(original, 'base64').toString('utf8').replace('9007199254740992', '9007199254740993');
    for (const value of ['30', '"30"']) {
      remote.set(key, Buffer.from(source.replace('retentionDays: 30', 'retentionDays: ' + value)).toString('base64'));
      const result = await executor.execute(syncJob({direction, conflictPolicy: 'fail'}));
      expect(result.resultSummary).toMatchObject({conflicts: 1});
    }
    const result = await executor.execute(syncJob({direction: 'pull', conflictPolicy: 'prefer_remote'}));
    expect(result.status).toBe('succeeded');
    expect(result.resultSummary).toMatchObject({updated: 1});
  });

  it.each(['push', 'pull', 'bidirectional'] as const)('treats corrected and valid memories alike for %s', async direction => {
    const {remote, fetchMock, executor} = await memoryRemote();
    await executor.execute(syncJob({ direction: 'push', conflictPolicy: 'prefer_local' }));
    const [key, original] = [...remote.entries()][0];
    const source = Buffer.from(original, 'base64').toString('utf8');
    expect(source).toContain('retentionDays: 30');
    for (const conflictPolicy of ['fail', 'prefer_local', 'prefer_remote'] as const) {
      const control = await executor.execute(syncJob({ direction, conflictPolicy }));
      remote.set(key, Buffer.from(source.replace('retentionDays: 30', 'retentionDays: "30"')).toString('base64'));
      fetchMock.mockClear();
      const actual = await executor.execute(syncJob({ direction, conflictPolicy }));
      expect(actual.resultSummary).toEqual(control.resultSummary);
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
      remote.set(key, original);
    }
  });

  it.each(CONSOLE_PORTFOLIO_ELEMENT_TYPES)('pushes and pulls %s using ordinary manager details', async type => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-sync-'));
    const suite = createRealManagerSuite(directory);
    const managers = { personas: suite.personaManager, skills: suite.skillManager, templates: suite.templateManager,
      agents: suite.agentManager, memories: suite.memoryManager, ensembles: suite.ensembleManager };
    realSuites.push({ directory, managers: Object.values(managers) });
    const portfolioStore = new ManagerBackedPortfolioElementStore({ managers, getCurrentUserId: () => USER_ID });
    const created = await portfolioStore.create({ userId: USER_ID, type, name: 'sync-example', displayName: null,
      metadata: { description: 'Sync example', instructions: 'Review carefully', goal: 'Assist carefully', elements: [] },
      content: 'Reference body', tags: ['sync'], now: NOW });
    const remote = new Map<string, string>();
    const fetchMock = jest.fn<typeof fetch>(async (input, init) => {
      const pathname = new URL(inputUrl(input)).pathname;
      const key = pathname.split('/contents/')[1];
      if (init?.method === 'PUT') {
        const body = JSON.parse(bodyString(init.body)) as { content: string };
        remote.set(key, body.content);
        return jsonResponse(200, { content: { path: key } });
      }
      if (!key.includes('/')) {
        return jsonResponse(200, [...remote.keys()].filter(file => file.startsWith(`${key}/`)).map(file => ({
          type: 'file', name: file.split('/')[1], path: file,
        })));
      }
      const content = remote.get(key);
      return content ? jsonResponse(200, { content, sha: 'remote-sha' }) : jsonResponse(404, {});
    });
    const executor = new ConsolePortfolioSyncExecutor({ portfolioStore, secretEncryption,
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]), fetch: fetchMock, now: () => NOW });
    await expect(executor.execute(syncJob({ direction: 'push', conflictPolicy: 'prefer_local' })))
      .resolves.toMatchObject({ status: 'succeeded', resultSummary: { pushed: 1 } });
    await portfolioStore.delete({ userId: USER_ID, type, canonicalName: created.canonicalName,
      expectedVersion: 1, expectedContentHash: created.contentHash, now: NOW });
    for (const [key, value] of remote) remote.set(key, Buffer.from(Buffer.from(value, 'base64').toString('utf8').replace('description: Sync example', "description: ''")).toString('base64'));
    const requestCheck = jest.spyOn(managers[type], 'validateCreateRequest');
    await expect(executor.execute(syncJob({ direction: 'pull', conflictPolicy: 'prefer_remote' })))
      .resolves.toMatchObject({ status: 'succeeded', resultSummary: { pulled: 1 } });
    expect(requestCheck).not.toHaveBeenCalled();
    const editCheck = jest.spyOn(managers[type], 'validateEditRequest');
    for (const [key, value] of remote) remote.set(key, Buffer.from(Buffer.from(value, 'base64').toString('utf8').replace('Reference body', 'Restored reference body')).toString('base64'));
    await expect(executor.execute(syncJob({ direction: 'pull', conflictPolicy: 'prefer_remote' })))
      .resolves.toMatchObject({ status: 'succeeded', resultSummary: { updated: 1 } });
    expect(editCheck).not.toHaveBeenCalled();
    const restored = await portfolioStore.findByName(USER_ID, type, created.canonicalName);
    expect(restored?.tags).toEqual(['sync']);
    expect(restored?.validationStatus).toBe('valid');
    expect(restored?.content).toContain('Restored reference body');
  });

  it('does not claim to have reached the repository when a push had nothing to push', async () => {
    const fetchMock = createFetchMock([]);
    const executor = new ConsolePortfolioSyncExecutor({
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]),
      portfolioStore: new InMemoryPortfolioElementStore([]),
      secretEncryption,
      repositoryName: 'custom-portfolio',
      fetch: fetchMock,
      now: () => NOW,
    });

    // The job succeeds, having asked the repository nothing. That is no evidence the repository exists.
    await expect(executor.execute(syncJob({ direction: 'push', conflictPolicy: 'prefer_local' })))
      .resolves.toMatchObject({ status: 'succeeded', resultSummary: { pushed: 0, repository: 'custom-portfolio', repository_reached: false } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not claim to have reached a repository that answers "not found" to everything', async () => {
    const executor = new ConsolePortfolioSyncExecutor({
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]),
      portfolioStore: new InMemoryPortfolioElementStore([]),
      secretEncryption,
      repositoryName: 'no-such-repository',
      // What GitHub answers for every path in a repository that does not exist.
      fetch: jest.fn<typeof fetch>(async () => jsonResponse(404, { message: 'Not Found' })),
      now: () => NOW,
    });

    await expect(executor.execute(syncJob({ direction: 'pull', conflictPolicy: 'prefer_remote' })))
      .resolves.toMatchObject({ status: 'succeeded', resultSummary: { pulled: 0, repository_reached: false } });
  });

  it('pushes local portfolio elements with decrypted GitHub credentials', async () => {
    const portfolioStore = new InMemoryPortfolioElementStore([{
      userId: USER_ID,
      type: 'personas',
      name: 'helper',
      canonicalName: 'helper',
      displayName: 'Helper',
      version: 1,
      updatedAt: NOW,
      validationStatus: 'valid',
      tags: ['utility'],
      metadata: { description: 'Helpful persona' },
      content: 'You are helpful.',
    }]);
    const fetchMock = createFetchMock([
      route('GET', '/repos/alice/custom-portfolio/contents/personas/helper.md', 404, {}),
      route('PUT', '/repos/alice/custom-portfolio/contents/personas/helper.md', 200, { content: { path: 'personas/helper.md' } }),
    ]);
    const executor = new ConsolePortfolioSyncExecutor({
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]),
      portfolioStore,
      secretEncryption,
      repositoryName: 'custom-portfolio',
      fetch: fetchMock,
      now: () => NOW,
    });

    await expect(executor.execute(syncJob({ direction: 'push', conflictPolicy: 'prefer_local' })))
      .resolves.toEqual({
        status: 'succeeded',
        resultSummary: {
          provider: 'github',
          direction: 'push',
          conflict_policy: 'prefer_local',
          pulled: 0,
          pushed: 1,
          updated: 0,
          skipped: 0,
          conflicts: 0,
          // The deployment's repository name, and that the repository answered,
          // so the setup status can say which repository a sync proved.
          repository: 'custom-portfolio',
          repository_reached: true,
        },
      });

    const put = fetchMock.mock.calls.find(([input, init]) =>
      inputUrl(input).endsWith('/repos/alice/custom-portfolio/contents/personas/helper.md') &&
      init?.method === 'PUT');
    expect(put?.[1]?.headers).toMatchObject({
      Authorization: 'Bearer ghu_test_token',
    });
    const body = JSON.parse(bodyString(put?.[1]?.body)) as { content: string };
    expect(Buffer.from(body.content, 'base64').toString('utf8')).toContain('You are helpful.');
  });

  const namedRefusals = ['bad\u202ename', '../private', 'safe-name'].flatMap(name =>
    (['definition_invalid', 'security_content_rejected'] as const).map(reason => ({
      name, reason, path: 'instructions', field: 'metadata.instructions', validationCode: 'EMPTY_PERSONA_INSTRUCTIONS',
      message: 'Persona instructions cannot be empty',
      expected: reason === 'definition_invalid' ? 'Persona instructions cannot be empty' : 'The definition did not pass validation.',
    })));
  const codedRefusals = refusalDisplays.map(({message, ...rule}) => ({
    ...rule, name: 'safe-name', reason: 'definition_invalid' as const, message: 'private diagnostic', expected: message,
  }));
  it.each([...namedRefusals, ...codedRefusals])('keeps only a safe name and matching remedy for $reason ($validationCode, %#)', async row => {
    const {name, reason, path: issuePath, field, validationCode, message, expected} = row;
    const portfolioStore = new InMemoryPortfolioElementStore();
    const create = jest.spyOn(portfolioStore, 'create').mockRejectedValueOnce(refusedElementContent({
      reason, path: issuePath, message, validationCode,
    }));
    const root = '/repos/alice/dollhouse-portfolio/contents/personas';
    const fetchMock = createFetchMock([
      route('GET', root, 200, [{type: 'file', name: name + '.md', path: 'personas/remote.md'}]),
      route('GET', root + '/remote.md', 200, {content: Buffer.from('---\nname: Reporter\n---\nRemote body.').toString('base64'), sha: 'remote'}),
    ]);
    const executor = new ConsolePortfolioSyncExecutor({
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]),
      portfolioStore, secretEncryption, fetch: fetchMock, now: () => NOW,
    });
    const result = await executor.execute(syncJob({direction: 'bidirectional', conflictPolicy: 'prefer_remote'}));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({name, writeIntent: 'replication'}));
    expect(result).toMatchObject({
      status: 'failed', operationalErrorCode: 'portfolio_sync_definition_invalid',
      resultSummary: {pulled: 0, pushed: 0, updated: 0, conflicts: 0, skipped: 0,
        blocking_element: {type: 'personas', name: name === 'safe-name' ? name : 'unnamed element', operation: 'create'},
        field, message: expected, remedy: expect.stringContaining('remote definition')},
    });
    expect(JSON.stringify(result)).not.toMatch(/\u202e|private/u);
  });

  it.each([[false, false], [true, false], [false, true]])('refuses the decoded spelling before a pull can write, existing %s filename %s', async (existing, filename) => {
    const portfolioStore = new InMemoryPortfolioElementStore();
    if (existing) await portfolioStore.create({userId: USER_ID, type: 'personas', name: 'admin', displayName: 'Admin',
      content: 'Original body.', metadata: {}, tags: [], now: NOW});
    const create = jest.spyOn(portfolioStore, 'create');
    const update = jest.spyOn(portfolioStore, 'update');
    const root = '/repos/alice/dollhouse-portfolio/contents/personas';
    const source = filename ? 'Remote body.' : '---\nname: "\\u0410dmin"\n---\nReplacement body.';
    const fetchMock = createFetchMock([
      route('GET', root, 200, [{type: 'file', name: filename ? 'Аdmin.md' : 'admin.md', path: 'personas/admin.md'}]),
      route('GET', root + '/admin.md', 200, {content: Buffer.from(source).toString('base64'), sha: 'remote'}),
    ]);
    const executor = new ConsolePortfolioSyncExecutor({
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]),
      portfolioStore, secretEncryption, fetch: fetchMock, now: () => NOW,
    });
    const result = await executor.execute(syncJob({direction: 'pull', conflictPolicy: 'prefer_remote'}));
    expect(result).toMatchObject({status: 'failed', resultSummary: {field: 'name'}});
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('pulls remote portfolio files into the owner portfolio store', async () => {
    const portfolioStore = new InMemoryPortfolioElementStore();
    const remoteContent = [
      '---',
      'name: Remote Helper',
      'tags:',
      '  - remote',
      '---',
      '',
      'Remote body.',
    ].join('\n');
    const fetchMock = createFetchMock([
      route('GET', '/repos/alice/dollhouse-portfolio/contents/personas', 200, [
        { type: 'file', name: 'remote-helper.md', path: 'personas/remote-helper.md' },
      ]),
      route('GET', '/repos/alice/dollhouse-portfolio/contents/personas/remote-helper.md', 200, {
        content: Buffer.from(remoteContent, 'utf8').toString('base64'),
        sha: 'remote-sha',
      }),
      ...emptyDirectoryRoutes('alice', 'dollhouse-portfolio', ['skills', 'templates', 'agents', 'memories', 'ensembles']),
    ]);
    const executor = new ConsolePortfolioSyncExecutor({
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]),
      portfolioStore,
      secretEncryption,
      fetch: fetchMock,
      now: () => NOW,
    });

    await expect(executor.execute(syncJob({ direction: 'pull', conflictPolicy: 'prefer_remote' })))
      .resolves.toMatchObject({
        status: 'succeeded',
        resultSummary: { pulled: 1, pushed: 0, updated: 0 },
      });
    await expect(portfolioStore.findByName(USER_ID, 'personas', 'remote-helper')).resolves.toMatchObject({
      displayName: 'Remote Helper',
      content: 'Remote body.',
      tags: ['remote'],
    });
  });

  it('rejects invalid remote GitHub content before writing to the portfolio store', async () => {
    const portfolioStore = new InMemoryPortfolioElementStore();
    const maliciousContent = [
      '---',
      'name: Bad Remote',
      'payload: !!python/object/apply:os.system ["touch /tmp/nope"]',
      '---',
      '',
      'Bad body.',
    ].join('\n');
    const fetchMock = createFetchMock([
      route('GET', '/repos/alice/dollhouse-portfolio/contents/personas', 200, [
        { type: 'file', name: 'bad-remote.md', path: 'personas/bad-remote.md' },
      ]),
      route('GET', '/repos/alice/dollhouse-portfolio/contents/personas/bad-remote.md', 200, {
        content: Buffer.from(maliciousContent, 'utf8').toString('base64'),
        sha: 'remote-sha',
      }),
    ]);
    const executor = new ConsolePortfolioSyncExecutor({
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]),
      portfolioStore,
      secretEncryption,
      fetch: fetchMock,
      now: () => NOW,
    });

    await expect(executor.execute(syncJob({ direction: 'pull', conflictPolicy: 'prefer_remote' })))
      .rejects.toThrow('Malicious YAML content detected');
    expect((await portfolioStore.listByUser(USER_ID)).items).toHaveLength(0);
  });

  it('fails closed without a usable connected integration credential', async () => {
    const executor = new ConsolePortfolioSyncExecutor({
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord({
        accessTokenCiphertext: Buffer.from('not-a-valid-ciphertext'),
      })]),
      portfolioStore: new InMemoryPortfolioElementStore(),
      secretEncryption,
      fetch: createFetchMock([]),
      now: () => NOW,
    });

    await expect(executor.execute(syncJob({ direction: 'pull', conflictPolicy: 'fail' })))
      .resolves.toMatchObject({
        status: 'failed',
        operationalErrorCode: 'portfolio_sync_credential_unavailable',
      });
  });

  it('honors fail conflict policy without returning repository content', async () => {
    const portfolioStore = new InMemoryPortfolioElementStore([{
      userId: USER_ID,
      type: 'personas',
      name: 'helper',
      canonicalName: 'helper',
      displayName: 'Helper',
      version: 1,
      updatedAt: NOW,
      validationStatus: 'valid',
      tags: [],
      metadata: { name: 'Helper' },
      content: 'local body',
    }]);
    const fetchMock = createFetchMock([
      route('GET', '/repos/alice/dollhouse-portfolio/contents/personas/helper.md', 200, {
        content: Buffer.from('remote body', 'utf8').toString('base64'),
        sha: 'remote-sha',
      }),
    ]);
    const executor = new ConsolePortfolioSyncExecutor({
      integrationStore: new InMemoryUserIntegrationStore([integrationRecord()]),
      portfolioStore,
      secretEncryption,
      fetch: fetchMock,
      now: () => NOW,
    });

    await expect(executor.execute(syncJob({ direction: 'push', conflictPolicy: 'fail' })))
      .resolves.toEqual({
        status: 'failed',
        operationalErrorCode: 'portfolio_sync_conflict',
        resultSummary: {
          provider: 'github',
          direction: 'push',
          conflict_policy: 'fail',
          pulled: 0,
          pushed: 0,
          updated: 0,
          skipped: 0,
          conflicts: 1,
        },
      });
  });
});

function integrationRecord(overrides: Partial<UserIntegrationRecord> = {}): UserIntegrationRecord {
  return {
    id: INTEGRATION_ID,
    userId: USER_ID,
    provider: 'github',
    externalAccountLabel: 'alice',
    externalInstallationId: 'installation-123',
    authorizedPermissions: {
      repository_selection: 'selected',
      permissions: { contents: 'write' },
    },
    accessTokenCiphertext: secretEncryption.encrypt(
      Buffer.from('ghu_test_token', 'utf8'),
      integrationSecretContext('access_token', USER_ID, 'github'),
    ),
    refreshTokenCiphertext: null,
    credentialKeyVersion: 'integration-test-key',
    status: 'connected',
    errorReason: null,
    cleanupAttemptCount: 0,
    cleanupNextAttemptAt: null,
    cleanupLeaseId: null,
    cleanupLeaseExpiresAt: null,
    connectedAt: NOW,
    lastSyncAt: null,
    revokedAt: null,
    ...overrides,
  };
}

function syncJob(overrides: {
  readonly direction: 'pull' | 'push' | 'bidirectional';
  readonly conflictPolicy: 'fail' | 'prefer_local' | 'prefer_remote';
}) {
  return {
    id: '6c490ce1-86b5-4d5a-bec8-4b681a528d38',
    userId: USER_ID,
    integrationId: INTEGRATION_ID,
    direction: overrides.direction,
    conflictPolicy: overrides.conflictPolicy,
    status: 'running' as const,
    claimVersion: 1,
    claimedByWorkerId: 'worker-a',
    leaseUntil: new Date('2026-05-31T12:01:00.000Z'),
    attemptCount: 1,
    resultSummary: null,
    operationalErrorCode: null,
    createdAt: new Date('2026-05-31T11:59:00.000Z'),
    startedAt: NOW,
    completedAt: null,
  };
}

function createFetchMock(routes: readonly MockRoute[]): jest.MockedFunction<typeof fetch> {
  return jest.fn<typeof fetch>((input, init) => {
    const url = new URL(inputUrl(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const match = routes.find(candidate => candidate.method === method && candidate.path === url.pathname);
    if (!match) {
      return Promise.resolve(jsonResponse(500, { message: `unexpected ${method} ${url.pathname}` }));
    }
    return Promise.resolve(jsonResponse(match.status, match.body));
  });
}

interface MockRoute {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly body: unknown;
}

function route(method: string, path: string, status: number, body: unknown): MockRoute {
  return { method, path, status, body };
}

function emptyDirectoryRoutes(owner: string, repo: string, directories: readonly string[]): readonly MockRoute[] {
  return directories.map(directory =>
    route('GET', `/repos/${owner}/${repo}/contents/${directory}`, 404, {}));
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function inputUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function bodyString(body: BodyInit | null | undefined): string {
  return typeof body === 'string' ? body : '';
}
