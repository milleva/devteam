import 'dotenv/config';
import { teamToolsets } from '../agents/toolsets.js';
import { Logger } from '../utils/logger.js';
import { Mutex } from '../utils/mutex.js';
import { createFilesystemTools, ProjectFilesystem } from './filesystem.js';
import { inspectCatalogs } from './schemaAudit.js';
import { UnityConnection } from './unity.js';

const root = process.env.UNITY_PROJECT_PATH;
if (!root || !process.env.UNITY_MCP_URL) throw new Error('Set UNITY_PROJECT_PATH and UNITY_MCP_URL to audit the installed tools.');
const filesystem = await ProjectFilesystem.create(root,{readOnly:true});
const unity = await UnityConnection.connect({url:process.env.UNITY_MCP_URL,filesystem,planningOnly:false,
  approve:async()=>false,mutex:new Mutex(),logger:new Logger()});
if (!unity) throw new Error('Unity discovery unavailable.');
try {
  const result = await inspectCatalogs(teamToolsets(createFilesystemTools(filesystem,true),unity,process.argv.includes('--inspection')));
  console.log(JSON.stringify(result,null,2));
  if (result.issues.length) process.exitCode = 1;
} finally { await unity.close(); }
