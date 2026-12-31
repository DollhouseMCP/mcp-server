import { allMemoryRequests } from '../../helpers/memoryRequestCases.js';
import yaml from 'js-yaml';
import type { ElementValidator } from '../../../src/services/validation/ElementValidator.js';
import { PersonaManager } from '../../../src/persona/PersonaManager.js';
import { MCPAQLHandler, type HandlerRegistry } from '../../../src/handlers/mcp-aql/MCPAQLHandler.js';
import { Gatekeeper } from '../../../src/handlers/mcp-aql/Gatekeeper.js';
import { PermissionLevel } from '../../../src/handlers/mcp-aql/GatekeeperTypes.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ManagerBackedPortfolioElementStore, type ManagerBackedPortfolioManagers } from '../../../src/web-console/stores/ManagerBackedPortfolioElementStore.js';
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
    if (type === ElementType.MEMORY) {
      await manager.create({name, description: 'Safe fixture', content: 'Safe existing memory entry'});
      return manager;
    }
    await manager.writeDefinitionContent('---\nname: Request Fixture\ndescription: Original description\nversion: 1.0.0\ninstructions: Follow the original instructions\n---\nOriginal reference body\n', {kind: 'create', path: 'request-fixture.md'});
    return manager;
  }




  it.each(Object.values(ElementType))('keeps confusable prose admissible for %s', async type => {
    const validator = (lookup.managerFor(type) as unknown as {validator:ElementValidator}).validator;
    const prose = 'Discuss bοolean values and ｆullwidth text';
    expect((await validator.validateCreate({name:'prose-fixture',description:prose,content:'Safe reference material'})).isValid).toBe(true);
    expect((await validator.validateEdit({}, {description:prose})).isValid).toBe(true);
  });

  const controls = [
    ...['retentionDays','retention_days'].map(path=>({type:ElementType.MEMORY,path,valid:'30'})),
    ...['retention_policy.default','retentionPolicy.default','retention_policy.byTag.keep','retention_policy.by_tag.keep','retentionPolicy.byTag.keep','retentionPolicy.by_tag.keep'].map(path=>({type:ElementType.MEMORY,path,valid:'30 days'})),
    {type:ElementType.TEMPLATE,path:'variables[0].name',valid:'name'},
    {type:ElementType.TEMPLATE,path:'variables[0].type',valid:'string'},
    {type:ElementType.TEMPLATE,path:'variables[0].type',valid:'custom-type'},
    {type:ElementType.AGENT,path:'gatekeeper.externalRestrictions.approvalPolicy.defaultScope',valid:'single'},
    {type:ElementType.AGENT,path:'gatekeeper.externalRestrictions.approvalPolicy.requireApproval[0]',valid:'moderate'},
    ...['onFull','on_full'].map(path=>({type:ElementType.MEMORY,path,valid:'error'})),
    {type:ElementType.SKILL,path:'parameters[0].type',valid:'boolean'},
    {type:ElementType.SKILL,path:'complexity',valid:'beginner'},
    {type:ElementType.SKILL,path:'version',valid:'1.0.1'},
    ...['onStepLimitReached','onExecutionFailure','retryBackoff','on_step_limit_reached','on_execution_failure','retry_backoff'].map(field=>({type:ElementType.AGENT,path:`resilience.${field}`,valid:field.toLowerCase().includes('backoff')?'linear':'pause'})),
    ...['autonomy.riskTolerance','autonomy.risk_tolerance','riskTolerance','risk_tolerance'].map(path=>({type:ElementType.AGENT,path,valid:'moderate'})),
    ...['decisionFramework'].map(path=>({type:ElementType.AGENT,path,valid:'hybrid'})),
    {type:ElementType.AGENT,path:'goal.parameters[0].type',valid:'string'},
    ...['activationStrategy','activation_strategy'].map(path=>({type:ElementType.ENSEMBLE,path,valid:'all'})),
    ...['conflictResolution','conflict_resolution'].map(path=>({type:ElementType.ENSEMBLE,path,valid:'last-write'})),
    ...['contextSharing','context_sharing'].map(path=>({type:ElementType.ENSEMBLE,path,valid:'full'})),
    {type:ElementType.ENSEMBLE,path:'elements[0].role',valid:'primary'},
    {type:ElementType.ENSEMBLE,path:'elements[0].activation',valid:'always'},
    {type:ElementType.ENSEMBLE,path:'elements[0].element_type',valid:'skill'},
    {type:ElementType.ENSEMBLE,path:'elements[0].type',valid:'skill'},
    ...['storageBackend','storage_backend'].map(path=>({type:ElementType.MEMORY,path,valid:'file'})),
    ...['privacyLevel','privacy_level'].map(path=>({type:ElementType.MEMORY,path,valid:'private'})),
    ...['output_format','outputFormat'].map(path=>({type:ElementType.TEMPLATE,path,valid:'text'})),
    {type:ElementType.PERSONA,path:'age_rating',valid:'all'},
  ];
  function fieldsFor(field:string,value:string):Record<string,unknown> {
    const record:Record<string,unknown> = field.startsWith('variables') ? {variables:[{name:'name',type:'string'}]} : field.startsWith('gatekeeper') ? {gatekeeper:{externalRestrictions:{description:'Safe policy',approvalPolicy:{requireApproval:[]}}}} : field.startsWith('parameters') ? {parameters:[{name:'flag',description:'Safe flag'}]}
      : field.startsWith('goal.') ? {goal:{template:'Execute {flag}',parameters:[{name:'flag',description:'Safe flag',required:false}]}}
      : field.startsWith('elements') ? {elements:[{element_name:'member',element_type:'skill'}]} : {};
    const keys=field.replaceAll(/\[(\d+)\]/g,'.$1').split('.');let target=record;
    for(const key of keys.slice(0,-1)){target[key]??={};target=target[key] as Record<string,unknown>;}
    target[keys.at(-1)!]=value;return record;
  }
  const routes = ['mcp-create', 'mcp-edit', 'mcp-bare', 'body-root', 'body-nested', 'root-create', 'nested-create', 'console-create', 'console-update', 'echo-body', 'echo-metadata', 'echo-both'];
  it.each(routes.flatMap(route => allMemoryRequests.map(row => ({route, ...row}))))(
    'applies memory setting $path on $route', async ({route, path, valid, invalid, expected, conflict}) => {
      const type = ElementType.MEMORY;
      const manager = await seed(type);
      const userId = '11111111-1111-4111-8111-111111111111';
      const store = consoleStore();
      const current = (await store.findByName(userId, type, name))!;
      const target = route.endsWith('create') ? 'new-memory' : name;
      const before = (await manager.findForUpdate(target))?.content;
      const handler = mcpHandler();
      async function send(fields: Record<string, unknown>) {
        const params = {element_type: type, element_name: target};
        if (route === 'mcp-create') return handler.handleCreate({operation: 'create_element', params: {
          ...params, description: 'New memory', content: 'A note', metadata: fields}});
        if (route === 'mcp-bare') return handler.handleUpdate({operation: 'edit_element', params: {...params, input: fields}});
        if (route === 'mcp-edit') return handler.handleUpdate({operation: 'edit_element', params: {...params, input: {metadata: fields}}});
        const content = yaml.dump({...(route.includes('nested') ? {metadata: fields} : fields), entries: []});
        if (route.endsWith('-create') && route !== 'console-create') return store.create({userId, type, name: target,
          displayName: null, metadata: {description: 'New memory'}, content, tags: [], now: new Date()});
        if (route === 'console-create') return store.create({userId, type, name: target, displayName: null,
          metadata: {description: 'New memory', ...fields}, content: 'A note', tags: [], now: new Date()});
        return store.update({userId, type, canonicalName: current.canonicalName, expectedVersion: current.version,
          expectedContentHash: current.contentHash, now: new Date(),
          metadata: route === 'echo-metadata' || route === 'echo-both' ? {...current.metadata, ...fields} : fields,
          content: route === 'echo-body' || route === 'echo-both' ? current.content : undefined,
          ...(route.startsWith('body-') ? {metadata: {description: 'Safe fixture'}, content} : {})});
      }
      const prefix = new Map([['mcp-create', ''], ['mcp-bare', ''], ['body-root', 'content.'], ['root-create', 'content.'],
        ['body-nested', 'content.metadata.'], ['nested-create', 'content.metadata.']]);
      const issue = (prefix.get(route) ?? 'metadata.') + path;
      for (const fields of conflict ? [...invalid, conflict] : invalid) {
        const result = await send(fields).catch((error: unknown) => error);
        expect(result).toMatchObject({code: 'element_request_invalid', issues: [expect.objectContaining({path: issue})]});
        expect((await manager.findForUpdate(target))?.content).toBe(before);
      }
      expect(await send(valid)).not.toMatchObject({success: false});
      manager.clearCache();
      const saved = (await manager.findForUpdate(target))!;
      expect(saved.element.metadata).toMatchObject(expected);
      expect(yaml.load(saved.content)).toMatchObject({metadata: expected});
    });

  function confusableValue(path:string,valid:string):string {
    if(path==='parameters[0].type') return 'bοolean';
    if(path.startsWith('retention')) return valid.replaceAll(/[0-9]/g,char=>String.fromCodePoint(char.codePointAt(0)!+0xfee0));
    return String.fromCodePoint(valid.codePointAt(0)!+0xfee0)+valid.slice(1);
  }
  const cases=controls.flatMap(control=>['mcp-create','mcp-edit','console-create','console-update'].flatMap(route=>[false,true].map(confusable=>({...control,route,confusable}))));
  it.each(cases)('$type $path $route confusable=$confusable',async({type,path,valid,route,confusable})=>{
    const value=confusable ? confusableValue(path,valid) : valid;
    const manager=await seed(type);const authored=fieldsFor(path,value);const store=consoleStore();const userId='11111111-1111-4111-8111-111111111111';
    const current=(await store.findByName(userId,type,name))!;
    const created=route.endsWith('create');const target=created?'control-created':name;
    const before=(await manager.findForUpdate(name))!.content;
    const admission=created ? await (manager as unknown as {validator:ElementValidator}).validator.validateCreate({name:target,description:'Safe fixture',content:'Safe reference material',...authored}) : await (manager as unknown as {validator:ElementValidator}).validator.validateEdit((await manager.findForUpdate(name))!.element,authored);
    const save=jest.spyOn(manager,'save');const write=jest.spyOn(manager,'writeDefinitionContent');const ordinary=jest.spyOn(manager,'writeOrdinaryDefinitionContent');const replace=jest.spyOn(manager,'replaceEditedElement');
    let result:unknown;let refused=false;
    try {
      if(route==='console-create') result=await store.create({userId,type,name:target,displayName:null,metadata:{description:'Safe fixture',...authored},tags:[],content:'Safe reference material',now:new Date()});
      else if(route==='console-update') result=await store.update({userId,type,canonicalName:current.canonicalName,expectedVersion:current.version,expectedContentHash:current.contentHash,metadata:{...current.metadata,...authored},now:new Date()});
      else {
        const handler=mcpHandler();result=created ? await handler.handleCreate({operation:'create_element',params:{element_name:target,element_type:type,description:'Safe fixture',content:'Safe reference material',metadata:authored}})
          : await handler.handleUpdate({operation:'edit_element',params:{element_name:target,element_type:type,input:{metadata:authored,...(path==='version'?{version:value}:{})}}});
        refused=(result as {success:boolean}).success===false;
      }
    }catch(error){refused=true;result=error;}
    const saved=await manager.findForUpdate(target);
    if (confusable) {
      expect(admission).toMatchObject({isValid:false,issues:expect.arrayContaining([expect.objectContaining({path})])});
      const preflightPath = (route==='mcp-create' && path.startsWith('gatekeeper.')) || (route==='mcp-edit' && path!=='version');
      expect(refused).toBe(true);
      expect(result).toMatchObject({code:'element_request_invalid',issues:expect.arrayContaining([expect.objectContaining({path:route.startsWith('console') || preflightPath ? `metadata.${path}` : path})])});
      if(type===ElementType.SKILL && route==='mcp-create' && path==='complexity') {
        expect((result as {issues:unknown[]}).issues).toHaveLength(1);
      }
      expect(save).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(ordinary).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect((await manager.findForUpdate(name))!.content).toBe(before);
      if (created) expect(saved).toBeUndefined();
    } else {
      expect(admission.isValid).toBe(true);
      expect(refused).toBe(false);
      expect(saved).toBeDefined();
      expect(JSON.stringify(result)).not.toContain('❌');
    }
  });
  it.each(['json','base64','bundle'].flatMap(route=>['author','custom-value','custom-key'].flatMap(field=>[0xfeff,0x2028,0x85].map(cp=>({route,field,cp})))))(
    'refuses import $route $field U+$cp',async({route,field,cp})=>{
      const manager=lookup.managerFor(ElementType.PERSONA) as PersonaManager;const value=`safe${String.fromCodePoint(cp)}text`;
      const metadata={name:'Imported control',description:'Safe fixture',...(field==='author'?{author:value}:field==='custom-value'?{custom_note:value}:{[value]:'Safe note'})};
      const exported={metadata,content:'Safe reference material',filename:'imported-control.md',exportedAt:new Date().toISOString()};
      const input=route==='json'?JSON.stringify(exported):route==='base64'?Buffer.from(JSON.stringify(exported)).toString('base64'):JSON.stringify({version:'1.0',personaCount:1,personas:[exported]});
      const write=jest.spyOn(manager,'writeDefinitionContent');let result:unknown;let refused=false;
      try {result=await manager.importPersona(input);} catch(error){result=error;refused=true;}
      expect(refused).toBe(true);
      expect(result).toMatchObject({code:'element_request_invalid',issues:expect.arrayContaining([expect.objectContaining({path:field==='author'?'author':field==='custom-value'?'custom_note':value})])});
      expect(write).not.toHaveBeenCalled();
      expect(await manager.findForUpdate('Imported control')).toBeUndefined();
    });
});
