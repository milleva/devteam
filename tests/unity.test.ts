import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RunContext } from '@openai/agents';
import { UnityConnection, unityToolAllowed, type UnityClient } from '../tools/unity.js';
import { ProjectFilesystem } from '../tools/filesystem.js';
import { Logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
const logger = new Logger(() => {});
const text = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }];

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'devteam-unity-'));
  await mkdir(path.join(root, 'Assets'));
  const filesystem = await ProjectFilesystem.create(root, { approve: async () => true });
  const calls: string[] = [];
  let projectRoot = root;
  let connectFails = false;
  let discoveryFails = false;
  let testStatus = 'running';
  const client: UnityClient = {
    connect: async () => { calls.push('connect'); if (connectFails) throw new Error('offline'); },
    close: async () => { calls.push('close'); },
    listTools: async () => {
      calls.push('listTools');
      if (discoveryFails) throw new Error('discovery failed');
      return ['manage_scene', 'read_console', 'find_gameobjects', 'run_tests', 'get_test_job', 'manage_gameobject', 'execute_code', 'batch_execute'].map(name => ({ name, inputSchema: { type: 'object' as const, properties: { action: { type: 'string' }, path: { type: 'string' }, name: { type: 'string' }, mode: { type: 'string' }, job_id: { type: 'string' } }, required: [], additionalProperties: false } }));
    },
    readResource: async () => ({ contents: text({ success: true, data: { projectRoot } }).map(v => ({ ...v, uri: 'mcpforunity://project/info' })) }),
    callToolResult: async (name, args) => {
      calls.push(name);
      if (name === 'run_tests') return { content: text({ success: true, data: { job_id: 'our-job' } }) };
      if (name === 'get_test_job') return { content: text({ success: true, data: { status: testStatus, job_id: args?.job_id } }) };
      return { content: text({ success: true, data: {} }) };
    },
  };
  return {
    root, filesystem, calls, client,
    options: { url: 'http://localhost:8080/mcp', filesystem, planningOnly: false, approve: async () => true, mutex: new Mutex(), logger, clientFactory: () => client },
    setProject: (value: string) => { projectRoot = value; },
    failConnect: () => { connectFails = true; },
    failDiscovery: () => { discoveryFails = true; },
    setTestStatus: (value: string) => { testStatus = value; },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
test('no Unity config and planning mode never create or connect a client', async () => {
  let factories = 0;
  const options = { planningOnly: false, approve: async () => false, mutex: new Mutex(), logger, clientFactory: () => { factories++; throw new Error('Must not connect'); } };
  assert.equal(await UnityConnection.connect(options), undefined);
  assert.equal(await UnityConnection.connect({ ...options, planningOnly: true, url: 'http://localhost' }), undefined);
  assert.equal(factories, 0);
});
test('unavailable servers and discovery failures close partial connections', async t => {
  for (const failure of ['connect', 'discovery'] as const) {
    const f = await setup(); t.after(f.cleanup);
    if (failure === 'connect') f.failConnect(); else f.failDiscovery();
    assert.equal(await UnityConnection.connect(f.options), undefined);
    assert.equal(f.calls.at(-1), 'close');
  }
});
test('project identity mismatch disables MCP and closes the client', async t => {
  const f = await setup(); t.after(f.cleanup);
  f.setProject(tmpdir());
  assert.equal(await UnityConnection.connect(f.options), undefined);
  assert.equal(f.calls.at(-1), 'close');
});
test('dynamic tool discovery filters unsafe tools and reviewer mutations', async t => {
  const f = await setup(); t.after(f.cleanup);
  const unity = await UnityConnection.connect(f.options); assert.ok(unity);
  t.after(() => unity.close());
  const reviewerNames = unity.toolsFor('reviewer').map(tool => tool.name);
  assert.ok(reviewerNames.includes('unity_run_tests'));
  assert.ok(!reviewerNames.includes('unity_manage_gameobject'));
  assert.ok(!reviewerNames.includes('unity_execute_code'));
  assert.ok(!reviewerNames.includes('unity_batch_execute'));
  assert.ok(unity.toolsFor('programmer').some(tool => tool.name === 'unity_manage_gameobject'));
  const denied = await unity.call('manage_scene', { action: 'save', path: 'Assets/Scene.unity' }, 'reviewer');
  assert.equal(JSON.parse(denied).ok, false);
  assert.ok(!f.calls.includes('manage_scene'));
  // Exercise the SDK-converted tool through its real invocation API, without a model.
  const scene = unity.toolsFor('reviewer').find(tool => tool.name === 'unity_manage_scene');
  assert.ok(scene && scene.type === 'function');
  await scene.invoke(new RunContext(undefined), JSON.stringify({ action: 'get_active' }));
  assert.ok(f.calls.includes('manage_scene'));
});
test('mutation approval, asset path policy and identity are enforced before dispatch', async t => {
  const f = await setup(); t.after(f.cleanup);
  const unity = await UnityConnection.connect({ ...f.options, approve: async () => false }); assert.ok(unity);
  t.after(() => unity.close());
  for (const args of [{ action: 'save', path: '../outside.unity' }, { action: 'save', path: 'Assets/Scene.unity' }, { action: 'create', path: 'Assets/Scenes', name: '../Escape' }]) {
    assert.equal(JSON.parse(await unity.call('manage_scene', args, 'programmer')).ok, false);
  }
  assert.ok(!f.calls.includes('manage_scene'));
  f.setProject(tmpdir());
  assert.equal(JSON.parse(await unity.call('manage_scene', { action: 'get_active' }, 'programmer')).ok, false);
});
test('pending async tests block Unity and filesystem mutations until the same job ends', async t => {
  const f = await setup(); t.after(f.cleanup);
  const unity = await UnityConnection.connect(f.options); assert.ok(unity); t.after(() => unity.close());
  await unity.call('run_tests', { mode: 'EditMode' }, 'reviewer');
  assert.equal((await f.filesystem.writeFile('Assets/Player.cs', 'class Player {}')).ok, false);
  assert.equal(JSON.parse(await unity.call('manage_gameobject', { action: 'create', name: 'Player' }, 'programmer')).ok, false);
  f.setTestStatus('succeeded');
  await unity.call('get_test_job', { job_id: 'other-job' }, 'reviewer');
  assert.equal((await f.filesystem.writeFile('Assets/Player.cs', 'class Player {}')).ok, false);
  await unity.call('get_test_job', { job_id: 'our-job' }, 'reviewer');
  assert.equal((await f.filesystem.writeFile('Assets/Player.cs', 'class Player {}')).ok, true);
});
test('cleanup is idempotent and occurs when stage code throws', async t => {
  const f = await setup(); t.after(f.cleanup);
  const unity = await UnityConnection.connect(f.options); assert.ok(unity);
  await assert.rejects((async () => { try { throw new Error('agent failed'); } finally { await unity.close(); } })());
  await unity.close();
  assert.equal(f.calls.filter(call => call === 'close').length, 1);
});
test('unknown and cross-instance tools fail closed regardless of annotations', () => {
  assert.equal(unityToolAllowed('execute_code', {}, 'programmer'), false);
  assert.equal(unityToolAllowed('read_console', { action: 'clear' }, 'reviewer'), false);
  assert.equal(unityToolAllowed('read_console', { action: 'get', unity_instance: 'other' }, 'programmer'), false);
  assert.equal(unityToolAllowed('manage_scene', { action: 'validate', auto_repair: true }, 'reviewer'), false);
});

test('approved creation is verified by instance and components; later QA reads fresh state', async t => {
  const f = await setup(); t.after(f.cleanup);
  const original = f.client.readResource;
  let created = false;
  let types = ['Transform'];
  f.client.readResource = async uri => uri.endsWith('/-12') ? { contents: [{ uri, type: 'text', text: JSON.stringify({ success: true, data: { instanceID: -12, name: 'DevteamTest', componentTypes: types, tag: 'Player' } }) }] } : original(uri);
  f.client.callToolResult = async name => {
    if (name === 'manage_gameobject') { created = true; return { content: [], structuredContent: { success: true, data: { instanceID: -12 } } }; }
    if (name === 'manage_scene') return { content: text({ success: true, data: { path: 'Assets/Test.unity', isDirty: true } }) };
    return { content: text({ success: true, data: { instances: created ? [-12] : [] } }) };
  };
  const events: import('../tools/filesystem.js').ToolEvidence[] = [];
  const unity = await UnityConnection.connect({ ...f.options, onEvidence: e => events.push(e) }); assert.ok(unity); t.after(() => unity.close());
  await unity.call('manage_gameobject', { action: 'invalid' }, 'programmer');
  const response = JSON.parse(await unity.call('manage_gameobject', { action: 'create', name: 'DevteamTest' }, 'programmer'));
  assert.equal(response.snapshot.observed.transformOnly, true);
  assert.equal(events.at(-1)?.mutation, true);
  assert.equal(events.at(-1)?.approved, true);
  types = ['Transform', 'BoxCollider'];
  const current = await unity.currentState();
  assert.equal(current.objects[0]?.observed?.transformOnly, false);
  assert.equal(current.scene.isDirty, true);
});

test('a same-name object present before dispatch cannot confirm a failed creation', async t => {
  const f = await setup(); t.after(f.cleanup);
  f.client.callToolResult = async name => name === 'find_gameobjects'
    ? { content: text({ success: true, data: { instances: [42] } }) }
    : { content: [], structuredContent: { success: false, error: 'failed' } };
  const unity = await UnityConnection.connect(f.options); assert.ok(unity); t.after(() => unity.close());
  const r = JSON.parse(await unity.call('manage_gameobject', { action: 'create', name: 'DevteamTest' }, 'programmer'));
  assert.equal(r.snapshot.verified, false);
  assert.equal(r.acknowledged, false);
});

test('live primitive components and property mismatch remain visible despite success acknowledgement', async t => {
  const f = await setup(); t.after(f.cleanup);
  const old = f.client.readResource;
  f.client.readResource = async uri => uri.endsWith('/-179438') ? { contents: [{ uri, text: JSON.stringify({ success: true, error: null, data: {
    instanceID: -179438, name: 'DevteamTest', tag: 'Untagged', componentTypes: ['Transform','MeshFilter','BoxCollider','MeshRenderer'],
  } }) }] } : old(uri);
  const definitions = await f.client.listTools();
  f.client.listTools = async () => definitions.map(d => ({ ...d, inputSchema: { ...d.inputSchema, properties: { ...d.inputSchema.properties, tag: { type: 'string' } } } }));
  let created = false;
  f.client.callToolResult = async name => {
    if (name === 'manage_gameobject') { created = true; return { content: text({ success: true, error: null, data: { instanceID: -179438 } }) }; }
    return { content: text({ success: true, data: { instanceIDs: created ? [-179438] : [] } }) };
  };
  const unity = await UnityConnection.connect(f.options); assert.ok(unity); t.after(() => unity.close());
  const { snapshot } = JSON.parse(await unity.call('manage_gameobject', { action: 'create', name: 'DevteamTest', tag: 'Player' }, 'programmer'));
  assert.equal(snapshot.observed.transformOnly, false);
  assert.deepEqual(snapshot.observed.mismatches, ['tag']);
  assert.equal(snapshot.verified, false);
});

test('semantic prefab instantiation resolves actual path, checks scene, requests approval and verifies a new ID', async t => {
  const f = await setup(); t.after(f.cleanup);
  const oldList = f.client.listTools;
  f.client.listTools = async () => {
    const list = await oldList();
    const props = (keys:string[]) => Object.fromEntries(keys.map(k => [k,{type:'string'}]));
    Object.assign(list.find(d=>d.name==='find_gameobjects')!.inputSchema.properties,props(['search_term','search_method']));
    list.find(d=>d.name==='manage_gameobject')!.inputSchema.properties.prefab_path = {type:'string'};
    return [...list,
      {name:'manage_asset',inputSchema:{type:'object',properties:props(['action','path','filter_type','search_pattern','page_size','page_number','generate_preview']),required:[],additionalProperties:false}},
      {name:'manage_components',inputSchema:{type:'object',properties:props(['action','component_type','target','search_method','properties']),required:[],additionalProperties:false}},
    ];
  };
  const oldResource = f.client.readResource;
  f.client.readResource = async uri => uri.endsWith('/42') ? {contents:[{uri,text:JSON.stringify({success:true,data:{instanceID:42,name:'Common',componentTypes:['Transform']}})}]} : oldResource(uri);
  const assetPath = 'Assets/MyAssets/GameObjects/Common.prefab';
  let created = false;
  let approved = false;
  let ambiguous = true;
  let prompts = 0;
  let creates = 0;
  f.client.callToolResult = async (name,args) => {
    let data:unknown;
    if(name==='manage_asset') data={totalAssets:ambiguous?2:1,assets:(ambiguous?[assetPath,'Assets/Other/Common.prefab']:[assetPath]).map(path=>({path}))};
    if(name==='manage_scene') data={path:'Assets/Test.unity',handle:123,isDirty:created};
    if(name==='find_gameobjects') data={instanceIDs:created?[11,42]:[11]};
    if(name==='manage_gameobject'){
      assert.ok(approved); creates++;
      assert.deepEqual(args,{action:'create',name:'Common',prefab_path:assetPath});
      created=true; data={instanceID:42,scenePath:'Assets/Test.unity'};
    }
    return {content:text({success:true,data})};
  };
  const unity=await UnityConnection.connect({...f.options,approve:async request=>{prompts++;assert.match(request.details,/Test.unity/);return approved;}});assert.ok(unity);t.after(()=>unity.close());
  assert.ok(unity.toolsFor('programmer').some(t=>t.name==='assign_sprite'));
  const op=unity.toolsFor('programmer').find(t=>t.name==='instantiate_prefab');assert.ok(op?.type==='function');
  assert.ok(!unity.toolsFor('reviewer').some(t=>t.name==='instantiate_prefab'));
  const invoke=()=>op.invoke(new RunContext(undefined),JSON.stringify({prefab:'Common'}));
  await invoke();assert.equal(prompts,0);
  ambiguous=false;await invoke();assert.equal(prompts,1);assert.equal(creates,0);
  approved=true;await invoke();assert.equal(creates,1);
  const instance=(await unity.currentState()).objects[0];
  assert.equal(instance?.observed?.state.instanceID,42);assert.equal(instance?.verified,true);assert.equal(instance?.prefabPath,assetPath);
});

test('typed sprite tools preflight, approve once, preserve structured IDs and verify per target',async t=>{
  const f = await setup(); t.after(f.cleanup);
  const guid = 'a'.repeat(32), file = 'Assets/platform.png', fileID = '8595190066419687548';
  const {writeFile} = await import('node:fs/promises');
  await writeFile(path.join(f.root,file+'.meta'),`guid: ${guid}
TextureImporter:
  textureType: 8
  spriteMode: 2
  spriteSheet:
    sprites:
    - serializedVersion: 2
      name: Floor
      internalID: ${fileID}
    - serializedVersion: 2
      name: Wall
      internalID: 456
`);
  const keys=(...names:string[])=>Object.fromEntries(names.map(n=>[n,{}]));
  f.client.listTools=async()=>[
    {name:'manage_asset',inputSchema:{type:'object',required:[],additionalProperties:false,properties:keys('action','path','filter_type','page_number','page_size','search_pattern','generate_preview')}},
    {name:'manage_components',inputSchema:{type:'object',required:[],additionalProperties:false,properties:keys('action','component_type','target','search_method','properties')}},
  ];
  const refs = new Map<number,unknown>([[1,null],[2,null],[3,null]]);
  const project = f.client.readResource.bind(f.client);
  f.client.readResource=async uri=>{
    if (uri.includes('project/info')) return project(uri);
    const id=Number(uri.split('/')[4]);
    return {contents:text({success:refs.has(id),data:{gameObjectID:id,gameObjectName:'Floor'+id,component:{
      typeName:'UnityEngine.SpriteRenderer', instanceID:id+100,properties:{sprite:refs.get(id)},
    }}}).map(v=>({...v,uri}))};
  };
  const writes:number[]=[];
  f.client.callToolResult=async(name,args)=>{
    const info={path:file,guid,assetType:'UnityEngine.Texture2D'};
    if(name==='manage_asset') return {content:text({success:true,data:args?.action==='search'?{assets:[info],totalAssets:1}:info})};
    const id=Number(args?.target);
    writes.push(id);
    assert.deepEqual(args?.properties,{m_Sprite:{guid,fileID}});
    if(id===1) {refs.set(id,{guid,fileID}); throw new Error('receipt lost');}
    if(id===3) refs.set(id,file); // Same texture, exact slice unknown.
    return {content:text({success:id===3})};
  };
  let allow=false;
  const prompts:string[]=[];
  const evidence:import('../tools/filesystem.js').ToolEvidence[]=[];
  const unity=await UnityConnection.connect({...f.options,onEvidence:e=>evidence.push(e),approve:async req=>{prompts.push(req.details);return allow;}});
  assert.ok(unity);t.after(()=>unity.close());
  const tools=unity.toolsFor('programmer');
  async function invoke(name:string,args:unknown) {
    const tool=tools.find(t=>t.name===name);
    assert.ok(tool?.type==='function');
    const result=await tool.invoke(new RunContext(),JSON.stringify(args));
    return typeof result==='string'?JSON.parse(result):result;
  }
  const reference={path:null,guid,spriteName:'Floor',fileID:null};
  await invoke('find_sprites',{query:'platform',page:1});
  assert.equal((await invoke('resolve_asset_reference',{reference})).fileID,fileID);
  assert.equal((await invoke('list_sub_assets',{path:file,page:1})).sprites.length,2);
  assert.match((await invoke('assign_sprite',{targets:[1],reference:{...reference,path:'Assets/Floor.prefab'}})).error,/requires a Sprite/);
  assert.match((await invoke('assign_sprite',{targets:[1,404],reference})).error,/404/);
  assert.equal(prompts.length,0);
  assert.match((await invoke('set_component_property',{target:1,property:'SpriteRenderer.sprite',reference})).error,/denied/);
  assert.deepEqual(writes,[]);
  allow=true;
  const results=await invoke('assign_sprite',{targets:[1,2,3],reference});
  assert.equal(prompts.length,2);
  assert.match(prompts[1]!,/Floor3/);
  assert.deepEqual(writes,[1,2,3]);
  assert.deepEqual(results.map((r:{verified:boolean})=>r.verified),[true,false,false]);
  assert.deepEqual(results.map((r:{changed:boolean})=>r.changed),[true,false,true]);
  assert.equal(results[0].acknowledged,false);
  const {executeDirect}=await import('../workflows/direct.js');
  const stop=async()=>{throw new Error('budget');};
  const result=await executeDirect('Assign all',{programmer:stop,reviewer:stop,architect:stop},evidence,()=>unity.currentState());
  assert.equal(result.status,'partial_implementation');
  assert.equal(result.confirmedChanges.length,2);
  assert.ok(!unity.toolsFor('inspection').some(t=>t.name==='assign_sprite'));
  assert.equal(unityToolAllowed('manage_gameobject',{action:'modify',component_properties:JSON.stringify({SpriteRenderer:{sprite:'Assets/Floor.prefab'}})},'programmer'),false);
});

test('SDK wire catalogs include all capability-gated sprite tools and pass Responses schema checks',async t=>{
  const {createFilesystemTools}=await import('../tools/filesystem.js');
  const {teamToolsets}=await import('../agents/toolsets.js');
  const {inspectCatalogs,schemaIssues}=await import('../tools/schemaAudit.js');
  const f=await setup();t.after(f.cleanup);
  const base=await f.client.listTools();
  const keys=['action','path','name','target','prefab_path','filter_type','page_size','page_number','generate_preview','search_pattern','search_term','search_method','component_type','properties'];
  f.client.listTools=async()=>[...new Set([...base.map(t=>t.name),'manage_asset','manage_prefabs','manage_components'])].map(name=>({
    name,inputSchema:{type:'object',properties:Object.fromEntries(keys.map(k=>[k,{type:'string'}])),required:[],additionalProperties:false},
  }));
  const unity=await UnityConnection.connect(f.options);assert.ok(unity);t.after(()=>unity.close());
  for(const inspection of [false,true]) {
    const {catalogs,issues}=await inspectCatalogs(teamToolsets(createFilesystemTools(f.filesystem,!inspection),unity,inspection));
    assert.deepEqual(issues,[]);
    const required=['find_assets','find_sprites','resolve_asset_reference','list_sub_assets','assign_sprite','set_component_property','copy_component_reference','create_empty_gameobject','unity_manage_gameobject','inspect_component','inspect_components','set_box_collider_2d','fit_box_colliders_to_sprites'];
    for(const name of required) assert.ok(catalogs.programmer.some(t=>t.name===name),name);
    assert.ok(!catalogs.reviewer.some(t=>t.name==='assign_sprite'));
    assert.ok(catalogs.architect.some(t=>t.name==='inspect_component'));
    assert.ok(catalogs.reviewer.some(t=>t.name==='inspect_component'));
    assert.ok(!catalogs.reviewer.some(t=>t.name==='set_box_collider_2d' || t.name==='fit_box_colliders_to_sprites'));
    const first=catalogs.programmer[0]!;
    assert.match(schemaIssues([first,first]).join(' '),/duplicate/);
    const bad={...first,strict:true,parameters:{type:'object',properties:{p:{type:'string',format:'starts_with'}},required:[],additionalProperties:true}};
    const findings=schemaIssues([bad]).join(' ');
    for(const issue of ['format starts_with','must be required','must be closed']) assert.ok(findings.includes(issue));
    const extreme={...first,strict:true,parameters:{type:'object',properties:{x:{type:'number',maximum:3.402823466e38}},required:['x'],additionalProperties:false}};
    assert.match(schemaIssues([extreme]).join(' '),/extreme numeric bound/);
  }
});

test('single sprite resolution and component copy verify the actual path and skip matching targets',async()=>{
  const {SpriteAssets}=await import('../tools/spriteAssets.js');
  const {assignBatch,matches}=await import('../tools/spriteBatch.js');
  const file='Assets/single.png',guid='c'.repeat(32);
  const assets=new SpriteAssets(async()=>({path:file,guid,assetType:'UnityEngine.Texture2D'}),
    async()=>`guid: ${guid}\nTextureImporter:\n  spriteMode: 1\n  textureType: 8\n`);
  const asset=await assets.resolve({path:file,guid:null,fileID:null,spriteName:null});
  const read=(target:number)=>Promise.resolve({target,name:'Platform',componentID:target+100,sprite:state.get(target)??null});
  const state=new Map<number,string>([[1,file],[3,file]]);
  let prompts=0;
  const rows=await assignBatch([2,3],async()=>{
    assert.ok(matches((await read(1)).sprite,asset));return asset;
  },{check:async()=>{},read,write:async(id,expected)=>{assert.equal(id,2);state.set(id,expected.path);return true;},
    approve:async()=>{prompts++;return true;},remember:()=>{},evidence:()=>{}});
  assert.equal(prompts,1);
  assert.deepEqual(rows.map(r=>[r.changed,r.verified]),[[true,true],[false,true]]);
});
