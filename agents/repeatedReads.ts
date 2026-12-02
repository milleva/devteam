import type { Tool } from '@openai/agents';
import { createHash } from 'node:crypto';

// Scope the shortcut to consecutive identical static file reads. Unity state and
// approval decisions can change between calls and must always be checked live.
export function guardRepeatedReads(tools: Tool[]) {
  let previous = '';
  let count = 0;
  return {
    reset() { previous = ''; count = 0; },
    tools: tools.map(tool => {
      if (tool.type !== 'function') return tool;
      const inspect = ['find_sprites','find_assets','list_sub_assets','read_file','read_file_range','get_file_info','search_file_content','search_project_files','list_project_files'].includes(tool.name);
      const invoke: typeof tool.invoke = async (context,input,details) => {
        const key = inspect ? tool.name + createHash('sha256').update(input).digest('hex') : '';
        count = key && key === previous ? count + 1 : 1;
        previous = key;
        if (count > 1 && key) return JSON.stringify({ repeated:true, suggestion:'Use the preceding result, change the query, or use a semantic Unity tool.' });
        const result = await tool.invoke(context,input,details);
        const text = typeof result === 'string' ? result : JSON.stringify(result);
        if (text && text.length > 5000 && (inspect || tool.name.startsWith('unity_'))) {
          return JSON.stringify({truncated:true,preview:text.slice(0,4800),suggestion:'Narrow or paginate the query. Partial results cannot establish test success.'});
        }
        return result;
      };
      return { ...tool, invoke };
    }),
  };
}
