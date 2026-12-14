import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RunContext } from '@openai/agents';
import { componentSnapshot, updateBoxColliders, type BoxGeometry, type ComponentIO } from '../tools/componentTools.js';
import { UnityConnection, unityToolAllowed, type UnityClient } from '../tools/unity.js';
import { ProjectFilesystem, type ToolEvidence } from '../tools/filesystem.js';
import { Logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import type { ApprovalRequest } from '../utils/approval.js';
import { executeDirect } from '../workflows/direct.js';
import { developFeature, type DevelopmentTeam } from '../workflows/developFeature.js';

const text = (value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }];
const report = { summary: 'Colliders verified', completedChanges: [], proposedChanges: [], modifiedFiles: [], tests: [], limitations: [] };
const team: DevelopmentTeam = {
  programmer: async () => report,
  architect: async () => ({ summary: 'Fit colliders', requirements: ['Fit five platforms'], implementationPlan: ['Use live bounds'], acceptanceCriteria: ['Colliders match'], constraints: [] }),
  reviewer: async () => ({ summary: 'Verified', approved: true, issues: [], acceptanceResults: [{ criterion: 'Colliders match', status: 'met', evidence: 'Live components' }], tests: [] }),
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'devteam-components-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'Assets'));
  const filesystem = await ProjectFilesystem.create(root);
  const logger = new Logger(() => {});
  const props = (...keys: string[]) => Object.fromEntries(keys.map(key => [key, {}]));
  const definitions = [
    { name: 'manage_scene', inputSchema: { type: 'object' as const, properties: props('action', 'path'), required: [], additionalProperties: false } },
    { name: 'manage_components', inputSchema: { type: 'object' as const, properties: props('action', 'target', 'search_method', 'component_type', 'properties'), required: [], additionalProperties: false } },
    { name: 'find_gameobjects', inputSchema: { type: 'object' as const, properties: props('search_term', 'search_method'), required: [], additionalProperties: false } },
    { name: 'run_tests', inputSchema: { type: 'object' as const, properties: props('mode'), required: [], additionalProperties: false } },
    { name: 'get_test_job', inputSchema: { type: 'object' as const, properties: props('job_id'), required: [], additionalProperties: false } },
  ];
  const state = new Map(Array.from({ length: 5 }, (_, i) => [i + 1, {
    name: 'Platform_' + (i + 1), componentID: 100 + i,
    collider: { size: { x: 0.0001, y: 0.0001 }, offset: { x: 0.1, y: -0.2 }, autoTiling: false, isTrigger: false },
    transform: { localScale: { x: -2, y: 3, z: 1 }, localPosition: { x: 3 * i, y: i, z: 0 }, localEulerAngles: { x: 0, y: 0, z: 45 }, parentInstanceID: 0 },
    renderer: { sprite: 'Assets/platform.png', drawMode: i % 3, size: { x: 11.19, y: 8.47 }, flipX: false, flipY: false,
      localBounds: { center: { x: 0.25, y: -0.3, z: 0 }, size: { x: 1.5, y: 0.65, z: 0.2 } },
      bounds: { center: { x: 100, y: 100, z: 0 }, size: { x: 5, y: 5, z: 0.2 } },
    },
  }]));
  const evidence: ToolEvidence[] = [], approvals: ApprovalRequest[] = [], writes: number[] = [];
  let projectRoot = root, scenePath = 'Assets/Test.unity', testStatus = 'running';
  let approve: (request: ApprovalRequest) => Promise<boolean> = async () => true;
  let write: (target: number, geometry: BoxGeometry) => Promise<boolean> = async (target, geometry) => {
    Object.assign(state.get(target)!.collider, structuredClone(geometry)); return true;
  };
  let readFails = false;
  const controller = new AbortController();
  const client: UnityClient = {
    connect: async () => {}, close: async () => {}, listTools: async () => definitions,
    readResource: async uri => {
      if (uri.endsWith('/project/info')) return { contents: text({ success: true, data: { projectRoot } }).map(v => ({ ...v, uri })) };
      if (readFails) throw new Error('resource unavailable');
      const match = /gameobject\/(-?\d+)\/component\/(\w+)$/.exec(uri);
      const target = Number(match?.[1]), type = match?.[2];
      const row = state.get(target);
      const properties = type === 'BoxCollider2D' ? row?.collider : type === 'SpriteRenderer' ? row?.renderer : row?.transform;
      const component = { instanceID: type === 'BoxCollider2D' ? row?.componentID : target + (type === 'Transform' ? 1000 : 2000), typeName: 'UnityEngine.' + type,
        ...(type === 'Transform' ? properties : { properties }),
      };
      return { contents: text({ success: !!row, data: { gameObjectID: target, gameObjectName: row?.name, component } }).map(v => ({ ...v, uri })) };
    },
    callToolResult: async (name, args) => {
      if (name === 'manage_scene') {
        assert.equal(args?.action, 'get_active', 'Collider tools never save scenes');
        return { content: text({ success: true, data: { path: scenePath, name: 'Test', handle: 10, isDirty: writes.length > 0 } }) };
      }
      if (name === 'run_tests') return { content: text({ success: true, data: { job_id: 'job' } }) };
      if (name === 'get_test_job') return { content: text({ success: true, data: { job_id: 'job', status: testStatus } }) };
      if (name === 'find_gameobjects') return { content: text({ success: true, data: { instanceIDs: [...state.keys()] } }) };
      assert.equal(name, 'manage_components');
      assert.equal(args?.action, 'set_property');
      assert.equal(args?.component_type, 'BoxCollider2D');
      assert.equal(args?.search_method, 'by_id');
      assert.ok(approvals.length > 0, 'No dispatch before approval');
      const target = Number(args?.target);
      writes.push(target);
      return { content: text({ success: await write(target, args?.properties as BoxGeometry), data: { instanceID: target } }) };
    },
  };
  const unity = await UnityConnection.connect({ url: 'http://localhost/mcp', filesystem, planningOnly: false, mutex: new Mutex(), logger,
    onEvidence: event => evidence.push(event), clientFactory: () => client, signal: controller.signal,
    approve: async request => { approvals.push(request); return approve(request); },
  });
  assert.ok(unity);
  t.after(() => unity.close());
  async function invoke(name: string, args: unknown, role: 'programmer' | 'reviewer' | 'inspection' = 'programmer') {
    const tool = unity!.toolsFor(role).find(tool => tool.name === name);
    assert.ok(tool?.type === 'function', name + ' missing');
    const result = await tool.invoke(new RunContext(), JSON.stringify(args));
    return typeof result === 'string' ? JSON.parse(result) : result;
  }
  return { unity, state, evidence, approvals, writes, invoke, logger, definitions,
    approve: (fn: typeof approve) => { approve = fn; }, write: (fn: typeof write) => { write = fn; },
    setScene: (value: string) => { scenePath = value; }, setProject: (value: string) => { projectRoot = value; },
    failReads: () => { readFails = true; }, finishTests: () => { testStatus = 'succeeded'; },
    cancel: () => controller.abort(),
  };
}

