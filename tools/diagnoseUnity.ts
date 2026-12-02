import 'dotenv/config';
import { realpath } from 'node:fs/promises';
import { ProjectFilesystem } from './filesystem.js';
import { SpriteAssets } from './spriteAssets.js';
import { decode, payloads } from './unityVerification.js';
import { z } from 'zod';
import { MCPServerStreamableHttp } from '@openai/agents';

const policy: Record<string,string> = {
  manage_asset:'bounded asset search and typed metadata', manage_prefabs:'get_info only', manage_components:'approved component add or bounded SpriteRenderer assignment',
  manage_gameobject:'inspection by resource; approved allowed mutations', manage_scene:'read actions; approved create/load/save',
  manage_sprite:'discovery only', find_gameobjects:'read', batch_execute:'denied', read_console:'get only',
};
if (!process.env.UNITY_MCP_URL) throw new Error('Set UNITY_MCP_URL to the Unity HTTP endpoint.');
const server = new MCPServerStreamableHttp({url:process.env.UNITY_MCP_URL,timeout:10000});
try {
  await server.connect();
  const discovered = await server.listTools();
  if (process.argv.includes('--sprites')) {
    if (!process.env.UNITY_PROJECT_PATH) throw new Error('Project path required.');
    const fs = await ProjectFilesystem.create(process.env.UNITY_PROJECT_PATH,{readOnly:true});
    const assets = new SpriteAssets(async args=>{
      const project = await server.readResource('mcpforunity://project/info');
      const info = z.object({success:z.literal(true),data:z.object({projectRoot:z.string()})}).parse(payloads(project.contents)[0]);
      if (await realpath(info.data.projectRoot)!==fs.root) throw new Error('Project mismatch.');
      await fs.resolvePath(String(args.path));
      const result = decode(await server.callToolResult('manage_asset',args));
      if (!result.acknowledged) throw new Error('Search failed.');
      return result.data;
    },file=>fs.readAssetMetadata(file));
    const query = process.argv[process.argv.indexOf('--sprites')+1] ?? '';
    const page = await assets.search(query,'Sprite',1);
    for (const asset of page.assets) {
      try { console.log(JSON.stringify({asset,sprites:(await assets.list(asset.path)).slice(0,12)})); }
      catch {console.log(JSON.stringify({asset,unresolved:true}));}
    }
    console.log(JSON.stringify({count:page.assets.length,nextPage:page.nextPage}));
  } else  for (const [name,permission] of Object.entries(policy)) {
    const definition = discovered.find(tool=>tool.name===name);
    console.log(JSON.stringify({name, available:!!definition, permission, schema:definition?.inputSchema}));
  }
} catch { console.error('Unity discovery failed. Check the HTTP endpoint and Editor session.'); process.exitCode = 1; }
finally { await server.close(); }
