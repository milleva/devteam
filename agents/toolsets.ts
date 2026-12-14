import type { Tool } from '@openai/agents';
import type { UnityConnection } from '../tools/unity.js';

export function teamToolsets(files:{read:Tool[]; write:Tool[]}, unity?:UnityConnection, inspection=false) {
  const inspecting = unity?.toolsFor('inspection') ?? [];
  const architectTools = inspection ? inspecting : inspecting.filter(t=>
    ['find_prefab','inspect_prefab','inspect_scene','inspect_gameobject','inspect_component','inspect_components','unity_find_gameobjects'].includes(t.name));
  return {
    readTools:files.read,writeTools:files.write,architectTools,
    programmerUnityTools:unity?.toolsFor('programmer') ?? [],
    reviewerUnityTools:unity?.toolsFor('reviewer') ?? [],
  };
}
