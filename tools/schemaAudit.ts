import OpenAI from 'openai';
import { Agent, OpenAIProvider, Runner, type Tool } from '@openai/agents';

interface WireTool {
  name:string;
  type:string;
  strict:boolean;
  parameters:Record<string,unknown>;
}

/** Capture the final HTTP body through a private, in-memory transport. */
export async function serializeTools(tools:Tool[]):Promise<WireTool[]> {
  let captured:WireTool[] | undefined;
  const client = new OpenAI({apiKey:'offline',baseURL:'https://offline.invalid',maxRetries:0,
    fetch:async (_url, init)=>{
      captured = JSON.parse(String(init?.body)).tools;
      return Response.json({error:{message:'Offline schema capture complete.'}},{status:400});
    },
  });
  const runner = new Runner({tracingDisabled:true,modelProvider:new OpenAIProvider({openAIClient:client})});
  try {
    await runner.run(new Agent({name:'Schema inspection',model:'offline',tools}),'Inspect registrations.');
  } catch (error) {
    if (!captured) throw error;
  }
  if (!captured) throw new Error('SDK did not serialize any tool catalog.');
  return captured;
}

const formats = new Set(['date-time','time','date','duration','email','hostname','ipv4','ipv6','uuid']);
const types = new Set(['string','number','integer','boolean','object','array','null']);
const unsupported = ['allOf','oneOf','not','if','then','else','dependentRequired','dependentSchemas','patternProperties','default','prefixItems'];

/** Check the subset used by this application's strict Responses function tools. */
export function schemaIssues(catalog:WireTool[]):string[] {
  const issues:string[] = [];
  const names = new Set<string>();
  for (const tool of catalog) {
    const fail = (path:string,why:string)=>issues.push(tool.name+' '+path+' '+why);
    if (!/^[\w-]{1,64}$/.test(tool.name) || names.has(tool.name)) fail('name','duplicate or invalid function name');
    names.add(tool.name);
    if (tool.parameters?.type !== 'object') {fail('parameters','expected object root');continue;}
    // Raw MCP schemas allow optional parameters and typed maps. Check their basic structure too.
    function visit(raw:unknown,path:string) {
      if (!raw || typeof raw!=='object' || Array.isArray(raw)) {fail(path,'invalid schema');return;}
      const schema = raw as Record<string,unknown>;
      if (tool.strict) for (const key of unsupported) if (key in schema) fail(path,'unsupported '+key);
      if (tool.strict && schema.format && !formats.has(String(schema.format))) fail(path,'unsupported format '+schema.format);
      // These schemas are used for constrained tool generation. Unity float
      // extrema belong in host validation rather than in the model's grammar.
      if (tool.strict) for (const key of ['minimum','maximum','exclusiveMinimum','exclusiveMaximum']) {
        const bound = schema[key];
        if (typeof bound === 'number' && (!Number.isFinite(bound) || Math.abs(bound) > Number.MAX_SAFE_INTEGER))
          fail(path,'extreme numeric bound '+key+'; keep range validation in the host');
      }
      if (schema.type && ![schema.type].flat().every(type=>types.has(String(type)))) fail(path,'invalid type');
      if (tool.strict && !schema.type && !schema.anyOf && !schema.$ref) fail(path,'missing type');
      if (schema.type==='object' || Array.isArray(schema.type) && schema.type.includes('object')) {
        const properties = schema.properties;
        if (properties === undefined && !tool.strict) return;
        if (!properties || typeof properties!=='object' || Array.isArray(properties)) {fail(path,'expected properties');return;}
        if (tool.strict && schema.additionalProperties!==false) fail(path,'object must be closed');
        const keys = Object.keys(properties);
        const required = schema.required;
        if (tool.strict && (!Array.isArray(required) || required.length!==keys.length || keys.some(k=>!required.includes(k)))) fail(path,'every property must be required');
        for (const [k,v] of Object.entries(properties)) visit(v,path+'.'+k);
      }
      if (schema.type==='array') visit(schema.items,path+'.items');
      if (schema.anyOf) {
        if (path==='parameters' || !Array.isArray(schema.anyOf) || !schema.anyOf.length) fail(path,'invalid anyOf');
        else schema.anyOf.forEach((v,i)=>visit(v,path+'.anyOf['+i+']'));
      }
      for (const [key,v] of Object.entries(schema.$defs ?? schema.definitions ?? {})) visit(v,path+'.'+key);
    }
    visit(tool.parameters,'parameters');
  }
  return issues;
}

export async function inspectCatalogs(sets:ReturnType<typeof import('../agents/toolsets.js').teamToolsets>) {
  const {readTools,writeTools,architectTools,reviewerUnityTools,programmerUnityTools}=sets;
  const catalogs = {
    architect:await serializeTools([...readTools,...architectTools]),
    programmer:await serializeTools([...readTools,...writeTools,...programmerUnityTools]),
    reviewer:await serializeTools([...readTools,...reviewerUnityTools]),
  };
  return {catalogs,issues:Object.entries(catalogs).flatMap(([role,tools])=>schemaIssues(tools).map(issue=>role+' '+issue))};
}
