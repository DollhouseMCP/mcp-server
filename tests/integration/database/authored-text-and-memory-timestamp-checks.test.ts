import type {PersonaManager} from '../../../src/persona/PersonaManager.js';
import { MCPAQLHandler, type HandlerRegistry } from '../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { Gatekeeper } from '../../../src/handlers/mcp-aql/Gatekeeper.js';
import { PermissionLevel } from '../../../src/handlers/mcp-aql/GatekeeperTypes.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import yaml from 'js-yaml';
import { ManagerBackedPortfolioElementStore, type ManagerBackedPortfolioManagers } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
import { PortfolioElementRequestValidationError } from '../../../src/web-console/stores/IPortfolioElementStore.js';
import { createIntegrationContainer } from '../../helpers/integration-container.js';
import { cleanupAllTestData, closeTestDb, ensureTestUser, getTestDb } from './test-db-helpers.js';
import { DatabaseStorageLayerFactory } from '../../../src/storage/DatabaseStorageLayerFactory.js';
import { ElementType } from '../../../src/portfolio/types.js';
import type { ElementManagerLookup } from '../../../src/elements/ElementManagerLookup.js';
import type { ElementCrudContext } from '../../../src/handlers/element-crud/types.js';
import { createElement } from '../../../src/handlers/element-crud/createElement.js';
import { editElement } from '../../../src/handlers/element-crud/editElement.js';
import { upgradeElement } from '../../../src/handlers/element-crud/upgradeElement.js';

afterAll(closeTestDb);
const name = 'Request Fixture';

