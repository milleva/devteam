import type { ActivityEvent } from '../utils/logger.js';

export function createAgentStatus() {
  const running = new Map([
    ['Game Architect', false],
    ['Unity Programmer', false],
    ['QA Reviewer', false],
  ]);
  const metrics = new Map<string,{requests:number;tokens:number;toolBytes:number}>();
  return {
    observe(event: ActivityEvent) {
      if (event.type === 'run_start') {
        for (const agent of running.keys()) running.set(agent, false);
        metrics.clear();
        return;
      }
      const agent = event.data?.agent;
      if (typeof agent !== 'string' || !running.has(agent)) return;
      if (event.type === 'model_usage' || event.type === 'model_request' || (event.type === 'tool_end' && typeof event.data?.responseBytes === 'number')) {
        const totals = metrics.get(agent) ?? {requests:0,tokens:0,toolBytes:0};
        if (event.type === 'model_request') totals.requests++;
        totals.tokens += Number(event.data?.totalTokens ?? 0);
        totals.toolBytes += Number(event.data?.responseBytes ?? 0);
        metrics.set(agent,totals);
      }
      if (event.type === 'agent_start') running.set(agent, true);
      if (event.type === 'agent_end' || event.type === 'agent_error') running.set(agent, false);
    },
    snapshot: () => Array.from(running, ([name, running]) => ({ name, running,...metrics.get(name) })),
  };
}
