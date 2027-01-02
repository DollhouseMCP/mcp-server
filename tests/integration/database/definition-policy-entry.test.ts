import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { ElementInstaller } from '../../../src/collection/ElementInstaller.js';
import express from 'express';
import supertest from 'supertest';
import { createApiRoutes } from '../../../src/web/routes.js';
import type { GitHubClient } from '../../../src/collection/GitHubClient.js';
import { evaluateCliToolPolicy } from '../../../src/handlers/mcp-aql/policies/ToolClassification.js';
import type { ActiveElement } from '../../../src/handlers/mcp-aql/policies/ElementPolicies.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import { ElementCRUDDispatcher } from '../../../src/handlers/mcp-aql/ElementCRUDDispatcher.js';
import { Gatekeeper } from '../../../src/handlers/mcp-aql/Gatekeeper.js';
import { PermissionLevel } from '../../../src/handlers/mcp-aql/GatekeeperTypes.js';
import { MCPAQLHandler, type HandlerRegistry } from '../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { OperationRegistry } from '../../../src/handlers/mcp-aql/OperationRegistry.js';
import { SchemaDispatcher } from '../../../src/handlers/mcp-aql/SchemaDispatcher.js';
import { ElementType } from '../../../src/portfolio/types.js';
import { InMemoryUserIntegrationStore, InMemoryPortfolioSyncJobStore, type ConsoleRequest } from '../../../src/web-console/index.js';
import { CollectionInstallService } from '../../../src/web-console/modules/collection/CollectionInstallService.js';
import { PortfolioService } from '../../../src/web-console/modules/portfolio/PortfolioService.js';
import { portfolioElementEtag } from '../../../src/web-console/modules/portfolio/PortfolioDtos.js';
import { ConsolePortfolioSyncExecutor } from '../../../src/web-console/services/portfolio-sync/ConsolePortfolioSyncExecutor.js';
import { ManagerBackedPortfolioElementStore, type ManagerBackedPortfolioManagers } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';

const name = 'foo';
const description = 'Policy fixture';
const content = 'Safe reference material';
const userId = '11111111-1111-4111-8111-111111111111';
const type = ElementType.PERSONA;
const path = 'library/personas/test/foo.md';
const routes = ['mcp-create', 'mcp-edit', 'console-create', 'console-edit', 'schema', 'dispatcher', 'persona',
  'preview', 'commit', 'collection', 'console-install', 'url', 'replication'];
let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
let lookup: ElementManagerLookup;
let store: ManagerBackedPortfolioElementStore;

beforeEach(async () => {
  env = await createIntegrationContainer({ willRunProductionBootstrap: true });
  await env.container.preparePortfolio();
  lookup = env.container.resolve('ElementManagerLookup');
  const managers = Object.fromEntries(Object.values(ElementType).map(key => [key, lookup.managerFor(key)])) as unknown as ManagerBackedPortfolioManagers;
  store = new ManagerBackedPortfolioElementStore({ managers, getCurrentUserId: () => userId });
});
afterEach(async () => {
  jest.restoreAllMocks();
  await env.dispose();
});

function request(body: unknown): ConsoleRequest {
  return { body, headers: {}, consoleAuthentication: { userId } } as ConsoleRequest;
}