test('all roles inspect live component properties and only programmer gets collider mutations', async t => {
  const f = await fixture(t);
  for (const role of ['programmer', 'reviewer', 'inspection'] as const) {
    const snapshot = await f.invoke('inspect_component', { target: 1, component: 'BoxCollider2D' }, role);
    assert.deepEqual(snapshot.properties.size, { x: 0.0001, y: 0.0001 });
    assert.equal(snapshot.componentID, 100);
    assert.equal(f.unity.toolsFor(role).some(t => t.name === 'fit_box_colliders_to_sprites'), role === 'programmer');
  }
  const { teamToolsets } = await import('../agents/toolsets.js');
  const tools = teamToolsets({ read: [], write: [] }, f.unity);
  for (const name of ['inspect_component', 'inspect_components', 'unity_find_gameobjects']) assert.ok(tools.architectTools.some(t => t.name === name));
  assert.equal(f.approvals.length, 0);
  assert.equal(f.evidence.filter(event => event.tool === 'inspect_component' && event.snapshot && !event.mutation).length, 3);
});

test('batch inspection returns all five platforms in one SDK call and marks missing components', async t => {
  const f = await fixture(t);
  const result = await f.invoke('inspect_components', { targets: [1, 2, 3, 4, 5], components: ['BoxCollider2D', 'SpriteRenderer'] }, 'inspection');
  assert.equal(result.results.length, 10);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.unprocessed, []);
  assert.equal(result.results[9].name, 'Platform_5');
  assert.equal(result.results[9].properties.localBounds.size.x, 1.5);
  assert.equal(f.writes.length, 0); assert.equal(f.approvals.length, 0);
  const partial = await f.invoke('inspect_components', { targets: [1, 404], components: ['BoxCollider2D'] }, 'reviewer');
  assert.equal(partial.results.length, 2);
  assert.match(partial.results[1].error, /unavailable/);
  assert.match((await f.invoke('inspect_components', { targets: [1, 1], components: ['BoxCollider2D'] })).error, /distinct/);
});

