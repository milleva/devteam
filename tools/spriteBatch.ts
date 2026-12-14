import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Approve } from '../utils/approval.js';
import type { ToolEvidence } from './filesystem.js';
import { SpriteError, type Sprite } from './spriteAssets.js';

const id = z.number().int();
const observed = z.union([z.null(),z.string(),z.object({
  assetPath:z.string().optional(),path:z.string().optional(),name:z.string().optional(),instanceID:id.optional(),
  guid:z.string().optional(),fileID:z.union([z.string(),z.number().int().safe()]).optional(),
})]);
const resource = z.object({success:z.literal(true),data:z.object({
  gameObjectID:id,gameObjectName:z.string(),
  component:z.object({instanceID:id,typeName:z.string(),properties:z.object({sprite:observed})}),
})});
export function renderer(payload:unknown, target:number) {
  const result = resource.safeParse(payload);
  if (!result.success || result.data.data.gameObjectID !== target || !['UnityEngine.SpriteRenderer','SpriteRenderer'].includes(result.data.data.component.typeName))
    throw new SpriteError('Live SpriteRenderer unavailable on target '+target+'. Check the object ID and component.');
  const {gameObjectName:name,component} = result.data.data;
  return {target,name,componentID:component.instanceID,sprite:component.properties.sprite};
}
type Renderer = ReturnType<typeof renderer>;
export function matches(value:Renderer['sprite'], asset:Sprite) {
  if (typeof value === 'string') return asset.single && value === asset.path;
  if (!value) return false;
  if (value.guid === asset.guid && asset.fileID && value.fileID !== undefined) return String(value.fileID) === asset.fileID;
  return (value.path ?? value.assetPath) === asset.path && (value.name === asset.spriteName || (asset.single && !value.name));
}
export type SpriteProbe = {target:number;componentID:number;asset:Sprite};
export interface BatchIO {
  check():Promise<void>;
  read(target:number):Promise<Renderer>;
  write(target:number,asset:Sprite):Promise<boolean>;
  approve:Approve;
  evidence(event:ToolEvidence):void;
  remember(probe:SpriteProbe):void;
}
export async function assignBatch(ids:number[],resolve:()=>Promise<Sprite>, io:BatchIO) {
  if (!ids.length || ids.length>20 || ids.some(n=>!Number.isSafeInteger(n)) || new Set(ids).size!==ids.length) throw new SpriteError('Choose 1–20 distinct GameObject IDs.');
  await io.check();
  const asset = await resolve();
  const before = [];
  for (const id of ids) before.push(await io.read(id));
  const pending = before.filter(row=>!matches(row.sprite,asset));
  if (pending.length) {
    if (!await io.approve({operation:'Assign SpriteRenderer.sprite',target:asset.path+' / '+asset.spriteName,
      details:JSON.stringify({asset,targets:pending},null,2)})) throw new SpriteError('Human approval denied.');
    await io.check();
    if (!isDeepStrictEqual(asset,await resolve())) throw new SpriteError('Sprite reference changed during approval.');
  }
  const results = [];
  for (const row of before) {
    let acknowledged = false, dispatched = false, changed = false, verified = false;
    let detail = '';
    let readback: Renderer['sprite'] | undefined;
    try {
      await io.check();
      if (!isDeepStrictEqual(await io.read(row.target),row)) throw new SpriteError('Target changed during approval.');
      if (pending.includes(row)) {
        dispatched = true;
        try { acknowledged = await io.write(row.target,asset); } catch { /* Read back ambiguous transport outcomes. */ }
      }
      await io.check();
      const after = await io.read(row.target);
      if (after.componentID !== row.componentID) throw new SpriteError('Component identity changed.');
      readback = after.sprite;
      verified = matches(after.sprite,asset);
      changed = dispatched && !isDeepStrictEqual(row.sprite,after.sprite);
      detail = verified ? (changed ? 'Verified sprite assignment.' : 'Already matched.') : 'Requested slice or asset could not be verified from live component identity.';
    } catch (error) { detail = error instanceof SpriteError ? error.message : 'Project or live component unavailable.'; }
    io.remember({target:row.target,componentID:row.componentID,asset});
    const snapshot = {readback,before:row.sprite,target:row.target,componentID:row.componentID,asset,dispatched,acknowledged,changed,verified,persistence:'Editor state; save not established'};
    io.evidence({tool:'assign_sprite',target:String(row.target),approved:dispatched,mutation:changed,outcome:changed || verified ? 'succeeded':'failed',detail,snapshot});
    results.push({target:row.target,acknowledged,changed,verified,detail});
  }
  return results;
}