async function invoke(route: string, gatekeeper: object) {
  const metadata = { description, gatekeeper };
  const item = { name, type, content, metadata };
  const original = route.endsWith('edit') ? await store.create({ ...item, metadata: { description }, userId,
    displayName: null, tags: [], now: new Date() }) : undefined;
  const service = new PortfolioService(store, new InMemoryUserIntegrationStore(), new InMemoryPortfolioSyncJobStore());
  if (route === 'preview' || route === 'commit') return service.importPortfolio(request({ items: [item],
    ...(route === 'commit' ? { mode: route } : {}) }));
  if (route === 'console-create') return service.createElement(request(item), type);
  if (route === 'console-edit' && original) {
    const req = request({ metadata });
    req.headers = { 'if-match': portfolioElementEtag(original) };
    return service.updateElement(req, type, original.canonicalName);
  }
  const raw = definition(gatekeeper);
  if (route === 'replication') {
    const unused = (): never => { throw new Error('Unexpected sync credential access'); };
    const sync = new ConsolePortfolioSyncExecutor({ portfolioStore: store, integrationStore: new InMemoryUserIntegrationStore(),
      secretEncryption: { encrypt: unused, decrypt: unused } });
    type Pull = Parameters<typeof sync['pullElement']>;
    await sync['pullElement']({ userId } as Pull[0], type, {
      name, canonicalName: name, displayName: null, source: raw, content, metadata, tags: [],
    }, { pulled: 0 } as Pull[3]);
    return { success: true };
  }
  if (route === 'url') {
    const download = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(raw));
    const response = await supertest(express().use(createApiRoutes(env.portfolioDir))).post('/install').send({ path, name, type });
    expect(download).toHaveBeenCalledWith('https://raw.githubusercontent.com/DollhouseMCP/collection/main/' + path);
    return response.body;
  }
  if (['collection', 'console-install'].includes(route)) {
    const client = env.container.resolve<GitHubClient>('GitHubClient');
    jest.spyOn(client, 'fetchFromGitHub').mockResolvedValue({ type: 'file', content: Buffer.from(raw).toString('base64') });
    const installer = env.container.resolve<ElementInstaller>('ElementInstaller');
    if (route === 'console-install') {
      const fetchAndValidate = async (source: string) => {
        const result = await installer.fetchAndValidate(source);
        return { ...result, metadata: { ...result.metadata } };
      };
      return new CollectionInstallService({ installer: { fetchAndValidate }, portfolioStore: store }).install(request({ path }));
    }
    const { collectionHandler } = await env.container.bootstrapHandlers();
    const gate = new Gatekeeper(undefined, { enableAuditLogging: false });
    gate.recordConfirmation('install_collection_content', PermissionLevel.CONFIRM_SESSION);
    const handler = new MCPAQLHandler({ gatekeeper: gate, collectionHandler, memoryManager: env.container.resolve('MemoryManager'),
      elementCRUD: { getActiveElementsForPolicy: async () => [] } } as unknown as HandlerRegistry);
    return handler.handleCreate({ operation: 'install_collection_content', params: { path } });
  }
  const bundle = await env.container.bootstrapHandlers();
  if (route === 'persona') return bundle.personaHandler.importPersona(raw, false, 'typed');
  const gate = new Gatekeeper(undefined, { enableAuditLogging: false });
  gate.recordConfirmation('create_element', PermissionLevel.CONFIRM_SESSION);
  gate.recordConfirmation('edit_element', PermissionLevel.CONFIRM_SESSION);
  const registry = { elementCRUD: bundle.elementCrudHandler, gatekeeper: gate, memoryManager: env.container.resolve('MemoryManager') } as HandlerRegistry;
  const handler = new MCPAQLHandler(registry);
  if (route === 'mcp-create') return handler.handleCreate({ operation: 'create_element', params: {
    element_name: name, element_type: type, description, content, metadata } });
  if (route === 'mcp-edit') return handler.handleUpdate({ operation: 'edit_element', params: {
    element_name: name, element_type: type, input: { gatekeeper } } });
  const params = { data: JSON.stringify({ exportVersion: '1.0', elementType: type, elementName: name,
    format: 'json', data: JSON.stringify({ ...item, description }) }) };
  return route === 'schema'
    ? SchemaDispatcher.dispatch('import_element', params, registry, undefined, new OperationRegistry(), { entry_point: 'mcp_aql' })
    : new ElementCRUDDispatcher(registry).dispatch('import', { operation: 'import_element', params });
}

