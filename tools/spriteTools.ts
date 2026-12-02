import { tool, type Tool } from '@openai/agents';
import { z } from 'zod';
import { SpriteAssets, SpriteError, assetPath, pageSize, reference, type Reference } from './spriteAssets.js';
const page = z.number().int().min(1).max(10000);
const query = z.string().max(100);
const targets = z.array(z.number().int()).min(1).max(20);
const property = z.literal('SpriteRenderer.sprite');
export function spriteTools(api:{
  assets:SpriteAssets; writable:boolean; read<T>(fn:()=>Promise<T>):Promise<T>;
  assign(ids:number[],ref:Reference | number):Promise<unknown>; failure(reason:string):void;
}):Tool[] {
  async function safe<T>(fn:()=>Promise<T>) {
    try {return await fn();} catch (e) {
      const error = e instanceof SpriteError ? e.message : 'Unity asset inspection unavailable. Check project, resource support and path.';
      api.failure(error);
      return {error};
    }
  }
  const read = <T>(fn:()=>Promise<T>)=>safe(()=>api.read(fn));
  const tools:Tool[] = [
    tool({name:'find_assets',description:'Search asset summaries by name and type, 12 per page.',parameters:z.object({query,type:z.enum(['Sprite','Texture2D','Prefab','Material','AudioClip']),page}),execute:a=>read(()=>api.assets.search(a.query,a.type,a.page))}),
    tool({name:'find_sprites',description:'Find existing sprite texture paths and GUIDs by name. Start at page 1.',parameters:z.object({query,page}),execute:a=>read(()=>api.assets.search(a.query,'Sprite',a.page))}),
    tool({name:'list_sub_assets',description:'List Sprite sub-asset names and local IDs from texture importer metadata.',parameters:z.object({path:assetPath,page}),execute:a=>read(async()=>{
      const rows = await api.assets.list(a.path);
      return {sprites:rows.slice((a.page-1)*pageSize,a.page*pageSize),nextPage:a.page*pageSize<rows.length?a.page+1:null};
    })}),
    tool({name:'resolve_asset_reference',description:'Validate a Sprite reference. Use null for unused selectors.',parameters:z.object({reference}),execute:a=>read(()=>api.assets.resolve(a.reference))}),
  ];
  if (api.writable) tools.push(
    tool({name:'assign_sprite',description:'Validate, approve once and verify a Sprite assignment to 1–20 existing SpriteRenderers by GameObject ID.',parameters:z.object({targets,reference}),execute:a=>safe(()=>api.assign(a.targets,a.reference))}),
    tool({name:'set_component_property',description:'Assign a typed reference to a supported component property.',parameters:z.object({target:z.number().int(),property,reference}),execute:a=>safe(()=>api.assign([a.target],a.reference))}),
    tool({name:'copy_component_reference',description:'Copy a resolvable SpriteRenderer.sprite from a source GameObject to targets.',parameters:z.object({source:z.number().int(),property,targets}),execute:a=>safe(()=>api.assign(a.targets,a.source))}),
  );
  return tools;
}
