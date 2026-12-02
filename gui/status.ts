import type { ActivityEvent } from '../utils/logger.js';

export function createAgentStatus() {
  const running = new Map([
    ['Game Architect', false],
    ['Unity Programmer', false],
    ['QA Reviewer', false],
  ]);
  return {
    observe(event: ActivityEvent) {
      const agent = event.data?.agent;
      if (typeof agent !== 'string' || !running.has(agent)) return;
      if (event.type === 'agent_start') running.set(agent, true);
      if (event.type === 'agent_end' || event.type === 'agent_error') running.set(agent, false);
    },
    snapshot: () => Array.from(running, ([name, running]) => ({ name, running })),
  };
}