it.each(routes.flatMap(route => ['exact', 'invalid', 'wildcard'].map(shape => ({ route, shape }))))(
  '$route with $shape restrictions', async ({ route, shape }) => {
    const wildcard = shape === 'wildcard';
    const denyPatterns = shape === 'invalid' ? 3 : ['mcp__dollhousemcp__' + (wildcard ? 'get_*' : 'delete_element')];
    const policy = { externalRestrictions: { description: 'Guard', denyPatterns } };
    const result = await invoke(route, policy)
      .catch(error => ({ error: String(error), issues: error.issues ?? error.detail }));
    const text = JSON.stringify(result);
    const author = route.endsWith('create') || route.endsWith('edit');
    const saved = await lookup.managerFor(type).findForUpdate(name);
    if (shape === 'invalid' && route === 'url') {
      expect(result).toMatchObject({ success: true });
      expect(saved?.element.metadata.gatekeeper).toEqual(policy);
      return;
    }
    if (shape === 'invalid' || (author && !wildcard)) {
      expect(text).toMatch(shape === 'invalid' ? /denyPatterns|gatekeeper|invalid_definition|definition did not pass validation/iu : /delete_element/u);
      expect(saved?.element.metadata.gatekeeper).toBeUndefined();
      return;
    }
    expect(text).not.toMatch(/"error"|success":false|"outcome":"invalid"/u);
    if (route === 'preview' || route === 'commit') {
      expect(result).toMatchObject({ status: 200, body: { items: [{ outcome: 'created' }] } });
    }
    if (['url', 'collection'].includes(route)) expect(result).toMatchObject({ success: true });
    if (route === 'console-install') expect(result).toMatchObject({ status: 201 });
    if (['persona', 'dispatcher', 'schema'].includes(route)) expect(text).toMatch(/successfully/u);
    if (wildcard) {
      const element = { name, type: 'persona', metadata: { name, gatekeeper: saved?.element.metadata.gatekeeper ?? policy } } as ActiveElement;
      const prefix = 'mcp__dollhousemcp__';
      expect(evaluateCliToolPolicy(prefix + 'get_weather', {}, [element]).behavior).toBe('deny');
      expect(evaluateCliToolPolicy(prefix + 'mcp_aql_read', { operation: 'get_build_info' }, [element]).behavior).toBe('deny');
    }
    if (route === 'preview') expect(saved).toBeUndefined();
    else {
      expect(saved?.element.metadata.gatekeeper).toEqual(policy);
      expect(saved?.content).not.toContain('Hook required');
    }
  });

function definition(gatekeeper: object) {
  return ['---', 'name: ' + name, 'description: ' + description, 'gatekeeper: ' + JSON.stringify(gatekeeper), '---', content].join('\n');
}

it.each(['mcp_aql_read', 'mcp_aql'])('recovers live owners without adding rules to the session report via %s', async endpoint => {
  const gatekeeper = { externalRestrictions: { description, denyPatterns: ['mcp__*__deactivate_element'] } };
  await store.create({ userId, type: 'skills', name, displayName: name, tags: [], writeIntent: 'replication',
    metadata: { description, gatekeeper }, content, now: new Date() });
  for (const [group, member, kind] of [['inner', name, 'skills'], ['outer', 'inner', 'ensembles']]) {
    await store.create({ userId, name: group, type: 'ensembles', displayName: group, tags: [], now: new Date(),
      metadata: { description, allowNested: true, elements: [{ element_type: kind, element_name: member }] }, content: '' });
  }
  const { elementCrudHandler } = await env.container.bootstrapHandlers();
  const activated = await elementCrudHandler.activateElement('outer', 'ensembles');
  expect(JSON.stringify(activated).split('deactivate_element via mcp_aql_read')).toHaveLength(2);
  const sessionId = elementCrudHandler['activationStore']?.getSessionId() ?? 'current';
  const handler = new MCPAQLHandler({ elementCRUD: elementCrudHandler, gatekeeper: new Gatekeeper(undefined, { enableAuditLogging: false }),
    memoryManager: env.container.resolve('MemoryManager') } as HandlerRegistry);
  const report = await handler['getPolicyReportElements'](sessionId);
  expect(report.items.map(item => item.name)).toEqual([name]);
  for (const [target, decision] of [['inner', 'allow'], ['outer', 'allow'], [name, 'allow'], ['unrelated', 'deny']]) {
    const result = await handler.handleRead({ operation: 'evaluate_permission', params: {
      session_id: sessionId, platform: 'antigravity', tool_name: 'mcp__dollhousemcp__' + endpoint,
      input: { operation: 'deactivate_element', params: { element_type: target === name ? 'skill' : 'ensemble', element_name: target } },
    } });
    expect(result).toMatchObject({ success: true, data: { decision } });
  }
});
