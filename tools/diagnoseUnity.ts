import 'dotenv/config';
import { MCPServerStreamableHttp } from '@openai/agents';

const policy: Record<string,string> = {
  manage_asset:'prefab search only', manage_prefabs:'get_info only', manage_components:'approved built-in component add only',
  manage_gameobject:'inspection by resource; approved allowed mutations', manage_scene:'read actions; approved create/load/save',
  find_gameobjects:'read', batch_execute:'denied', read_console:'get only',
};
if (!process.env.UNITY_MCP_URL) throw new Error('Set UNITY_MCP_URL to the Unity HTTP endpoint.');
const server = new MCPServerStreamableHttp({url:process.env.UNITY_MCP_URL,timeout:10000});
try {
  await server.connect();
  const discovered = await server.listTools();
  for (const [name,permission] of Object.entries(policy)) {
    const definition = discovered.find(tool=>tool.name===name);
    console.log(JSON.stringify({name, available:!!definition, permission, schema:definition?.inputSchema}));
  }
} catch { console.error('Unity discovery failed. Check the HTTP endpoint and Editor session.'); process.exitCode = 1; }
finally { await server.close(); }
