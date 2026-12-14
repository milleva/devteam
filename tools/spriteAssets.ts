import path from 'node:path';
import { z } from 'zod';

export const assetPath = z.string().regex(/^Assets\//).max(512);
const guid = z.string().regex(/^[a-fA-F0-9]{32}$/);
export const reference = z.object({
  path: assetPath.nullable(), guid: guid.nullable(),
  spriteName: z.string().min(1).max(256).nullable(), fileID: z.string().regex(/^-?\d{1,19}$/).nullable(),
});
export type Reference = z.infer<typeof reference>;
export interface Sprite {
  path: string; guid: string; spriteName: string; fileID?: string; single: boolean;
}
export class SpriteError extends Error {}
export const assetSummary = z.object({path:assetPath, guid, assetType:z.string()});
export const pageSize = 12;

export class SpriteAssets {
  private paths = new Map<string,string>();
  constructor(private read: (args: Record<string,unknown>) => Promise<unknown>,
    private metadata: (path:string) => Promise<string>) {}

  async search(query:string, type:string, page:number) {
    const data = z.object({assets:z.array(assetSummary),totalAssets:z.number()}).parse(await this.read({
      action:'search', path:'Assets', filter_type:type, search_pattern:query, page_size:pageSize, page_number:page, generate_preview:false,
    }));
    for (const asset of data.assets) this.paths.set(asset.guid,asset.path);
    return {assets:data.assets, nextPage:page * pageSize < data.totalAssets ? page+1 : null};
  }

  async list(file:string): Promise<Sprite[]> {
    assetPath.parse(file);
    if (/\.prefab$/i.test(file)) throw new SpriteError('SpriteRenderer.sprite requires a Sprite. Use find_sprites to select an imported texture or slice.');
    const info = assetSummary.parse(await this.read({action:'get_info',path:file,generate_preview:false}));
    if (info.path !== file || !['UnityEngine.Texture2D','UnityEngine.Sprite'].includes(info.assetType)) throw new SpriteError('Asset is not a Sprite or sprite texture.');
    const meta = await this.metadata(file);
    if (!meta.includes('\nTextureImporter:') || meta.match(/^guid: ([a-f0-9]{32})\s*$/m)?.[1] !== info.guid || !/^  textureType: 8\s*$/m.test(meta)) throw new SpriteError('A matching Sprite TextureImporter is required.');
    this.paths.set(info.guid,file);
    const base = {path:file,guid:info.guid};
    if (/^  spriteMode: 1\s*$/m.test(meta)) return [{...base,single:true,spriteName:path.parse(file).name,fileID:'21300000'}];
    const sprites: Sprite[] = [];
    const legacy = new Map(Array.from(meta.matchAll(/^    (213[0-9]+): (.+)$/gm),m=>[m[2]!.trim(),m[1]!]));
    const named = new Map(Array.from(meta.matchAll(/^      213: (-?\d+)\r?\n    second: (.+)$/gm),m=>[m[2]!.trim(),m[1]!]));
    if (/^  spriteMode: 2\s*$/m.test(meta)) {
      const entries = meta.match(/^    sprites:\r?\n((?:    -[^\n]*\n(?:      [^\n]*\n)*)+)/m)?.[1] ?? '';
      for (const entry of entries.split(/^    -/m)) {
        const name = entry.match(/^      name: (.+)$/m)?.[1]?.trim();
        if (!name || /^["']/.test(name)) continue;
        const id = entry.match(/^      internalID: (-?\d+)\s*$/m)?.[1] ?? named.get(name) ?? legacy.get(name);
        sprites.push({...base,single:false,spriteName:name,...(id && id !== '0' && {fileID:id})});
      }
    }
    if (!sprites.length) throw new SpriteError('No supported sprite entries in importer metadata. Inspect this asset in Unity or expose a read-only sub-asset listing.');
    return sprites;
  }

  async resolve(ref:Reference) {
    const requestedGuid = ref.guid?.toLowerCase();
    const file = ref.path ?? this.paths.get(requestedGuid ?? '');
    if (!file) throw new SpriteError('Supply the asset path or discover its GUID with find_sprites first.');
    const sprites = await this.list(file);
    const matches = sprites.filter(s => (!requestedGuid || requestedGuid === s.guid.toLowerCase()) && (!ref.fileID || ref.fileID === s.fileID) && (!ref.spriteName || ref.spriteName === s.spriteName));
    if (matches.length !== 1) throw new SpriteError('Reference missing or ambiguous. Select an exact slice from list_sub_assets.');
    return matches[0]!;
  }
}
