import { assertNamedReadEvidence } from '../../../src/elements/base/ElementNameEvidence.js';
import { loadIssue } from '../../../src/security/contentRejection.js';
import {afterAll,it,expect,jest} from '@jest/globals';
import {mkdir,writeFile} from 'node:fs/promises';
import {eq} from 'drizzle-orm';
import {withUserContext} from '../../../src/database/rls.js';
import {elements} from '../../../src/database/schema/elements.js';
import {DollhouseMCPServer} from '../../../src/index.js';
import {getElementTools} from '../../../src/server/tools/ElementTools.js';
import {preConfirmAllOperations} from '../../helpers/portfolioTestHelper.js';
import {PortfolioService} from '../../../src/web-console/modules/portfolio/PortfolioService.js';
import {InMemoryUserIntegrationStore, InMemoryPortfolioSyncJobStore, type ConsoleRequest} from '../../../src/web-console/index.js';
import {ManagerBackedPortfolioElementStore, type ManagerBackedPortfolioManagers} from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import {createIntegrationContainer} from '../../helpers/integration-container.js';
import {cleanupAllTestData,closeTestDb,ensureTestUser,getTestDb} from './test-db-helpers.js';
import {DatabaseStorageLayerFactory} from '../../../src/storage/DatabaseStorageLayerFactory.js';
import {ElementType} from '../../../src/portfolio/types.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import type { MCPAQLHandler } from '../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import type { ElementCRUDHandler } from '../../../src/handlers/ElementCRUDHandler.js';
import { isWritableStorageLayer, type UnindexedEntry } from '../../../src/storage/IStorageLayer.js';

afterAll(closeTestDb);
const direction = ' contains a hidden text-direction control';
const identifier = ' contains a direction mark in an identifier';
const cases = [
  ['Override', 'description: "secret\u202Eend"', 'description' + direction],
  ['Embedding', 'description: "secret\\u202Aend"', 'description' + direction],
  ['Isolate', 'description: "secret\\u2066end"', 'description' + direction],
  ['Nul', 'description: "secret\\0end"', 'description contains a non-printable control character'],
  ['Name', 'name: "secret\\u200Eend"', 'name' + identifier],
  ['Uri', 'references: [{type: portfolio, uri: "portfolio://secret\\u200Fmore"}]', 'references[0].uri' + identifier],
  ['Tools', 'tools: {allowed: ["secret\\u061Cmore"]}', 'tools.allowed[0]' + identifier],
  ['Denied', 'tools: {allowed: [], denied: ["secret\\u200Emore"]}', 'tools.denied[0]' + identifier],
  ['Policy', 'gatekeeper: {deny: ["secret\\u200Emore"]}', 'gatekeeper.deny[0]' + identifier],
  ['Badkey', 'metadata: {"n\\u200eame": secret}', 'metadata contains a mapping key with unsafe Unicode characters'],
  ['Spoof', '"gatekeeper.deny": "secret\\u200e"\nname: "secret\\0"', 'name contains a non-printable control character'],
  ['MemoryTag', 'tags: ["secret\\u200E"]', 'tags[0]' + identifier],
  ['MemoryAnchor', 'entries: &аnchor []', 'metadata contains an unsafe YAML anchor'],
  ['MemoryBroken', 'entries: [{content: "secret\\u2028end"', 'content is not valid memory YAML'],
  ['MemoryName', 'name: "secret\\u200E"', 'metadata.name' + identifier],
  ['MemoryArrayName', 'name: [secret]', 'name has an invalid field value'],
  ['MemoryArrayDescription', 'description: [secret]', 'description has an invalid field value'],
  ['MemoryField', 'name: [secret]', 'name has an invalid field value'],
] as const;

