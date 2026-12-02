import { tool, type Tool } from '@openai/agents';
import { z } from 'zod';
import path from 'node:path';
import type { UnityRole } from './unity.js';

type Args = Record<string, unknown>;
export interface LibraryTransport {
  supports(name: string, ...keys: string[]): boolean;
  call(name: string, args: Args, role: UnityRole): Promise<string>;
  object(id: number): Promise<unknown>;
}
function unpack(text: string): unknown {
  const value = JSON.parse(text);
  if (value.truncated) return { truncated:true, summary:String(value.preview ?? '').slice(0,2000), suggestion:'Narrow the inspection query.' };
  if (Array.isArray(value)) {
    const envelope = JSON.parse(value[0]?.text ?? '{}');
    return envelope.success ? envelope.data : { error: 'Unity request failed.' };
  }
  return value.success === true ? value.data : value;
}
const prefab = z.string().trim().min(1).max(512);
const name = z.string().trim().min(1).max(128);
const id = z.number().int();

export async function resolvePrefab(api: LibraryTransport, query: string, role: UnityRole) {
  const exactPath = query.includes('/');
  const stem = path.posix.basename(query).replace(/\.prefab$/i, '');
  const folder = exactPath ? path.posix.dirname(query) : 'Assets';
  const data = unpack(await api.call('manage_asset', {
    action: 'search', path: folder, filter_type: 'Prefab', search_pattern: stem, page_size: 50, generate_preview: false,
  }, role));
  const parsed = z.object({ assets: z.array(z.object({ path: z.string() })), totalAssets: z.number() }).safeParse(data);
  if (!parsed.success) return { paths: [], error: 'Unity asset search unavailable. Inspect the active project and Unity tool settings.' };
  const paths = parsed.data.assets.map(a => a.path).filter(p => p.startsWith('Assets/') && p.endsWith('.prefab') &&
    (exactPath ? p === query : path.posix.basename(p, '.prefab').toLowerCase() === stem.toLowerCase()));
  const incomplete = parsed.data.totalAssets > parsed.data.assets.length;
  if (paths.length !== 1 || (incomplete && !exactPath)) return { paths, error: 'Supply an exact Assets/.../*.prefab path from the results or refine the name.' };
  return { paths, path: paths[0]! };
}

export function libraryTools(api: LibraryTransport, role: UnityRole): Tool[] {
  const tools: Tool[] = [];
  const canSearch = api.supports('manage_asset', 'action','path','filter_type','search_pattern','page_size','generate_preview');
  const scene = api.supports('manage_scene', 'action');
  const create = api.supports('manage_gameobject','action','name') && api.supports('find_gameobjects','search_term','search_method');
  if (canSearch) tools.push(tool({ name: 'find_prefab', description: 'Resolve a prefab by exact name or asset path using Unity AssetDatabase.', parameters: z.object({ prefab }), execute: a => resolvePrefab(api,a.prefab,role) }));
  if (canSearch && api.supports('manage_prefabs','action','prefab_path')) tools.push(tool({
    name: 'inspect_prefab', description: 'Read Unity prefab metadata without loading YAML.', parameters: z.object({ prefab }),
    execute: async a => { const asset = await resolvePrefab(api,a.prefab,role); return asset.path ? unpack(await api.call('manage_prefabs',{action:'get_info',prefab_path:asset.path},role)) : asset; },
  }));
  tools.push(tool({ name:'inspect_gameobject', description:'Inspect an instance ID, transform and component types.', parameters:z.object({ id }), execute: a => api.object(a.id) }));
  if (scene) tools.push(tool({name:'inspect_scene',description:'Inspect the active scene path, identity and dirty state.',parameters:z.object({}),execute:async () => unpack(await api.call('manage_scene',{action:'get_active'},role))}));
  if (role !== 'programmer') return tools;
  if (create && scene && canSearch && api.supports('manage_gameobject','prefab_path')) tools.push(tool({
    name:'instantiate_prefab',description:'Resolve an existing prefab, approve and instantiate once in the active scene, verify its instance. Leaves scene unsaved.',parameters:z.object({prefab}),
    execute: async a => {
      const asset = await resolvePrefab(api,a.prefab,role);
      if (!asset.path) return asset;
      return unpack(await api.call('manage_gameobject',{action:'create',name:path.posix.basename(asset.path,'.prefab'),prefab_path:asset.path},role));
    },
  }));
  if (create) tools.push(tool({name:'create_empty_gameobject',description:'Create an empty scene object after approval.',parameters:z.object({name}),execute:async a => unpack(await api.call('manage_gameobject',{action:'create',name:a.name},role))}));
  if (api.supports('manage_components','action','component_type','target','search_method')) tools.push(tool({
    name:'add_component',description:'Add an approved built-in component by instance ID, then inspect the object.',parameters:z.object({id,component:z.enum(['BoxCollider2D','CircleCollider2D','Rigidbody2D','SpriteRenderer'])}),
    execute:async a => {
      const receipt = unpack(await api.call('manage_components',{action:'add',component_type:a.component,target:a.id,search_method:'by_id'},role));
      return { receipt, current:await api.object(a.id) };
    },
  }));
  if (scene && api.supports('manage_scene','path')) tools.push(tool({name:'save_scene',description:'Explicitly request approval to save the scene at this project path. Only use when requested.',parameters:z.object({path:z.string().startsWith('Assets/').endsWith('.unity')}),execute:async a => unpack(await api.call('manage_scene',{action:'save',path:a.path},role))}));
  return tools;
}