test('batch component output limits report exact unprocessed requests', async t => {
  const f = await fixture(t);
  for (const row of f.state.values()) row.renderer.sprite = 'Assets/' + 'a'.repeat(8000) + '.png';
  const result = await f.invoke('inspect_components', { targets: [1, 2, 3, 4, 5], components: ['SpriteRenderer'] }, 'reviewer');
  assert.equal(result.truncated, true);
  assert.ok(result.results.length > 0);
  assert.equal(result.results.length + result.unprocessed.length, 5);
  assert.ok(Buffer.byteLength(JSON.stringify(result.results)) < 24000);
});

test('five platforms fit local sprite bounds, ignoring misleading m_Size, scale and world bounds; repeat is a no-op', async t => {
  const f = await fixture(t);
  const transforms = [...f.state.values()].map(row => structuredClone(row.transform));
  const renderers = [...f.state.values()].map(row => structuredClone(row.renderer));
  const result = await f.invoke('fit_box_colliders_to_sprites', { targets: [1, 2, 3, 4, 5] });
  assert.equal(f.approvals.length, 1);
  assert.match(f.approvals[0]!.details, /Platform_5/);
  assert.match(f.approvals[0]!.details, /before/);
  assert.deepEqual(f.writes, [1, 2, 3, 4, 5]);
  assert.deepEqual(result.unprocessed, []);
  for (const row of result.results) {
    assert.equal(row.verified, true); assert.equal(row.changed, true);
    assert.deepEqual(row.properties, { size: { x: 1.5, y: 0.65 }, offset: { x: 0.25, y: -0.3 } });
  }
  assert.deepEqual([...f.state.values()].map(row => row.transform), transforms);
  assert.deepEqual([...f.state.values()].map(row => row.renderer), renderers);
  const current = await f.unity.currentState();
  assert.equal(current.objects.filter(row => row.verified).length, 5);
  assert.equal(current.scene.isDirty, true);
  assert.deepEqual((await f.invoke('inspect_component', { target: 5, component: 'BoxCollider2D' }, 'reviewer')).properties.size, { x: 1.5, y: 0.65 });
  assert.equal((await executeDirect('Fit platforms', team, f.evidence, () => f.unity.currentState())).status, 'verified_changes');

  const repeat = await f.invoke('fit_box_colliders_to_sprites', { targets: [1, 2, 3, 4, 5] });
  assert.ok(repeat.results.every((row: { verified: boolean; changed: boolean }) => row.verified && !row.changed));
  assert.equal(f.approvals.length, 1); assert.equal(f.writes.length, 5);
  assert.equal((await executeDirect('Fit platforms', team, [], () => f.unity.currentState())).status, 'already_satisfied');
  const workflow = await developFeature('Fit platforms', team, { maxFixRounds: 0, planningOnly: false, approvePlan: async () => true,
    logger: f.logger, progress: () => ({ mutations: 0, blockers: [] }), inspectEditor: () => f.unity.currentState() });
  assert.equal(workflow.status, 'qa_approved', 'Verified no-ops should reach QA');
});