it.each(['file', 'database'])('%s reports stored Unicode refusals without disclosing values', async backend => {
  const env = await createIntegrationContainer({willRunProductionBootstrap: true});
  const container = env.container;
  const user = await ensureTestUser();
  if (backend === 'database') {
    container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
    container.register('UserIdResolver', () => () => user, {override: true});
  }
  const server = new DollhouseMCPServer(container);
  try {
    await server.listPersonas();
    preConfirmAllOperations(container);
    const aql = container.resolve<MCPAQLHandler>('mcpAqlHandler');
    const crud = container.resolve<ElementCRUDHandler>('ElementCRUDHandler');
    const lookup = container.resolve<ElementManagerLookup>('ElementManagerLookup');
    const managers = Object.fromEntries(Object.values(ElementType).map(type => [type, lookup.managerFor(type)])) as unknown as ManagerBackedPortfolioManagers;
    const store = new ManagerBackedPortfolioElementStore({managers, getCurrentUserId: () => user});
    const service = new PortfolioService(store, new InMemoryUserIntegrationStore(), new InMemoryPortfolioSyncJobStore());
    const discrete = getElementTools(crud);

    async function seed(type: ElementType, name: string, field: string) {
      const memory = type === ElementType.MEMORY;
      const raw = memory ? 'metadata: {name: ' + name + ', description: Safe}\n' + field :
        '---\n' + (field.includes('name:') ? '' : 'name: ' + name + '\n')
        + (field.startsWith('description:') ? '' : 'description: Safe fixture\n') + field + '\n---\nExample instructions.';
      let stored = raw;
      if (name === 'MemoryName' || name === 'MemoryArrayName' || name === 'MemoryArrayDescription') stored = 'metadata: {' + field + '}\nentries: []';
      if (name === 'MemoryField') stored = '---\n' + field + '\n---\nBody';
      const layer = lookup.managerFor(type)['storageLayer'];
      if (isWritableStorageLayer(layer)) {
        expect(backend).toBe('database');
        const ref = await layer.writeContent(type, name, memory ? 'metadata: {name: ' + name + '}\nentries: []' :
          '---\nname: ' + name + '\ndescription: Safe\n---\nInstructions.', {description: 'Safe', author: '', version: '1.0.0', tags: []});
        await withUserContext(getTestDb(), user, tx => tx.update(elements).set({rawContent: stored}).where(eq(elements.id, ref)));
        return ref;
      }
      expect(backend).toBe('file');
      const ref = (name.includes(' ') ? 'mixed' : name.toLowerCase()) + (memory ? '.yaml' : '.md');
      const dir = env.portfolioManager.getElementDir(type);
      await mkdir(dir, {recursive: true});
      await writeFile(dir + '/' + ref, stored);
      return ref;
    }

    for (const type of [ElementType.AGENT, ElementType.MEMORY]) {
      const req = {consoleAuthentication: {userId: user}, query: {type}} as unknown as ConsoleRequest;
      const tool = (operation: string, name?: string) => discrete.find(item => item.tool.name === operation)!.handler({type, name});
      const read = (operation: string, name?: string) => aql.handleRead({operation, params: {element_type: type, ...(name && {element_name: name})}});
      if (type === ElementType.AGENT) {
        const mixed = 'Hello Жизнь';
        await seed(type, mixed, 'name: ' + mixed);
        expect(await crud.reloadElements(type)).toMatchObject({complete: true});
        for (const output of [await read('list_elements'), await tool('list_elements'), await service.listElements(req),
          await read('get_element', mixed), await tool('get_element_details', mixed), await service.getElement(req, type, mixed)]) {
          expect(JSON.stringify(output)).toContain(mixed);
        }
        for (const output of [await read('activate_element', mixed), await tool('activate_element', mixed)]) {
          expect(JSON.stringify(output)).toContain('activated successfully');
        }
      }
      if (type === ElementType.MEMORY) {
        const named = jest.spyOn(store, 'findByName').mockImplementationOnce(async () => {
          const unknown = {name: 'Error', reason: 'private', candidateNames: [], unattributed: true};
          assertNamedReadEvidence('unresolved', true, new Map<string, UnindexedEntry>([
            ['first.yaml', {...unknown, loadIssue: loadIssue('name' + identifier)}],
            ['second.yaml', {...unknown, loadIssue: loadIssue('description' + direction)}],
            ['third.yaml', {...unknown, loadIssue: {description: 'private'}}],
            ['storage.yaml', unknown],
          ]), true);
          return null;
        });
        try {
          const result = await service.getElement(req, type, 'unresolved');
          expect(result).toMatchObject({status: 503, body: {failures: [
            {reference: 'first.yaml', reason: 'name' + identifier},
            {reference: 'second.yaml', reason: 'description' + direction},
            {reference: 'third.yaml', reason: 'Storage or validation operation failed'},
            {reference: 'storage.yaml', reason: 'Storage or validation operation failed'},
          ]}});
          expect(JSON.stringify(result)).not.toContain('private');
        } finally {
          named.mockRestore();
        }
      }
      const fixtures: (readonly [string, string, string])[] = cases.filter(([name]) => name.startsWith('Memory') === (type === ElementType.MEMORY));
      if (backend === 'file' && type === ElementType.MEMORY) {
        fixtures.push(['MemoryControl', 'instructions: require(secret)', 'instructions contains a blocked YAML pattern']);
      }
      const refs = new Map<string, string>();
      for (const [name, field] of fixtures) refs.set(name, await seed(type, name, field));
      const lists = [await crud.reloadElements(type), await read('list_elements'), await tool('list_elements'), await service.listElements(req)];
      for (const [name, , reason] of fixtures) {
        const ref = refs.get(name)!;
        const detail = await service.getElement(req, type, name);
        expect(detail.status).toBe(503);
        expect(detail.body).toMatchObject({failures: expect.arrayContaining([{reference: ref, reason}])});
        const outputs = [...lists, await read('get_element', name), await read('get_element_details', name),
          await read('activate_element', name), await tool('get_element_details', name), await tool('activate_element', name), detail];
        for (const output of outputs) {
          const text = JSON.stringify(output);
          expect(text).toContain(ref);
          expect(text).toContain(reason);
          expect(text).not.toContain('secret');
        }
        if (backend === 'database') {
          expect(lookup.managerFor(type).getInvalidElements()).toContainEqual(expect.objectContaining({filePath: ref, clientSafeReason: reason}));
        }
      }
    }
  } finally {
    await server.dispose();
    await env.dispose();
    await cleanupAllTestData();
  }
}, 120000);
