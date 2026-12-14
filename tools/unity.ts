import { SpriteAssets, SpriteError, type Reference } from './spriteAssets.js';
import { assignBatch, renderer, matches, type SpriteProbe } from './spriteBatch.js';
import { spriteTools } from './spriteTools.js';
import { libraryTools } from './unityLibrary.js';
import { boxPropertyWriteAllowed, componentSnapshot, componentTools, inspectColliderProbe, updateBoxColliders,
  ComponentError, type ColliderProbe, type ComponentIO, type ComponentType } from './componentTools.js';
import { z } from 'zod';
import { decode, findIds, observe, payloads, type ObjectProbe } from './unityVerification.js';
import { MCPServerStreamableHttp, mcpToFunctionTool, type MCPServer, type Tool } from '@openai/agents';
import { realpath } from 'node:fs/promises';
import type { Approve } from '../utils/approval.js';
import { Logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import { FilePolicyError, type ProjectFilesystem, type ToolEvidence } from './filesystem.js';

type DiscoveredTool = Awaited<ReturnType<MCPServer['listTools']>>[number];
export type UnityClient = Pick<MCPServerStreamableHttp, 'connect' | 'close' | 'listTools' | 'callToolResult' | 'readResource'>;
export type UnityRole = 'programmer' | 'reviewer' | 'inspection';
const inspectNames = new Set(['find_gameobjects', 'read_console', 'get_test_job']);
const sceneReads = new Set(['get_hierarchy', 'get_active', 'get_build_settings', 'get_loaded_scenes']);
const sceneWrites = new Set(['create', 'load', 'save']);
const objectWrites = new Set(['create', 'modify', 'delete', 'duplicate', 'move', 'move_relative']);

export function unityToolAllowed(name: string, args: Record<string, unknown>, role: UnityRole): boolean {
  // Tool annotations are hints, not authority. Unknown tools/actions fail closed.
  if (Object.keys(args).some(key => /instance|client_id|project_path/i.test(key) && args[key] != null)) return false;
  if (name === 'manage_asset') return args.action === 'search' && args.filter_type === 'Prefab' && args.generate_preview === false;
  if (name === 'manage_prefabs') return args.action === 'get_info';
  if (name === 'manage_components') return role === 'programmer' && (boxPropertyWriteAllowed(args) || args.action === 'add' && args.search_method === 'by_id' && Number.isInteger(args.target) && ['BoxCollider2D','CircleCollider2D','Rigidbody2D','SpriteRenderer'].includes(String(args.component_type)) && Object.keys(args).every(k => ['action','search_method','target','component_type'].includes(k)));
  if (name === 'read_console') return args.action == null || args.action === 'get';
  if (name === 'run_tests') return role !== 'inspection';
  if (inspectNames.has(name)) return true;
  if (name === 'manage_scene') return sceneReads.has(String(args.action)) || (role === 'programmer' && sceneWrites.has(String(args.action)));
  if (name === 'manage_gameobject') {
    for (const payload of [args.component_properties,args.components_to_add]) {
      if (payload == null) continue;
      if (payload === args.component_properties && typeof payload === 'string') {
        try {
          const parsed = JSON.parse(payload);
          if (!parsed || typeof parsed !== 'object') return false;
        } catch { return false; }
      }
      // Some server schemas accept JSON inside strings as well as native objects.
      if (/"(?:m_)?sprite"\s*:/i.test(JSON.stringify(payload).replaceAll('\\',''))) return false;
    }
  }
  if (name === 'manage_gameobject') return role === 'programmer' && objectWrites.has(String(args.action));
  return false;
}

class UnityPolicyError extends Error {}

function isEffectful(name: string, args: Record<string, unknown>): boolean {
  return name === 'manage_components' || name === 'run_tests' || name === 'manage_gameobject' || (name === 'manage_scene' && !sceneReads.has(String(args.action)));
}

export class UnityConnection {
  private colliderProbes = new Map<number, ColliderProbe>();
  private async readComponent(target: number, type: ComponentType) {
    if (this.closed || this.signal?.aborted) throw new ComponentError('Unity connection closed or cancelled.');
    await this.verifyProject();
    const resource = await this.client.readResource('mcpforunity://scene/gameobject/' + target + '/component/' + type);
    return componentSnapshot(payloads(resource.contents)[0], target, type);
  }

  private componentIO(): ComponentIO {
    return {
      check: async () => {
        if (this.closed || this.signal?.aborted || this.testing) throw new ComponentError('Unity connection closed, cancelled or test job pending.');
        await this.verifyProject();
      },
      read: (target, type) => this.readComponent(target, type),
      scene: async () => {
        await this.verifyProject();
        const result = decode(await this.client.callToolResult('manage_scene', { action: 'get_active' }));
        const scene = z.object({ path: z.string(), handle: z.number().optional(), name: z.string().optional() }).safeParse(result.data);
        if (!result.acknowledged || !scene.success || !scene.data.path && scene.data.handle === undefined)
          throw new ComponentError('Active scene identity unavailable.');
        return JSON.stringify(scene.data);
      },
      write: async (target, properties) => {
        const args = { action: 'set_property', target, search_method: 'by_id', component_type: 'BoxCollider2D', properties };
        if (!unityToolAllowed('manage_components', args, 'programmer')) throw new ComponentError('Collider property write denied.');
        return decode(await this.client.callToolResult('manage_components', args, undefined, { signal: this.signal })).acknowledged;
      },
      approve: this.approve,
      evidence: this.onEvidence,
      remember: probe => this.colliderProbes.set(probe.target, probe),
    };
  }

  private spriteProbes = new Map<number,SpriteProbe>();
  private async readRenderer(target:number) {
    const resource = await this.client.readResource('mcpforunity://scene/gameobject/'+target+'/component/SpriteRenderer');
    return renderer(payloads(resource.contents)[0],target);
  }
  private probes: ObjectProbe[] = [];

  private async snapshot(probe: ObjectProbe) {
    try {
      await this.verifyProject();
      const observed = await observe(this.client, probe);
      return { target: probe.name, observed, prefabPath: typeof probe.args.prefab_path === 'string' ? probe.args.prefab_path : undefined, persistence: 'Editor state; saving not established', verified: observed.mismatches.length === 0 };
    } catch {
      return { target: probe.name, verified: false, persistence: 'unknown', reason: 'Object identity or live state could not be verified' };
    }
  }

  async currentState() {
    return this.mutex.run(async () => {
      const objects = [];
      for (const probe of this.probes) objects.push(await this.snapshot(probe));
      let scene: { path?: string; isDirty?: boolean } = {};
      for (const probe of this.spriteProbes.values()) {
        let verified = false;
        try {
          await this.verifyProject();
          const current = await this.readRenderer(probe.target);
          verified = current.componentID === probe.componentID && matches(current.sprite,probe.asset);
        } catch { /* Missing live identity leaves this property unverified. */ }
        objects.push({target:'SpriteRenderer.sprite '+probe.target,property:'SpriteRenderer.sprite',verified,observed:undefined,prefabPath:undefined,asset:probe.asset});
      }
      for (const probe of this.colliderProbes.values()) {
        let current: { verified: boolean; properties?: unknown } = { verified: false };
        try { current = await inspectColliderProbe(probe, this.componentIO()); } catch { /* Missing live state remains unverified. */ }
        objects.push({ target: 'BoxCollider2D ' + probe.target, property: 'BoxCollider2D.geometry', ...current,
          expected: probe.expected, persistence: 'Editor state; save not established', observed: undefined });
      }
      if (objects.length) {
        try {
          await this.verifyProject();
          const response = decode(await this.client.callToolResult('manage_scene', { action: 'get_active' }));
          const data = response.data;
          if (response.acknowledged && data && typeof data === 'object') {
            if ('path' in data && typeof data.path === 'string') scene.path = data.path;
            if ('isDirty' in data && typeof data.isDirty === 'boolean') scene.isDirty = data.isDirty;
          }
        } catch { /* Missing dirty state is unknown, never evidence of a save. */ }
      }
      return { objects, scene };
    });
  }
  private testing = false;
  private testJob?: string;
  private closed = false;
  private constructor(
    private readonly client: UnityClient,
    private readonly discovered: DiscoveredTool[],
    private readonly filesystem: ProjectFilesystem,
    private readonly approve: Approve,
    private readonly mutex: Mutex,
    private readonly logger: Logger,
    private readonly onEvidence: (event: ToolEvidence) => void,
    private readonly signal?: AbortSignal,
  ) {}

  static async connect(options: {
    url?: string; filesystem?: ProjectFilesystem; planningOnly: boolean; approve: Approve;
    mutex: Mutex; logger: Logger; onEvidence?: (event: ToolEvidence) => void; signal?: AbortSignal;
    clientFactory?: (url: string) => UnityClient;
  }): Promise<UnityConnection | undefined> {
    if (options.planningOnly || !options.url || !options.filesystem) {
      options.logger.emit('unity', 'Unity MCP disabled; planning or filesystem-only operation.');
      return undefined;
    }
    const client = options.clientFactory?.(options.url) ?? new MCPServerStreamableHttp({
      url: options.url, name: 'Coplay Unity', cacheToolsList: true,
      timeout: 10000, clientSessionTimeoutSeconds: 30,
      logger: {
        namespace: 'unity', dontLogModelData: true, dontLogToolData: true,
        debug: () => {}, error: () => options.logger.emit('unity', 'Unity transport reported an error.'),
        warn: () => options.logger.emit('unity', 'Unity transport reported a warning.'),
      },
    });
    try {
      await client.connect();
      const discovered = await client.listTools();
      const connection = new UnityConnection(client, discovered, options.filesystem, options.approve, options.mutex, options.logger, options.onEvidence ?? (() => {}), options.signal);
      await connection.verifyProject();
      options.logger.emit('unity', 'Connected and verified Unity project.', { discoveredTools: discovered.length });
      return connection;
    } catch {
      try { await client.close(); } catch { /* Failed/partial connections also need cleanup. */ }
      options.logger.emit('unity', 'Unity MCP unavailable or project identity unverified; continuing without Unity tools.');
      return undefined;
    }
  }

  private async verifyProject(): Promise<void> {
    const resource = await this.client.readResource('mcpforunity://project/info');
    const info = payloads(resource.contents).find((value): value is { data: { projectRoot: string } } =>
      !!value && typeof value === 'object' && 'data' in value &&
      !!value.data && typeof value.data === 'object' && 'projectRoot' in value.data && typeof value.data.projectRoot === 'string');
    if (!info || await realpath(info.data.projectRoot) !== this.filesystem.root) {
      throw new UnityPolicyError('Unity MCP project identity does not match UNITY_PROJECT_PATH.');
    }
  }

  async call(name: string, originalArgs: Record<string, unknown>, role: UnityRole): Promise<string> {
    return this.mutex.run(async () => {
      const target = [originalArgs.action, originalArgs.path ?? originalArgs.name ?? originalArgs.target].filter(v => typeof v === 'string').join(' ').slice(0, 512);
      const fail = (reason: string) => {
        this.onEvidence({ tool: 'unity:' + name, target, outcome: 'failed', detail: reason });
        return JSON.stringify({ ok: false, error: reason });
      };
      if (this.closed || this.signal?.aborted) return fail('Unity connection closed or cancelled.');
      const args = structuredClone(originalArgs);
      const definition = this.discovered.find(tool => tool.name === name);
      if (!definition || Object.keys(args).some(key => !(key in definition.inputSchema.properties)) ||
        JSON.stringify(args).length > 16000 || !unityToolAllowed(name, args, role)) {
        return fail('Tool, arguments or action denied by the Unity policy.');
      }
      try {
        const effectful = isEffectful(name, args);
        if (effectful && this.testing) throw new UnityPolicyError('A Unity test job is pending. Poll it to completion before further modifications.');
        // Never allow MCP export paths, alternate routing, or paths outside Assets.
        for (const [key, value] of Object.entries(args)) {
          if (value == null) continue;
          if (/path|folder|directory/i.test(key)) {
            if (typeof value !== 'string' || !(value.startsWith('Assets/') || (name === 'manage_asset' && value === 'Assets'))) throw new UnityPolicyError('Unity asset paths must start with Assets/.');
            await this.filesystem.resolvePath(value, effectful);
          }
        }
        if (name === 'manage_scene' && sceneWrites.has(String(args.action))) {
          if (typeof args.path !== 'string' || !args.path.startsWith('Assets/')) throw new UnityPolicyError('Scene operations require an explicit Assets/ path.');
          if (args.name != null && (typeof args.name !== 'string' || !/^[\w -]+$/.test(args.name))) throw new UnityPolicyError('Scene name must be a plain name.');
        }
        if (name === 'read_console') { args.count = 100; args.page_size = 100; }
        if (name === 'manage_scene' && args.action === 'get_hierarchy') { args.page_size = 100; args.max_nodes = 100; }
        await this.verifyProject();
        const prefabCreate = name === 'manage_gameobject' && args.action === 'create' && typeof args.prefab_path === 'string' && !args.save_as_prefab;
        const activeScene = async () => {
          const result = decode(await this.client.callToolResult('manage_scene', {action:'get_active'}));
          const scene = z.object({ handle:z.number().optional(), path:z.string(), name:z.string().optional() }).safeParse(result.data);
          if (!result.acknowledged || !scene.success || (!scene.data.path && scene.data.handle === undefined)) throw new UnityPolicyError('Active scene identity unavailable.');
          return JSON.stringify(scene.data);
        };
        const targetScene = prefabCreate ? await activeScene() : undefined;
        let probe: ObjectProbe | undefined;
        if (name === 'manage_gameobject' && args.action === 'create' && typeof args.name === 'string') {
          const before = await findIds(this.client, args.name).catch(() => null);
          probe = { name: args.name, before, args, prefabReceiptVerified: prefabCreate ? false : undefined };
          if (prefabCreate && before === null) throw new UnityPolicyError('Cannot establish existing instances. Inspect the scene before retrying.');
          await this.verifyProject();
        }
        if (effectful && !await this.approve({
          operation: name === 'run_tests' ? 'Run Unity tests (executes project code)' : 'Modify Unity resources',
          target: `${name} ${target} (${this.filesystem.root})`,
          details: JSON.stringify({ ...args, targetScene, existingInstances:probe?.before }),
        })) return fail('Human approval denied.');
        // Recheck identity after a potentially long human approval.
        if (effectful) await this.verifyProject();
        if (this.signal?.aborted) throw new UnityPolicyError('Operation cancelled.');
        if (effectful) {
          for (const [key, value] of Object.entries(args)) {
            if (/path|folder|directory/i.test(key) && typeof value === 'string') await this.filesystem.resolvePath(value, true);
          }
        }
        if (name === 'run_tests') {
          // A timeout may leave a running server job: block writes before dispatch.
          this.testing = true;
          this.filesystem.setMutationBlock('Unity tests may still be running. Poll the current test job before writing.');
        }
        if (targetScene && await activeScene() !== targetScene) throw new UnityPolicyError('Active scene changed during approval. Retry in the intended scene.');
        if (probe) this.probes.push(probe);
        const fullResult = await this.client.callToolResult(name, args, undefined, { signal: this.signal });
        const output = fullResult.content;
        const { failed, acknowledged, values: parsed, data } = decode(fullResult);
        if (probe) {
          if (acknowledged && data && typeof data === 'object' && 'instanceID' in data && typeof data.instanceID === 'number') probe.id = data.instanceID;
          if (prefabCreate && targetScene) {
            probe.prefabReceiptVerified = acknowledged && !!data && typeof data === 'object' &&
              'scenePath' in data && data.scenePath === JSON.parse(targetScene).path && probe.id !== undefined;
          }
          const snapshot = await this.snapshot(probe);
          const confirmed = !!snapshot.observed;
          if (failed && !confirmed) this.probes = this.probes.filter(item => item !== probe);
          this.onEvidence({ tool: 'unity:' + name, target, approved: true, mutation: confirmed,
            outcome: confirmed ? 'succeeded' : 'failed', detail: confirmed ? 'Creation verified in Editor.' : 'Creation not verified; inspect before retrying.', snapshot });
          return JSON.stringify({ approved: true, acknowledged, snapshot });
        }
        if (name === 'run_tests' && !failed) {
          for (const value of parsed) {
            if (value && typeof value === 'object' && 'data' in value && value.data && typeof value.data === 'object' && 'job_id' in value.data && typeof value.data.job_id === 'string') this.testJob = value.data.job_id;
          }
        }
        if (name === 'get_test_job' && !failed && this.testJob && args.job_id === this.testJob && parsed.some(value => {
          if (!value || typeof value !== 'object') return false;
          const data = 'data' in value && value.data && typeof value.data === 'object' ? value.data : value;
          return 'status' in data && ['succeeded', 'failed', 'cancelled'].includes(String(data.status));
        })) {
          this.testing = false;
          this.testJob = undefined;
          this.filesystem.setMutationBlock();
        }
        const text = JSON.stringify(fullResult.structuredContent ?? output);
        this.onEvidence({ tool: `unity:${name}`, target, approved: effectful || undefined, mutation: effectful && acknowledged && name !== 'run_tests', outcome: (failed || (effectful && !acknowledged)) ? 'failed' : 'succeeded', detail: failed ? 'Unity server reported an operation failure.' : effectful && !acknowledged ? 'Unity did not acknowledge the operation.' : text.slice(0, 2400) });
        return text.length > 24000 ? JSON.stringify({ truncated: true, note: 'Result incomplete; do not infer test success from a partial response.', preview: text.slice(0, 24000) }) : text;
      } catch (error) {
        return fail(error instanceof UnityPolicyError || error instanceof FilePolicyError
          ? error.message : 'Unity transport or project verification failed. Check the connected Editor and retry.');

      }
    });
  }

  toolsFor(role: UnityRole): Tool[] {
    const semantic = libraryTools({
      supports: (name, ...keys) => this.discovered.some(d => d.name === name && keys.every(k => k in d.inputSchema.properties)),
      call: this.call.bind(this),
      object: id => this.mutex.run(async () => {
        await this.verifyProject();
        const resource = await this.client.readResource('mcpforunity://scene/gameobject/' + id);
        const result = z.object({ success:z.literal(true), data:z.object({instanceID:z.literal(id),name:z.string(),componentTypes:z.array(z.string()),path:z.string().optional(),transform:z.unknown().optional()}) }).safeParse(payloads(resource.contents)[0]);
        return result.success ? result.data.data : {error:'Object unavailable. Check instance ID.'};
      }),
    },role);
    const supports = (name:string,...keys:string[]) => this.discovered.some(d=>d.name===name && keys.every(k=>k in d.inputSchema.properties));
    semantic.push(...componentTools({
      read: fn => this.mutex.run(fn),
      inspect: async (target, type) => {
        const snapshot = await this.readComponent(target, type);
        this.onEvidence({ tool: 'inspect_component', target: type + ' ' + target, outcome: 'succeeded',
          detail: 'Live built-in component properties inspected.', snapshot });
        return snapshot;
      },
      writable: role === 'programmer' && supports('manage_components', 'action', 'component_type', 'target', 'search_method', 'properties') && supports('manage_scene', 'action'),
      update: (input, fit) => this.mutex.run(() => updateBoxColliders(input, fit, this.componentIO())),
      failure: detail => this.onEvidence({ tool: 'component_operation', target: 'BoxCollider2D', outcome: 'failed', detail }),
    }));
    if (supports('manage_asset', 'action', 'path', 'filter_type', 'page_number', 'page_size', 'search_pattern', 'generate_preview')) {
      const assets = new SpriteAssets(async args=>{
        await this.verifyProject();
        await this.filesystem.resolvePath(String(args.path));
        const result = decode(await this.client.callToolResult('manage_asset',args,undefined,{signal:this.signal}));
        if (!result.acknowledged) throw new SpriteError('AssetDatabase lookup failed. Check asset path or search scope.');
        return result.data;
      },file=>this.filesystem.readAssetMetadata(file));
      const check = async () => {
        if (this.closed || this.testing || this.signal?.aborted) throw new SpriteError('Connection closed, cancelled or Unity tests pending.');
        await this.verifyProject();
      };
      semantic.push(...spriteTools({
        assets, writable:role==='programmer' && supports('manage_components','action','component_type','target','search_method','properties'),
        read:fn=>this.mutex.run(fn),
        failure:detail=>this.onEvidence({tool:'sprite_operation',target:'SpriteRenderer.sprite',outcome:'failed',detail}),
        assign:(ids,ref)=>this.mutex.run(async()=>{
          const resolve = async () => {
            let input:Reference;
            if (typeof ref === 'number') {
              const {sprite} = await this.readRenderer(ref);
              if (!sprite) throw new SpriteError('Source renderer has no Sprite.');
              input = typeof sprite === 'string' ? {path:sprite,guid:null,spriteName:null,fileID:null}
                : {path:sprite.assetPath ?? sprite.path ?? null,guid:sprite.guid ?? null,spriteName:sprite.name ?? null,fileID:sprite.fileID?.toString() ?? null};
              const asset = await assets.resolve(input);
              if (!matches(sprite,asset)) throw new SpriteError('Source slice identity unavailable. Select it explicitly with list_sub_assets.');
              return asset;
            }
            return assets.resolve(ref);
          };
          return assignBatch(ids,resolve,{
            check,read:id=>this.readRenderer(id),approve:this.approve,evidence:this.onEvidence,
            remember:probe=>this.spriteProbes.set(probe.target,probe),
            write:async(target,asset)=>decode(await this.client.callToolResult('manage_components',{
              action:'set_property',target,search_method:'by_id',component_type:'SpriteRenderer',
              properties:{m_Sprite:asset.single ? {path:asset.path} : asset.fileID ? {guid:asset.guid,fileID:asset.fileID} : {guid:asset.guid,spriteName:asset.spriteName}},
            },undefined,{signal:this.signal})).acknowledged,
          });
        }),
      }));
    }
    const raw = this.discovered.filter(tool => inspectNames.has(tool.name) || (role !== 'inspection' && tool.name === 'run_tests') || tool.name === 'manage_scene' || (role === 'programmer' && tool.name === 'manage_gameobject')).map(discovered => {
      // Convert the live server's schema using the SDK; constrain action enums per role.
      const definition = structuredClone(discovered);
      // Unknown arguments must not be forwarded to a future server implementation.
      definition.description = definition.description?.split('This server provides tools')[0]?.trim().slice(0,600);
      definition.inputSchema.additionalProperties = false;
      const actions = definition.name === 'manage_scene' ? [...sceneReads, ...(role === 'programmer' ? sceneWrites : [])] : definition.name === 'read_console' ? ['get'] : undefined;
      if (actions) definition.inputSchema.properties.action = { type: 'string', enum: actions };
      const server: MCPServer = {
        name: 'Coplay Unity (policy)', cacheToolsList: true,
        connect: async () => {}, close: async () => {}, invalidateToolsCache: async () => {},
        listTools: async () => [definition],
        callTool: async (name, args) => [{ type: 'text', text: await this.call(name, args ?? {}, role) }],
      };
      return mcpToFunctionTool(definition, server, false, { toolNameOverride: `unity_${definition.name}`, errorFunction: () => 'Unity tool failed; raw details suppressed.' });
    });
    return [...semantic,...raw];
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try { await this.client.close(); } catch { this.logger.emit('unity', 'Unity cleanup reported a transport error.'); }
  }
}