test('explicit geometry preserves null offset and verifies Unity float precision', async t => {
  const f = await fixture(t);
  f.state.get(1)!.collider.size = { x: 0, y: 0 };
  f.write(async (target, geometry) => {
    Object.assign(f.state.get(target)!.collider, { size: { x: Math.fround(geometry.size.x), y: Math.fround(geometry.size.y) }, offset: geometry.offset });
    return true;
  });
  const result = await f.invoke('set_box_collider_2d', { edits: [
    { target: 1, size: { x: 2.3, y: 0.7 }, offset: null },
    { target: 2, size: { x: 3, y: 1 }, offset: { x: -1, y: 0.2 } },
  ] });
  assert.ok(result.results.every((row: { verified: boolean }) => row.verified));
  assert.deepEqual(f.state.get(1)!.collider.offset, { x: 0.1, y: -0.2 });
  assert.deepEqual(f.state.get(2)!.collider.offset, { x: -1, y: 0.2 });
});

test('missing targets, missing local bounds, duplicate IDs and driven colliders fail before approval', async t => {
  const f = await fixture(t);
  for (const targets of [[1, 404], [1, 1]]) assert.ok((await f.invoke('fit_box_colliders_to_sprites', { targets })).error);
  delete (f.state.get(2)!.renderer as { localBounds?: unknown }).localBounds;
  assert.match((await f.invoke('fit_box_colliders_to_sprites', { targets: [1, 2] })).error, /localBounds/);
  f.state.get(1)!.collider.autoTiling = true;
  assert.match((await f.invoke('fit_box_colliders_to_sprites', { targets: [1] })).error, /autoTiling/);
  assert.equal(f.approvals.length, 0); assert.equal(f.writes.length, 0);
});

test('approval denial is recorded without dispatch', async t => {
  const f = await fixture(t);
  f.approve(async () => false);
  assert.match((await f.invoke('fit_box_colliders_to_sprites', { targets: [1, 2] })).error, /approval denied/);
  assert.equal(f.approvals.length, 1); assert.deepEqual(f.writes, []);
  assert.equal(f.evidence.at(-1)?.outcome, 'failed');
});

test('plain numeric wire schema still enforces size and float-range validation before approval', async t => {
  const f = await fixture(t);
  for (const x of [0, -1, 1e100]) {
    const result = await f.invoke('set_box_collider_2d', { edits: [{ target: 1, size: { x, y: 1 }, offset: null }] });
    assert.match(result.error, /finite positive/);
  }
  assert.equal(f.approvals.length, 0); assert.deepEqual(f.writes, []);
});

test('scene, project, component and sprite changes during approval reject the entire batch', async t => {
  for (const change of ['scene', 'project', 'component', 'sprite', 'bounds', 'transform', 'geometry', 'cancel'] as const) {
    await t.test(change, async t => {
      const f = await fixture(t);
      f.approve(async () => {
        if (change === 'scene') f.setScene('Assets/Other.unity');
        if (change === 'project') f.setProject(tmpdir());
        if (change === 'component') f.state.get(2)!.componentID++;
        if (change === 'sprite') f.state.get(2)!.renderer.sprite = 'Assets/other.png';
        if (change === 'bounds') f.state.get(2)!.renderer.localBounds.size.x = 9;
        if (change === 'transform') f.state.get(2)!.transform.localScale.x = 8;
        if (change === 'geometry') f.state.get(2)!.collider.size.x = 6;
        if (change === 'cancel') f.cancel();
        return true;
      });
      assert.ok((await f.invoke('fit_box_colliders_to_sprites', { targets: [1, 2] })).error);
      assert.deepEqual(f.writes, []);
    });
  }
});

test('lost receipts and acknowledged mismatches are resolved by readback and partial changes stay visible', async t => {
  const f = await fixture(t);
  f.write(async (target, geometry) => {
    if (target === 1) { Object.assign(f.state.get(target)!.collider, geometry); throw new Error('receipt lost'); }
    if (target === 3) f.state.get(target)!.collider.size.x = 2;
    return true; // Target 2 acknowledges without changing anything.
  });
  const { results } = await f.invoke('fit_box_colliders_to_sprites', { targets: [1, 2, 3] });
  assert.deepEqual(results.map((row: { acknowledged: boolean; changed: boolean; verified: boolean }) => [row.acknowledged, row.changed, row.verified]),
    [[false, true, true], [true, false, false], [true, true, false]]);
  const result = await executeDirect('Fit', team, f.evidence, () => f.unity.currentState());
  assert.equal(result.status, 'partial_implementation');
  assert.equal(result.confirmedChanges.length, 2);
  assert.match(result.reason, /1 of 3/);
  const later = await f.unity.currentState();
  f.state.get(1)!.collider.size.x = 9;
  assert.equal(later.objects[0]!.verified, true);
  assert.equal((await f.unity.currentState()).objects[0]!.verified, false);
});

