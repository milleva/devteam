import { isDeepStrictEqual } from 'node:util';
import { tool, type Tool } from '@openai/agents';
import { z } from 'zod';
import type { Approve } from '../utils/approval.js';
import type { ToolEvidence } from './filesystem.js';

const id = z.number().int().safe();
const scalar = z.number().min(-3.402823466e38).max(3.402823466e38);
const vector = z.object({ x: scalar, y: scalar });
const size = z.object({ x: scalar.positive(), y: scalar.positive() });
const geometry = z.object({ size, offset: vector });
const componentType = z.enum(['Transform', 'SpriteRenderer', 'BoxCollider2D', 'CircleCollider2D', 'Rigidbody2D']);
export type ComponentType = z.infer<typeof componentType>;
export type BoxGeometry = z.infer<typeof geometry>;

export function boxPropertyWriteAllowed(args: Record<string, unknown>) {
  return z.object({ action: z.literal('set_property'), target: id, search_method: z.literal('by_id'),
    component_type: z.literal('BoxCollider2D'), properties: z.object({ size: size.strict(), offset: vector.strict() }).strict(),
  }).strict().safeParse(args).success;
}

const fields: Record<ComponentType, string[]> = {
  Transform: ['position', 'localPosition', 'eulerAngles', 'localEulerAngles', 'localScale', 'parentInstanceID'],
  SpriteRenderer: ['sprite', 'drawMode', 'size', 'localBounds', 'bounds', 'flipX', 'flipY', 'enabled'],
  BoxCollider2D: ['size', 'offset', 'enabled', 'isTrigger', 'edgeRadius', 'autoTiling', 'usedByComposite', 'compositeOperation'],
  CircleCollider2D: ['radius', 'offset', 'enabled', 'isTrigger'],
  Rigidbody2D: ['bodyType', 'simulated', 'mass', 'gravityScale', 'constraints', 'collisionDetectionMode'],
};

export class ComponentError extends Error {}

/** Normalize the installed MCP serializer, including its flattened Transform special case. */
export function componentSnapshot(payload: unknown, target: number, type: ComponentType) {
  const parsed = z.object({ success: z.literal(true), data: z.object({
    gameObjectID: z.literal(target), gameObjectName: z.string(),
    component: z.object({ instanceID: id, typeName: z.string(), properties: z.record(z.string(), z.unknown()).optional() }).passthrough(),
  }) }).safeParse(payload);
  if (!parsed.success || ![type, 'UnityEngine.' + type].includes(parsed.data.data.component.typeName))
    throw new ComponentError('Live ' + type + ' unavailable on target ' + target + '. Check component resource support and object ID.');
  const { gameObjectName: name, component } = parsed.data.data;
  const values = component.properties ?? (type === 'Transform' ? component : {});
  const properties = Object.fromEntries(fields[type].filter(key => key in values).map(key => [key, values[key]]));
  if (JSON.stringify(properties).length > 16000) throw new ComponentError('Component properties exceed the inspection limit.');
  return { target, name, componentID: component.instanceID, type, properties };
}
export type ComponentSnapshot = ReturnType<typeof componentSnapshot>;
export interface ColliderProbe {
  target: number;
  componentID: number;
  expected: BoxGeometry;
  scene: string;
  transform: ComponentSnapshot;
  renderer?: ComponentSnapshot;
}

function box(snapshot: ComponentSnapshot): BoxGeometry {
  // Existing degenerate colliders still need to be repairable; only proposed sizes must be positive.
  const result = z.object({ size: vector, offset: vector }).safeParse(snapshot.properties);
  if (!result.success) throw new ComponentError('Collider size/offset unavailable or invalid on target ' + snapshot.target + '.');
  return result.data;
}

export function geometryMatches(actual: BoxGeometry, expected: BoxGeometry) {
  return (['size', 'offset'] as const).every(key => (['x', 'y'] as const).every(axis =>
    Math.abs(actual[key][axis] - expected[key][axis]) <= 1e-6 * Math.max(Math.abs(expected[key][axis]), 1e-6)));
}

function spriteGeometry(renderer: ComponentSnapshot): BoxGeometry {
  const bounds = z.object({ center: vector, size }).safeParse(renderer.properties.localBounds);
  if (!renderer.properties.sprite || !bounds.success)
    throw new ComponentError('Sprite or positive localBounds unavailable on target ' + renderer.target + '. Inspect the renderer; do not infer dimensions from serialized m_Size or world bounds.');
  return { size: bounds.data.size, offset: bounds.data.center };
}

