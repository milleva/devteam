import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { UnityClient } from './unity.js';

const envelope = z.object({ success: z.boolean(), data: z.unknown(), error: z.unknown().optional() });
export function payloads(content: unknown): unknown[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap(block => {
    try { return typeof block?.text === 'string' ? [JSON.parse(block.text)] : []; }
    catch { return []; }
  });
}

export function decode(result: Awaited<ReturnType<UnityClient['callToolResult']>>) {
  const values = [result.structuredContent, ...payloads(result.content)].filter(v => v != null);
  const responses = values.map(v => envelope.safeParse(v)).filter(r => r.success);
  const failed = !!result.isError || responses.some(r => !r.data.success) ||
    values.some(v => typeof v === 'object' && v && 'error' in v && v.error && !('success' in v && v.success === true));
  return { failed, acknowledged: !failed && responses.some(r => r.data.success),
    data: responses.find(r => r.data.success)?.data.data, values };
}

const objectState = z.object({
  instanceID: z.number().int(), name: z.string(), componentTypes: z.array(z.string()),
  tag: z.string().optional(), layer: z.number().optional(), layerName: z.string().optional(),
  isStatic: z.boolean().optional(), active: z.boolean().optional(), parent: z.number().nullable().optional(), path: z.string().optional(),
  transform: z.record(z.string(), z.object({ x: z.number(), y: z.number(), z: z.number() })).optional(),
});
export interface ObjectProbe {
  prefabReceiptVerified?: boolean;
  name: string;
  id?: number;
  before: number[] | null;
  args: Record<string, unknown>;
}
export async function findIds(client: UnityClient, name: string): Promise<number[]> {
  const response = decode(await client.callToolResult('find_gameobjects', { search_method: 'by_name', search_term: name, include_inactive: true }));
  const data = z.object({ instanceIDs: z.array(z.number().int()).optional(), instances: z.array(z.number().int()).optional(), hasMore: z.boolean().optional() }).parse(response.data);
  const ids = data.instanceIDs ?? data.instances;
  if (!response.acknowledged || !ids || data.hasMore) throw new Error('Incomplete name lookup');
  return ids;
}

export async function observe(client: UnityClient, probe: ObjectProbe) {
  const ids = await findIds(client, probe.name);
  const candidates = ids.filter(id => probe.before && !probe.before.includes(id));
  const id = probe.id ?? (candidates.length === 1 ? candidates[0] : undefined);
  if (id === undefined || !ids.includes(id) || probe.before?.includes(id)) throw new Error('Cannot identify newly created object');
  const resource = await client.readResource('mcpforunity://scene/gameobject/' + id);
  const result = envelope.parse(payloads(resource.contents)[0]);
  const state = objectState.parse(result.data);
  if (!result.success || state.instanceID !== id || state.name !== probe.name) throw new Error('Object identity mismatch');
  probe.id = id;
  const mismatches: string[] = [];
  if (probe.prefabReceiptVerified === false) mismatches.push('Prefab instantiation receipt or target scene unverified');
  const normalized = (value: unknown) => {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value) as unknown; } catch { return value; }
  };
  for (const [arg, actual] of Object.entries({ tag: state.tag, layer: state.layerName, set_active: state.active, is_static: state.isStatic })) {
    if (probe.args[arg] != null && normalized(probe.args[arg]) !== actual && !(arg === 'layer' && probe.args[arg] === state.layer)) mismatches.push(arg);
  }
  for (const key of ['position','rotation','scale']) {
    const input = normalized(probe.args[key]);
    const expected = input && typeof input === 'object' && 'x' in input && 'y' in input && 'z' in input ? [input.x,input.y,input.z] : input;
    if (expected == null) continue;
    const vector = state.transform?.[key];
    if (!Array.isArray(expected) || expected.length !== 3 || !vector ||
      ![vector.x, vector.y, vector.z].every((v,i) => typeof expected[i] === 'number' && Math.abs(v - expected[i]) < 0.001)) mismatches.push(key);
  }
  const properties = new Map<string, Record<string, unknown>>();
  const groups = normalized(probe.args.component_properties);
  if (groups != null) {
    const parsed = z.record(z.string(), z.record(z.string(), z.unknown())).safeParse(groups);
    if (!parsed.success) mismatches.push('component_properties');
    else for (const [type, props] of Object.entries(parsed.data)) properties.set(type, props);
  }
  const additions = normalized(probe.args.components_to_add);
  for (const entry of additions == null ? [] : Array.isArray(additions) ? additions : [additions]) {
    const component = typeof entry === 'string' ? { typeName: entry } : entry;
    const parsed = z.object({ typeName: z.string(), properties: z.record(z.string(), z.unknown()).optional() }).safeParse(component);
    if (!parsed.success) { mismatches.push('components_to_add'); continue; }
    const { typeName, properties: initial } = parsed.data;
    if (!state.componentTypes.includes(typeName.split('.').at(-1)!)) mismatches.push(typeName);
    if (initial) properties.set(typeName, { ...initial, ...properties.get(typeName) });
  }
  for (const [type, expected] of properties) {
    try {
      if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(type)) throw new Error();
      const resource = await client.readResource('mcpforunity://scene/gameobject/' + id + '/component/' + type);
      const response = envelope.parse(payloads(resource.contents)[0]);
      const data = z.object({ gameObjectID: z.literal(id), component: z.object({ properties: z.record(z.string(), z.unknown()) }) }).parse(response.data);
      if (!response.success) throw new Error();
      for (const [key, value] of Object.entries(expected)) {
        if (!isDeepStrictEqual(data.component.properties[key], value)) mismatches.push(type + '.' + key);
      }
    } catch { mismatches.push(type + ' properties unverified'); }
  }
  if (probe.args.parent != null && String(state.parent) !== String(probe.args.parent) &&
      state.path?.split('/').slice(0,-1).join('/') !== probe.args.parent) mismatches.push('parent');
  return { state, matchingIds: ids, transformOnly: state.componentTypes.length === 1 && state.componentTypes[0] === 'Transform', mismatches };
}