test('unavailable readback stops later dispatches and reports unprocessed targets', async t => {
  const f = await fixture(t);
  f.write(async () => { f.failReads(); return true; });
  const result = await f.invoke('fit_box_colliders_to_sprites', { targets: [1, 2, 3] });
  assert.deepEqual(f.writes, [1]); assert.deepEqual(result.unprocessed, [2, 3]);
  assert.equal(result.results[0].verified, false);
  assert.equal((await f.unity.currentState()).objects.length, 3, 'Unprocessed targets must remain visible for verification');
  assert.equal((await executeDirect('Fit', team, f.evidence, () => f.unity.currentState())).status, 'needs_attention');
});

test('pending Unity tests and closed connections block collider writes', async t => {
  const f = await fixture(t);
  await f.unity.call('run_tests', { mode: 'EditMode' }, 'reviewer');
  assert.match((await f.invoke('fit_box_colliders_to_sprites', { targets: [1] })).error, /test job pending/);
  assert.equal(f.approvals.length, 1, 'Only the test launch was approved');
  f.finishTests();
  await f.unity.call('get_test_job', { job_id: 'job' }, 'reviewer');
  assert.equal((await f.invoke('fit_box_colliders_to_sprites', { targets: [1] })).results[0].verified, true);
  await f.unity.close();
  assert.match((await f.invoke('inspect_component', { target: 1, component: 'BoxCollider2D' })).error, /closed/);
  assert.equal(f.writes.length, 1);
});

test('collider writes are capability gated independently of sprite asset discovery', async t => {
  const f = await fixture(t);
  assert.ok(f.unity.toolsFor('programmer').some(t => t.name === 'fit_box_colliders_to_sprites'));
  assert.ok(!f.unity.toolsFor('programmer').some(t => t.name === 'assign_sprite'));
  // Discovery is retained by reference in this mock, so remove required schema support.
  delete f.definitions.find(t => t.name === 'manage_components')!.inputSchema.properties.properties;
  assert.ok(!f.unity.toolsFor('programmer').some(t => t.name === 'fit_box_colliders_to_sprites'));
});

test('component identity and types are validated; malformed values cannot reach approval', async () => {
  assert.throws(() => componentSnapshot({ success: true, data: { gameObjectID: 2, gameObjectName: 'Wrong', component: { instanceID: 100, typeName: 'UnityEngine.BoxCollider2D', properties: {} } } }, 1, 'BoxCollider2D'));
  assert.throws(() => componentSnapshot({ success: true, data: { gameObjectID: 1, gameObjectName: 'Wrong', component: { instanceID: 100, typeName: 'Custom.BoxCollider2D', properties: {} } } }, 1, 'BoxCollider2D'));
  for (const value of [0, -1, Infinity, NaN, 1e100]) {
    await assert.rejects(updateBoxColliders([{ target: 1, size: { x: value, y: 1 }, offset: null }], false, {} as ComponentIO), /finite positive/);
  }
  const args = { action: 'set_property', target: 1, search_method: 'by_id', component_type: 'BoxCollider2D', properties: { size: { x: 1, y: 1 }, offset: { x: 0, y: 0 } } };
  assert.equal(unityToolAllowed('manage_components', args, 'programmer'), true);
  for (const role of ['reviewer', 'inspection'] as const) assert.equal(unityToolAllowed('manage_components', args, role), false);
  for (const properties of [{ ...args.properties, enabled: false }, { ...args.properties, size: { x: -1, y: 1 } }, { ...args.properties, offset: { x: Infinity, y: 0 } }])
    assert.equal(unityToolAllowed('manage_components', { ...args, properties }, 'programmer'), false);
  assert.equal(unityToolAllowed('manage_components', { ...args, component_index: 1 }, 'programmer'), false);
});