export interface ComponentIO {
  check(): Promise<void>;
  read(target: number, type: ComponentType): Promise<ComponentSnapshot>;
  scene(): Promise<string>;
  write(target: number, expected: BoxGeometry): Promise<boolean>;
  approve: Approve;
  evidence(event: ToolEvidence): void;
  remember(probe: ColliderProbe): void;
}

async function guard(probe: ColliderProbe, io: ComponentIO) {
  await io.check();
  if (await io.scene() !== probe.scene) throw new ComponentError('Active scene changed. Retry in the intended scene.');
  if (!isDeepStrictEqual(await io.read(probe.target, 'Transform'), probe.transform))
    throw new ComponentError('Target transform or identity changed. Inspect before retrying.');
  if (probe.renderer && !isDeepStrictEqual(await io.read(probe.target, 'SpriteRenderer'), probe.renderer))
    throw new ComponentError('Sprite renderer changed. Inspect before retrying.');
}

export async function inspectColliderProbe(probe: ColliderProbe, io: ComponentIO) {
  await guard(probe, io);
  const current = await io.read(probe.target, 'BoxCollider2D');
  if (current.componentID !== probe.componentID) throw new ComponentError('Collider component identity changed.');
  const properties = box(current);
  return { properties, verified: geometryMatches(properties, probe.expected) };
}

const edit = z.object({ target: id, size, offset: vector.nullable().describe('Null preserves the existing offset.') });
const edits = z.array(edit).min(1).max(20);
// Expose plain JSON numbers; enforce positivity, finiteness and Unity's float
// range in the host before approval. Extreme bounds stalled the live tool catalog.
const wireVector = z.object({ x: z.number(), y: z.number() });
const wireEdits = z.array(z.object({ target: id, size: wireVector.describe('Positive finite local dimensions.'),
  offset: wireVector.nullable().describe('Null preserves the existing offset.') })).min(1).max(20);
const targets = z.array(id).min(1).max(20);

/** Preflight the entire batch, approve a concrete diff once, then observe every dispatch. */
export async function updateBoxColliders(input: z.infer<typeof edits> | number[], fit: boolean, io: ComponentIO) {
  const parsed = fit ? targets.safeParse(input) : edits.safeParse(input);
  if (!parsed.success) throw new ComponentError('Choose 1–20 targets with finite positive sizes and finite offsets.');
  const rows = fit ? (parsed.data as number[]).map(target => ({ target })) : parsed.data as z.infer<typeof edits>;
  if (new Set(rows.map(row => row.target)).size !== rows.length) throw new ComponentError('Choose distinct GameObject IDs.');
  await io.check();
  const scene = await io.scene();
  const before = [];
  for (const row of rows) {
    const collider = await io.read(row.target, 'BoxCollider2D');
    const previous = box(collider);
    const transform = await io.read(row.target, 'Transform');
    if (!vector.safeParse(transform.properties.localScale).success || !vector.safeParse(transform.properties.localPosition).success)
      throw new ComponentError('Target transform properties unavailable.');
    const renderer = fit ? await io.read(row.target, 'SpriteRenderer') : undefined;
    const expected = renderer ? spriteGeometry(renderer) : {
      size: (row as z.infer<typeof edit>).size, offset: (row as z.infer<typeof edit>).offset ?? previous.offset,
    };
    // autoTiling can drive the collider and override manual geometry.
    if (collider.properties.autoTiling === true) throw new ComponentError('Collider autoTiling is enabled on target ' + row.target + '. Inspect the intended collider behavior before editing.');
    const probe: ColliderProbe = { target: row.target, componentID: collider.componentID, expected, scene, transform, renderer };
    before.push({ probe, collider, previous, pending: !geometryMatches(previous, expected) });
  }
  const toolName = fit ? 'fit_box_colliders_to_sprites' : 'set_box_collider_2d';
  const pending = before.filter(row => row.pending);
  if (pending.length && !await io.approve({ operation: 'Update BoxCollider2D geometry', target: pending.length + ' collider(s)',
    details: JSON.stringify({ scene: JSON.parse(scene), changes: pending.map(row => ({
      target: row.probe.target, name: row.collider.name, before: row.previous, after: row.probe.expected,
    })) }, null, 2),
  })) throw new ComponentError('Human approval denied.');

  // Recheck the whole batch before the first write, including live bounds used by fitting.
  for (const row of before) {
    await guard(row.probe, io);
    if (!isDeepStrictEqual(await io.read(row.probe.target, 'BoxCollider2D'), row.collider))
      throw new ComponentError('Collider changed during approval. Inspect before retrying.');
  }
  for (const row of before) io.remember(structuredClone(row.probe));
  const results = [];
  for (const row of before) {
    const { probe } = row;
    let dispatched = false, acknowledged = false, changed = false, verified = false;
    let properties: BoxGeometry | undefined;
    let detail = '';
    try {
      await guard(probe, io);
      if (!isDeepStrictEqual(await io.read(probe.target, 'BoxCollider2D'), row.collider))
        throw new ComponentError('Collider changed before dispatch.');
      if (row.pending) {
        dispatched = true;
        // A lost/error receipt can still have changed Unity. Always attempt readback.
        try { acknowledged = await io.write(probe.target, structuredClone(probe.expected)); } catch { /* Verify below. */ }
      }
      const current = await inspectColliderProbe(probe, io);
      properties = current.properties;
      verified = current.verified;
      changed = dispatched && !geometryMatches(properties, row.previous);
      detail = verified ? changed ? 'Collider geometry verified in Editor.' : 'Already matched.' : 'Collider readback differs from requested geometry.';
    } catch (error) { detail = error instanceof ComponentError ? error.message : 'Project or live component unavailable.'; }
    const snapshot = { target: probe.target, componentID: probe.componentID, before: row.previous, expected: probe.expected,
      properties, dispatched, acknowledged, changed, verified, persistence: 'Editor state; save not established' };
    io.evidence({ tool: toolName, target: String(probe.target), approved: dispatched, mutation: changed,
      outcome: changed || verified ? 'succeeded' : 'failed', detail, snapshot });
    results.push({ ...snapshot, detail });
    // Keep an ambiguous operation visible and leave the remaining targets untouched.
    if (dispatched && !properties) break;
  }
  return { results, unprocessed: before.slice(results.length).map(row => row.probe.target) };
}