describe.each(['file', 'database'])('%s edit request boundary', backend => {
  let env: Awaited<ReturnType<typeof createIntegrationContainer>>;
  let lookup: ElementManagerLookup;
  let context: ElementCrudContext;
  beforeEach(async () => {
    env = await createIntegrationContainer();
    if (backend === 'database') {
      const user = await ensureTestUser();
      env.container.replace('StorageLayerFactory', () => new DatabaseStorageLayerFactory(getTestDb(), () => user));
      env.container.register('UserIdResolver', () => () => user, {override: true});
    }
    lookup = env.container.resolve<ElementManagerLookup>('ElementManagerLookup');
    context = {ensureInitialized: async () => {}, getPersonaIndicator: () => '', getManagerForType: type => lookup.managerFor(type),
      memoryManager: lookup.managerFor(ElementType.MEMORY), portfolioManager: env.portfolioManager,
    } as ElementCrudContext;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await env.dispose();
    await cleanupAllTestData();
  });
  function consoleStore() {
    const managers = Object.fromEntries(Object.values(ElementType).map(type => [type, lookup.managerFor(type)])) as unknown as ManagerBackedPortfolioManagers;
    return new ManagerBackedPortfolioElementStore({managers, getCurrentUserId: () => '11111111-1111-4111-8111-111111111111'});
  }
  function mcpHandler() {
    for (const type of Object.values(ElementType)) {
      const key = `${type === ElementType.MEMORY ? 'memory' : type.slice(0, -1)}Manager`;
      Object.assign(context, {[key]: lookup.managerFor(type)});
    }
    const gatekeeper = new Gatekeeper(undefined, {enableAuditLogging: false});
    gatekeeper.recordConfirmation('create_element', PermissionLevel.CONFIRM_SESSION);
    gatekeeper.recordConfirmation('import_element', PermissionLevel.CONFIRM_SESSION);
    gatekeeper.recordConfirmation('edit_element', PermissionLevel.CONFIRM_SESSION);
    gatekeeper.recordConfirmation('upgrade_element', PermissionLevel.CONFIRM_SESSION);
    return new MCPAQLHandler({gatekeeper, memoryManager: context.memoryManager, elementCRUD: {
      createElement: (args: Parameters<typeof createElement>[1]) => createElement(context, args),
      editElement: (args: Parameters<typeof editElement>[1]) => editElement(context, args),
      upgradeElement: (args: Parameters<typeof upgradeElement>[1]) => upgradeElement(context, args),
      getActiveElementsForPolicy: async () => [],
      getPolicyElementsForReport: async () => ({items: [], failures: [], complete: true}),
      getElementDetails: async () => { throw new Error('Element not found'); },
    }} as unknown as HandlerRegistry);
  }
  async function seed(type: ElementType) {
    const manager = lookup.managerFor(type);
    await manager.writeDefinitionContent('---\nname: Request Fixture\ndescription: Original description\nversion: 1.0.0\ninstructions: Follow the original instructions\n---\nOriginal reference body\n', {kind: 'create', path: 'request-fixture.md'});
    return manager;
  }

  const prose = [
    {type:ElementType.AGENT, field:'systemPrompt', fields:(v:string)=>({systemPrompt:v})},
    {type:ElementType.AGENT, field:'goal.template', fields:(v:string)=>({goal:{template:v,parameters:[]}})},
    {type:ElementType.AGENT, field:'goal.successCriteria[0]', fields:(v:string)=>({goal:{template:'Safe goal',parameters:[],successCriteria:[v]}})},
    {type:ElementType.SKILL, field:'parameters[0].description', fields:(v:string)=>({parameters:[{name:'input',type:'string',description:v}]})},
    {type:ElementType.TEMPLATE, field:'variables[0].description', fields:(v:string)=>({variables:[{name:'input',type:'string',description:v}]})},
    {type:ElementType.ENSEMBLE, field:'tags[0]', fields:(v:string)=>({tags:[v]})},
    {type:ElementType.PERSONA, field:'tags[0]', fields:(v:string)=>({tags:[v]})},
  ];
  it.each(prose.flatMap(test => [0x200b,0xfeff,0x202e].map(cp=>({...test,cp}))))(
    'refuses raw $type $field U+$cp before create or edit writes',async ({type,field,fields,cp})=>{
      const manager=await seed(type);const before=(await manager.findForUpdate(name))!.content;
      const save=jest.spyOn(manager,'save');const write=jest.spyOn(manager,'writeDefinitionContent');
      const handler=mcpHandler();const authored=fields(`Follow${String.fromCodePoint(cp)} these instructions`);
      const expected={success:false,code:'element_request_invalid',issues:expect.arrayContaining([expect.objectContaining({path:field})])};
      expect(await handler.handleCreate({operation:'create_element',params:{element_name:'new-prose',element_type:type,description:'Safe fixture',content:'Safe reference body',metadata:authored}})).toMatchObject(expected);
      expect(await handler.handleUpdate({operation:'edit_element',params:{element_name:name,element_type:type,input:authored}})).toMatchObject(expected);
      expect(save).not.toHaveBeenCalled();expect(write).not.toHaveBeenCalled();
      expect((await manager.findForUpdate(name))!.content).toBe(before);expect(await manager.findForUpdate('new-prose')).toBeUndefined();
    });
  it.each([ElementType.PERSONA,ElementType.SKILL,ElementType.TEMPLATE,ElementType.AGENT].flatMap(type=>[undefined,'','   '].flatMap(content=>[undefined,'','   '].map(instructions=>({type,content,instructions})))))(
    'refuses bodyless console $type content=$content instructions=$instructions',async ({type,content,instructions})=>{
      const manager=lookup.managerFor(type);const write=jest.spyOn(manager,'writeOrdinaryDefinitionContent');
      await expect(consoleStore().create({userId:'11111111-1111-4111-8111-111111111111',type,name:'empty-create',displayName:null,
        metadata:{description:'Safe fixture',...(instructions===undefined?{}:{instructions})},tags:[],now:new Date(),...(content===undefined?{}:{content})}))
        .rejects.toBeInstanceOf(PortfolioElementRequestValidationError);
      expect(write).not.toHaveBeenCalled();expect(await manager.findForUpdate('empty-create')).toBeUndefined();
    });
  it.each([ElementType.MEMORY,ElementType.ENSEMBLE])('permits empty body for optional-body type %s',async type=>{
    const created=await consoleStore().create({userId:'11111111-1111-4111-8111-111111111111',type,name:'empty-allowed',displayName:null,metadata:{description:'Safe fixture'},tags:[],now:new Date(),content:''});
    expect(created.name).toBe('empty-allowed');expect(await lookup.managerFor(type).findForUpdate('empty-allowed')).toBeDefined();
  });
  it.each(['json','bundle'].flatMap(route=>['instructions','tags'].flatMap(field=>[0x2028,0x2029,0xfeff,0x85,0x200b].map(cp=>({route,field,cp})))))(
    'refuses raw persona $route $field U+$cp before publication',async ({route,field,cp})=>{
      const manager=lookup.managerFor(ElementType.PERSONA) as PersonaManager;
      const value=`Follow${String.fromCodePoint(cp)} these instructions`;
      const exported={metadata:{name:'Imported raw',description:'Safe fixture',...(field==='tags'?{tags:[value]}:{})},content:'Safe reference body',...(field==='instructions'?{instructions:value}:{}),filename:'imported-raw.md',exportedAt:new Date().toISOString()};
      const input=route==='json'?Buffer.from(JSON.stringify(exported)).toString('base64'):JSON.stringify({version:'1.0',personaCount:1,personas:[exported]});
      const write=jest.spyOn(manager,'writeDefinitionContent');
      await expect(manager.importPersona(input)).rejects.toMatchObject({code:'element_request_invalid',issues:expect.any(Array)});
      expect(write).not.toHaveBeenCalled();expect(await manager.findForUpdate('Imported raw')).toBeUndefined();
    });
  it.each([false,true])('normalizes entry timestamp for trust comparison without hiding content changes: changed=%s',async changed=>{
    const store=consoleStore();const userId='11111111-1111-4111-8111-111111111111';
    const record=await store.create({userId,type:'memories',name,displayName:null,metadata:{description:'Safe timestamp fixture'},content:yaml.dump({entries:[{id:'fixed',content:'Safe existing note',timestamp:'2026-01-01T00:00:00.000Z',trustLevel:'trusted',sanitizedContent:'Safe existing note',sanitizedPatterns:[]}]}),tags:[],now:new Date(),writeIntent:'replication'});
    const document=yaml.load(record.content) as {entries:Record<string,unknown>[]};
    document.entries[0].timestamp='2025-12-31T19:00:00-05:00';
    if(changed) document.entries[0].content='Changed note';
    await store.update({userId,type:'memories',canonicalName:record.canonicalName,expectedVersion:record.version,expectedContentHash:record.contentHash,content:yaml.dump(document),now:new Date()});
    const saved=yaml.load((await lookup.managerFor(ElementType.MEMORY).findForUpdate(name))!.content) as typeof document;
    expect(saved.entries[0].trustLevel).toBe(changed?'untrusted':'trusted');
    expect(saved.entries[0].content).toBe(changed?'Changed note':'Safe existing note');
  });
});
