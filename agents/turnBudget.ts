import type { CallModelInputFilter, Tool } from '@openai/agents';

/** Reserve the last configured model turn for the structured report, without replaying work. */
export function guardTurnBudget(tools: Tool[]) {
  let requests = 0;
  let limit = Infinity;
  const filter: CallModelInputFilter = ({ modelData }) => {
    requests++;
    const remaining = limit - requests;
    const instruction = remaining <= 0
      ? 'Host turn budget: this is the final allowed model request. Tools are unavailable. Return your structured final report now using observed evidence; list unfinished work and unknowns honestly. Do not claim completion for unexecuted changes.'
      : `Host turn budget: model request ${requests} of ${limit}; ${remaining} request(s) remain, including the final report. Batch related inspections and finish as soon as the task is resolved.`;
    return { ...modelData, instructions: (modelData.instructions ?? '') + '\n' + instruction };
  };
  return {
    reset(maxTurns: number) { requests = 0; limit = maxTurns; },
    get requests() { return requests; },
    filter,
    tools: tools.map(tool => tool.type !== 'function' ? tool : {
      ...tool,
      isEnabled: async (...args: Parameters<typeof tool.isEnabled>) => requests < limit - 1 && await tool.isEnabled(...args),
    }),
  };
}