export function componentTools(api: {
  read<T>(fn: () => Promise<T>): Promise<T>;
  inspect(target: number, type: ComponentType): Promise<ComponentSnapshot>;
  update(input: z.infer<typeof edits> | number[], fit: boolean): Promise<unknown>;
  writable: boolean;
  failure(detail: string): void;
}): Tool[] {
  async function safe<T>(fn: () => Promise<T>) {
    try { return await fn(); } catch (error) {
      const message = error instanceof ComponentError ? error.message : 'Unity component operation unavailable. Check the project and component resources.';
      api.failure(message);
      return { error: message };
    }
  }
  const tools: Tool[] = [tool({ name: 'inspect_component',
    description: 'Read live built-in component properties, including collider size/offset and SpriteRenderer localBounds. Use instead of scene YAML.',
    parameters: z.object({ target: id, component: componentType }), execute: a => safe(() => api.read(() => api.inspect(a.target, a.component))),
  }), tool({ name: 'inspect_components',
    description: 'Read multiple built-in components on 1–20 GameObject IDs in one turn. Prefer this for multiple platforms: components [BoxCollider2D, SpriteRenderer] returns size/offset and live sprite bounds. Partial failures and output limits are explicit.',
    parameters: z.object({ targets, components: z.array(componentType).min(1).max(5) }),
    execute: a => safe(() => api.read(async () => {
      if (new Set(a.targets).size !== a.targets.length || new Set(a.components).size !== a.components.length)
        throw new ComponentError('Choose distinct targets and component types.');
      const requested = a.targets.flatMap(target => a.components.map(component => ({ target, component })));
      const results: Array<ComponentSnapshot | { target: number; component: ComponentType; error: string }> = [];
      let bytes = 0;
      for (const row of requested) {
        let result: (typeof results)[number];
        try { result = await api.inspect(row.target, row.component); }
        catch (error) { result = { ...row, error: error instanceof ComponentError ? error.message : 'Live component unavailable.' }; }
        bytes += Buffer.byteLength(JSON.stringify(result));
        if (bytes > 24000) break;
        results.push(result);
      }
      return { results, unprocessed: requested.slice(results.length), truncated: results.length < requested.length };
    })),
  })];
  if (api.writable) tools.push(
    tool({ name: 'set_box_collider_2d', description: 'Approve and verify local size/offset edits for 1–20 existing BoxCollider2D components. Leaves scene unsaved.',
      parameters: z.object({ edits: wireEdits }), execute: a => safe(() => api.update(a.edits, false)),
    }),
    tool({ name: 'fit_box_colliders_to_sprites',
      description: 'Fit 1–20 existing BoxCollider2D components to SpriteRenderer.localBounds on the same objects. Handles pivots and draw modes without world-scale multiplication. Preflights all targets, approves once, reads back every write. Fits rectangular bounds, including any transparent margins. Leaves scene unsaved.',
      parameters: z.object({ targets }), execute: a => safe(() => api.update(a.targets, true)),
    }),
  );
  return tools;
}
